import { createHash } from "node:crypto";
import {
	lstat,
	mkdtemp,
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
import { Worker } from "node:worker_threads";

const DATABASE = "codegraph.db";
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
		if (!(await optional_stat(join(root, DEFAULT_DIR, DATABASE), true)))
			return ".codegraph-wsl";
	}
	return DEFAULT_DIR;
}

// Match the CLI's read-only schema check only when selecting between indexes or
// acting on the lock ourselves. SQLite I/O must not block the runner's deadline.
function initialized_directory(
	directories: string[],
	signal: AbortSignal,
): Promise<string | undefined> {
	signal.throwIfAborted();
	if (directories.length === 0) return Promise.resolve(undefined);
	return new Promise((accept, reject) => {
		const worker = new Worker(
			`
			const { parentPort, workerData } = require("node:worker_threads");
			const { DatabaseSync } = require("node:sqlite");
			const { join } = require("node:path");
			const selected = workerData.find((directory) => {
				let db;
				try {
					db = new DatabaseSync(join(directory, "codegraph.db"), { readOnly: true });
					return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes'").get());
				} catch (error) {
					// A busy or inaccessible SQLite database is an unknown, not a reason to fall back.
					return error.errcode !== 26;
				} finally {
					db?.close();
				}
			});
			parentPort.postMessage(selected);
		`,
			{ eval: true, workerData: directories },
		);
		const abort = () => {
			void worker.terminate();
			reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		worker.once("message", (directory: string | undefined) => {
			signal.removeEventListener("abort", abort);
			accept(directory);
		});
		worker.once("error", (error) => {
			signal.removeEventListener("abort", abort);
			reject(error);
		});
		worker.once("exit", () => {
			signal.removeEventListener("abort", abort);
			reject(new Error("CodeGraph schema probe exited without a result."));
		});
	});
}

/** True when `directory` holds a database with CodeGraph's schema, or one it cannot read. */
export async function index_initialized(
	directory: string,
	signal: AbortSignal,
) {
	if (!(await optional_stat(join(directory, DATABASE), true))?.isFile())
		return false;
	return (await initialized_directory([directory], signal)) !== undefined;
}

async function assert_local_data(directory: string, signal: AbortSignal) {
	const data = await optional_stat(directory);
	if (!data) return false;
	if (!data.isDirectory()) {
		throw new Error(
			`CodeGraph worktree index is not a local directory: ${directory}.`,
		);
	}
	const name = basename(directory);
	const db = await optional_stat(join(directory, DATABASE));
	for (const parent of ancestors(dirname(dirname(directory)))) {
		signal.throwIfAborted();
		const ancestor = await optional_stat(join(parent, name), true);
		if (ancestor?.dev === data.dev && ancestor.ino === data.ino) {
			throw new Error(
				`CodeGraph worktree index shares an ancestor directory: ${directory}.`,
			);
		}
		if (!db) continue;
		const other_db = await optional_stat(join(parent, name, DATABASE), true);
		if (other_db?.dev === db.dev && other_db.ino === db.ino) {
			throw new Error(
				`CodeGraph worktree index shares an ancestor database: ${directory}.`,
			);
		}
	}
	for (const file of [
		DATABASE,
		`${DATABASE}-wal`,
		`${DATABASE}-shm`,
		"codegraph.lock",
		"writer.pid",
		"rebuild.pid",
	]) {
		signal.throwIfAborted();
		const entry =
			file === DATABASE ? db : await optional_stat(join(directory, file));
		if (
			entry &&
			(!entry.isFile() || (file.startsWith(DATABASE) && entry.nlink !== 1))
		) {
			throw new Error(
				`CodeGraph worktree index has a non-local file: ${join(directory, file)}.`,
			);
		}
	}
	return db?.isFile() ?? false;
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

/** The action's path argument, if any, and the directory the CLI starts from. */
function target_start(args: readonly string[], cwd: string) {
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
	const start = resolve(cwd, explicit ?? ".");
	return { action, positional, path_slot, explicit, start };
}

/** A linked worktree's reserved index, and its local indexes from `start` up to its root. */
async function worktree_indexes(
	worktree: string,
	start: string,
	signal: AbortSignal,
) {
	const fingerprint = createHash("sha256")
		.update(worktree)
		.digest("hex")
		.slice(0, 24);
	const reserved = join(worktree, `.codegraph-worktree-${fingerprint}`);
	const candidates: string[] = [];
	for (const root of ancestors(start)) {
		signal.throwIfAborted();
		if (root === worktree && (await assert_local_data(reserved, signal)))
			candidates.push(reserved);
		const configured = await default_directory(root);
		for (const name of configured === DEFAULT_DIR
			? [configured]
			: [configured, DEFAULT_DIR]) {
			const legacy = join(root, name);
			if (legacy !== reserved && (await assert_local_data(legacy, signal)))
				candidates.push(legacy);
		}
		if (root === worktree) break;
	}
	return { reserved, candidates };
}

/** A checkout with no index, and the environment its CLI calls take. */
export type MissingIndex = {
	readonly root: string;
	readonly env: NodeJS.ProcessEnv;
};

/**
 * The checkout `args` act on when it has no index they could use. Undefined
 * when it has one, when `args` name no checkout, and for `init` and `unlock`.
 * A linked worktree's environment names its reserved index directory.
 */
export async function missing_index(
	args: readonly string[],
	cwd: string,
	signal: AbortSignal,
): Promise<MissingIndex | undefined> {
	const target = target_start(args, cwd);
	if (!target || target.action === "init" || target.action === "unlock")
		return undefined;
	const physical_start = await realpath(target.start).catch(() => target.start);
	const worktree = await linked_root(physical_start, signal);
	if (worktree) {
		const { reserved, candidates } = await worktree_indexes(
			worktree,
			physical_start,
			signal,
		);
		if (candidates.length > 0) return undefined;
		return {
			root: worktree,
			env: { ...process.env, CODEGRAPH_DIR: basename(reserved) },
		};
	}
	for (const root of ancestors(target.start)) {
		signal.throwIfAborted();
		const directory = join(root, await default_directory(root));
		if (await optional_stat(join(directory, DATABASE), true)) return undefined;
		if (await optional_stat(join(root, ".git"), true))
			return { root, env: process.env };
	}
	return undefined;
}

export async function prepare_index_target(
	args: readonly string[],
	cwd: string,
	signal: AbortSignal,
): Promise<IndexTarget> {
	const target = target_start(args, cwd);
	if (!target) return { args };
	const { action, positional, path_slot, explicit, start } = target;
	const physical_start = await realpath(start).catch(() => start);
	const worktree = await linked_root(physical_start, signal);
	if (worktree) {
		const { reserved, candidates } = await worktree_indexes(
			worktree,
			physical_start,
			signal,
		);
		const selected =
			candidates.length > 1
				? await initialized_directory(candidates, signal)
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
		const db = await optional_stat(join(directory, DATABASE), true);
		if (db?.isFile() && db.size >= 100) directories.push(directory);
	}
	const directory =
		directories.length < 2 && action !== "unlock"
			? directories[0]
			: await initialized_directory(directories, signal);
	return { args, directory };
}
