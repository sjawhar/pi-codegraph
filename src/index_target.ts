import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	lstat,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rmdir,
	stat,
	symlink,
	unlink,
} from "node:fs/promises";
import { release, tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { promisify } from "node:util";
import {
	type CliCommand,
	cli_command,
	cli_sqlite_runtime,
} from "./cli_command";
import { LEGACY_INDEX_LOCK_SCRIPT } from "./index_lock";
import { probe_schema_in_thread, SCHEMA_SELECT } from "./schema_probe_thread";

export const INDEX_DATABASE = "codegraph.db";
export const OVERLAY_DATABASE = /^overlay-[a-f0-9]{64}\.db$/;
// A retirement that has not finished or rolled back leaves this beside the database.
const RETIREMENT_MARKER = `${INDEX_DATABASE}.retirement`;
const OVERLAY_FILE = /^overlay-[a-f0-9]{64}\.db(?:-wal|-shm)?$/;
const DEFAULT_DIR = ".codegraph";
const POSITIONAL_PATHS = ["init", "index", "sync", "status", "unlock"];
const QUERY_PATHS = [
	"query",
	"explore",
	"node",
	"callers",
	"callees",
	"files",
	"impact",
	"affected",
];

type IndexTarget = {
	readonly args: readonly string[];
	readonly directory?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly alias?: IndexAlias;
};

export type IndexAlias = {
	readonly temporary: string;
	readonly root: string;
	readonly name: string;
};

export async function remove_index_alias(alias: IndexAlias) {
	await unlink(alias.temporary);
	await rmdir(dirname(alias.temporary));
}

export async function refuse_ancestor_index(
	root: string,
	name: string,
	signal: AbortSignal,
) {
	for (const parent of ancestors(dirname(root))) {
		signal.throwIfAborted();
		const candidate = join(parent, name);
		if (await optional_stat(candidate)) {
			throw new Error(
				`CodeGraph cannot isolate the worktree index: ${candidate} already exists outside ${root}.`,
			);
		}
	}
}

async function optional_stat(path: string, follow = false) {
	try {
		return await (follow ? stat(path) : lstat(path));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		return undefined;
	}
}

function* ancestors(start: string) {
	for (let dir = start; ; dir = dirname(dir)) {
		yield dir;
		if (dirname(dir) === dir) return;
	}
}

async function linked_root(start: string, signal: AbortSignal) {
	for (const dir of ancestors(start)) {
		signal.throwIfAborted();
		const gitfile = join(dir, ".git");
		const entry = await optional_stat(gitfile, true);
		if (!entry) continue;
		if (!entry.isFile()) continue;
		const gitdir = /^gitdir: (.+)$/m.exec(
			await readFile(gitfile, { encoding: "utf8", signal }),
		)?.[1];
		if (
			gitdir &&
			(
				await optional_stat(
					join(resolve(dir, gitdir.trim()), "commondir"),
					true,
				)
			)?.isFile()
		) {
			return realpath(dir);
		}
	}
	return undefined;
}

async function default_directory(root: string) {
	const configured = process.env.CODEGRAPH_DIR?.trim();
	if (configured) {
		// CodeGraph accepts one directory segment, including on Windows.
		return configured === "." ||
			configured.includes("..") ||
			/[/\\]/.test(configured) ||
			isAbsolute(configured)
			? DEFAULT_DIR
			: configured;
	}
	if (
		(process.env.WSL_DISTRO_NAME ||
			release().toLowerCase().includes("microsoft")) &&
		/^\/mnt\/[a-z](?:\/|$)/i.test(root)
	) {
		if (
			(await optional_stat(join(root, ".codegraph-wsl"), true))?.isDirectory()
		)
			return ".codegraph-wsl";
		if (!(await optional_stat(join(root, DEFAULT_DIR, INDEX_DATABASE), true)))
			return ".codegraph-wsl";
	}
	return DEFAULT_DIR;
}

const exec_file = promisify(execFile);
const SCHEMA_PROBE_SCRIPT = `
const { join } = require("node:path");
${LEGACY_INDEX_LOCK_SCRIPT}
const [extension, ...directories] = process.argv.slice(1);
const selected = directories.find((directory) => {
	const db = join(directory, ${JSON.stringify(INDEX_DATABASE)});
	// SQLITE_NOTADB is a negative result. A busy or unverifiable index still
	// takes precedence over an ancestor.
	const unknown = (error) => error?.errcode !== 26;
	try {
		return with_legacy_database({ db, extension, mode: "ro" }, (connection) =>
			Boolean(connection.prepare(${JSON.stringify(SCHEMA_SELECT)}).get()),
			(_reason, error) => unknown(error));
	} catch (error) {
		return unknown(error);
	}
});
process.stdout.write(JSON.stringify(selected ?? null));
`;

// Match the CLI's read-only schema check only when selecting between indexes or
// acting on the lock ourselves. On Linux a subprocess isolates SQLite's global VFS.
async function initialized_directory(
	directories: string[],
	cwd: string,
	signal: AbortSignal,
	command?: CliCommand,
): Promise<string | undefined> {
	signal.throwIfAborted();
	if (directories.length === 0) return undefined;
	if (process.platform !== "linux")
		return probe_schema_in_thread(directories, INDEX_DATABASE, signal);
	try {
		const cli = command ?? (await cli_command([], cwd, process.env, signal));
		const sqlite = await cli_sqlite_runtime(cli, cwd, signal);
		signal.throwIfAborted();
		if (!sqlite) return directories[0];
		const { stdout } = await exec_file(
			sqlite.runtime,
			["-e", SCHEMA_PROBE_SCRIPT, sqlite.extension, ...directories],
			{ cwd, env: cli.env, signal, killSignal: "SIGKILL" },
		);
		const selected: unknown = JSON.parse(stdout);
		return selected === null
			? undefined
			: (directories.find((directory) => directory === selected) ??
					directories[0]);
	} catch {
		signal.throwIfAborted();
		return directories[0];
	}
}

async function directory_entries(directory: string) {
	try {
		return await readdir(directory);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}
}

export async function checkout_overlay_directory(
	physical_start: string,
	signal: AbortSignal,
	options: { verify_local?: boolean } = {},
): Promise<string | undefined> {
	let root = physical_start;
	for (const parent of ancestors(physical_start)) {
		signal.throwIfAborted();
		if (await optional_stat(join(parent, ".git"))) {
			root = parent;
			break;
		}
	}
	const directory = join(root, await default_directory(root));
	const files = await directory_entries(directory);
	signal.throwIfAborted();
	if (!files.some((file) => OVERLAY_DATABASE.test(file))) return;
	if (
		options.verify_local &&
		!(await assert_local_data(directory, signal)).some((file) =>
			OVERLAY_DATABASE.test(file),
		)
	)
		return;
	return directory;
}

/** True when `directory` holds a database with CodeGraph's schema, or one it cannot read. */
export async function index_initialized(
	directory: string,
	cwd: string,
	signal: AbortSignal,
	command?: CliCommand,
) {
	if (!(await optional_stat(join(directory, INDEX_DATABASE), true))?.isFile())
		return false;
	return (
		(await initialized_directory([directory], cwd, signal, command)) !==
		undefined
	);
}

async function assert_local_data(directory: string, signal: AbortSignal) {
	const data = await optional_stat(directory);
	if (!data) return [];
	if (!data.isDirectory()) {
		throw new Error(
			`CodeGraph worktree index is not a local directory: ${directory}.`,
		);
	}
	const name = basename(directory);
	const files = [
		INDEX_DATABASE,
		`${INDEX_DATABASE}-wal`,
		`${INDEX_DATABASE}-shm`,
		"codegraph.lock",
		"writer.pid",
		"rebuild.pid",
		...(await directory_entries(directory)).filter((file) =>
			OVERLAY_FILE.test(file),
		),
	];
	const databases = [];
	for (const file of files) {
		signal.throwIfAborted();
		const entry = await optional_stat(join(directory, file));
		if (!entry) continue;
		const sqlite_file =
			file.startsWith(INDEX_DATABASE) || OVERLAY_FILE.test(file);
		if (!entry.isFile() || (sqlite_file && entry.nlink !== 1)) {
			throw new Error(
				`CodeGraph worktree index has a non-local file: ${join(directory, file)}.`,
			);
		}
		if (file === INDEX_DATABASE || OVERLAY_DATABASE.test(file)) {
			databases.push({ file, entry });
		}
	}
	for (const parent of ancestors(dirname(dirname(directory)))) {
		signal.throwIfAborted();
		const ancestor = await optional_stat(join(parent, name), true);
		if (ancestor?.dev === data.dev && ancestor.ino === data.ino) {
			throw new Error(
				`CodeGraph worktree index shares an ancestor directory: ${directory}.`,
			);
		}
		for (const { file, entry } of databases) {
			const other = await optional_stat(join(parent, name, file), true);
			if (other?.dev === entry.dev && other.ino === entry.ino) {
				throw new Error(
					`CodeGraph worktree index shares an ancestor database: ${directory}.`,
				);
			}
		}
	}
	return databases.map(({ file }) => file);
}

// CodeGraph must decide a pending retirement, with or without its database.
async function holds_index(directory: string, signal: AbortSignal) {
	if ((await assert_local_data(directory, signal)).includes(INDEX_DATABASE))
		return true;
	return (
		(await optional_stat(join(directory, RETIREMENT_MARKER))) !== undefined
	);
}

function relativize_file_args(args: string[], root: string) {
	const action = args[0];
	const file_args: number[] = [];
	if (action === "node") {
		const file_flag = args.indexOf("--file");
		file_args.push(file_flag === -1 ? 1 : file_flag + 1);
	} else if (action === "affected") {
		for (let i = 1; i < args.length && !args[i]?.startsWith("-"); i++)
			file_args.push(i);
	}
	for (const i of file_args) {
		const file = args[i];
		if (!file || !isAbsolute(file)) continue;
		const local = relative(root, file);
		if (local && !isAbsolute(local) && !/^\.\.(?:[/\\]|$)/.test(local))
			args[i] = local;
	}
}

export function index_request(args: readonly string[], cwd: string) {
	const action = args[0] ?? "";
	const positional = POSITIONAL_PATHS.includes(action);
	if (!positional && !QUERY_PATHS.includes(action)) return undefined;
	const flag = positional ? -1 : args.lastIndexOf("--path");
	const path_slot = positional ? 1 : flag === -1 ? -1 : flag + 1;
	const candidate = args[path_slot];
	const explicit =
		candidate && (!positional || !candidate.startsWith("-"))
			? candidate
			: undefined;
	return {
		root: resolve(cwd, explicit ?? "."),
		explicit,
		positional,
		path_slot,
	};
}

export async function prepare_index_target(
	args: readonly string[],
	cwd: string,
	signal: AbortSignal,
	checkout_root?: string,
	command?: CliCommand,
): Promise<IndexTarget> {
	const request = index_request(args, cwd);
	if (!request) return { args };
	const action = args[0];
	const { explicit, positional, path_slot } = request;
	const start = checkout_root ?? request.root;
	const physical_start = await realpath(start).catch(() => start);
	const worktree = await linked_root(physical_start, signal);
	if (checkout_root) {
		const directory = join(
			physical_start,
			await default_directory(physical_start),
		);
		if (worktree) {
			await assert_local_data(directory, signal);
			if (worktree !== physical_start) {
				await assert_local_data(
					join(worktree, await default_directory(worktree)),
					signal,
				);
			}
		}
		const local = [...args];
		if (explicit) local[path_slot] = start;
		else if (positional) local.splice(1, 0, start);
		else local.push("--path", start);
		return { args: local, directory };
	}
	if (action === "unlock" && process.env.CODEGRAPH_SHARED_CONFIG) {
		const directory = await checkout_overlay_directory(physical_start, signal, {
			verify_local: true,
		});
		if (directory) return { args, directory };
	}
	if (worktree) {
		const fingerprint = createHash("sha256")
			.update(worktree)
			.digest("hex")
			.slice(0, 24);
		const reserved_name = `.codegraph-worktree-${fingerprint}`;
		const reserved = join(worktree, reserved_name);
		const candidates: string[] = [];
		for (const root of ancestors(physical_start)) {
			signal.throwIfAborted();
			if (root === worktree && (await holds_index(reserved, signal)))
				candidates.push(reserved);
			const configured = await default_directory(root);
			for (const name of configured === DEFAULT_DIR
				? [configured]
				: [configured, DEFAULT_DIR]) {
				const legacy = join(root, name);
				if (legacy !== reserved && (await holds_index(legacy, signal)))
					candidates.push(legacy);
			}
			if (root === worktree) break;
		}
		const selected =
			candidates.length > 1
				? await initialized_directory(candidates, cwd, signal, command)
				: candidates[0];
		if (!selected && action !== "init") {
			throw new Error(
				`CodeGraph is not initialized in linked worktree ${worktree}. Run the CodeGraph tool's init action for this worktree.`,
			);
		}
		const directory = selected ?? reserved;
		const name = basename(directory);
		const root = dirname(directory);
		if (action === "unlock") return { args, directory };
		let cli_root = root;
		let alias: IndexAlias | undefined;
		if (directory === reserved) {
			await refuse_ancestor_index(root, name, signal);
		} else {
			// Keep existing database and WAL in place. An isolated lexical root
			// prevents CLI ancestor fallback even if the old database disappears.
			const base = await mkdtemp(join(tmpdir(), "pi-codegraph-root-"));
			const temporary = join(base, basename(root));
			try {
				signal.throwIfAborted();
				await symlink(root, temporary, "junction");
			} catch (error) {
				await rmdir(base);
				throw error;
			}
			alias = { temporary, root, name };
			cli_root = temporary;
		}
		const local = [...args];
		if (alias) relativize_file_args(local, root);
		if (explicit) local[path_slot] = cli_root;
		else if (positional) local.splice(1, 0, cli_root);
		else local.push("--path", cli_root);
		if (action === "init" && directory === reserved) local.push("--local-only");
		return {
			args: local,
			directory,
			alias,
			env: { ...process.env, CODEGRAPH_DIR: name },
		};
	}
	// init and an explicitly targeted index rebuild do not use the CLI's ancestor fallback.
	const exact =
		action === "init" || (action === "index" && explicit !== undefined);
	const directories: string[] = [];
	for (const root of ancestors(start)) {
		signal.throwIfAborted();
		const directory = join(root, await default_directory(root));
		if (exact) return { args, directory };
		const db = await optional_stat(join(directory, INDEX_DATABASE), true);
		if (db?.isFile() && db.size >= 100) directories.push(directory);
	}
	const directory =
		directories.length < 2 && action !== "unlock"
			? directories[0]
			: await initialized_directory(directories, cwd, signal, command);
	return { args, directory };
}
