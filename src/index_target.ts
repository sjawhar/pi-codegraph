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
import type { CallContext } from "./call_context";
import {
	retained_by_retirement,
	retirement_pending,
} from "./pending_retirement";
import { cli_status_directory, probe_schema } from "./schema_probe_thread";

export const INDEX_DATABASE = "codegraph.db";
export const OVERLAY_DATABASE = /^overlay-[a-f0-9]{64}\.db$/;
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
	readonly delegate_unlock?: boolean;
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

/** The data directory CodeGraph uses in `root` under the call's environment. */
export async function default_directory(
	root: string,
	context: Pick<CallContext, "codegraph_dir" | "env">,
) {
	const configured = context.codegraph_dir?.trim();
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
		(context.env.WSL_DISTRO_NAME ||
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
	context: CallContext,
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
	const directory = join(root, await default_directory(root, context));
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
	context: CallContext,
	signal: AbortSignal,
) {
	if (!(await optional_stat(join(directory, INDEX_DATABASE), true))?.isFile())
		return false;
	const selected = await probe_schema(
		[directory],
		INDEX_DATABASE,
		context,
		signal,
	);
	if (selected !== undefined) return selected !== null;
	return (
		directory ===
		(await cli_status_directory(
			context,
			dirname(directory),
			signal,
			basename(directory),
		))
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
		if (
			!entry.isFile() ||
			(sqlite_file &&
				entry.nlink !== 1 &&
				!(await retained_by_retirement(directory, file, entry)))
		) {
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
	return retirement_pending(directory);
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
	context: CallContext,
	signal: AbortSignal,
	checkout_root?: string,
): Promise<IndexTarget> {
	const request = index_request(args, context.cwd);
	if (!request) return { args };
	const action = args[0];
	const { explicit, positional, path_slot } = request;
	const start = checkout_root ?? request.root;
	// The call's checkout as the call read it, shared or not, if it existed
	// then; a changed one is refused before each spawn.
	const physical_start =
		context.checkout?.root === start && context.checkout.dev !== undefined
			? context.checkout.physical
			: await realpath(start).catch(() => start);
	const worktree = await linked_root(physical_start, signal);
	if (checkout_root) {
		const directory =
			context.index_directory?.path ??
			join(physical_start, await default_directory(physical_start, context));
		if (worktree) {
			await assert_local_data(directory, signal);
			if (worktree !== physical_start) {
				await assert_local_data(
					join(worktree, await default_directory(worktree, context)),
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
	if (action === "unlock" && context.shared_config) {
		const directory = await checkout_overlay_directory(
			physical_start,
			context,
			signal,
			{ verify_local: true },
		);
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
			const configured = await default_directory(root, context);
			for (const name of configured === DEFAULT_DIR
				? [configured]
				: [configured, DEFAULT_DIR]) {
				const legacy = join(root, name);
				if (legacy !== reserved && (await holds_index(legacy, signal)))
					candidates.push(legacy);
			}
			if (root === worktree) break;
		}
		let selected: string | null | undefined = candidates[0];
		if (candidates.length > 1) {
			selected = await probe_schema(
				candidates,
				INDEX_DATABASE,
				context,
				signal,
			);
			if (selected === undefined) {
				for (const directory of candidates) {
					if (
						(await retirement_pending(directory)) ||
						directory ===
							(await cli_status_directory(
								context,
								dirname(directory),
								signal,
								basename(directory),
							))
					) {
						selected = directory;
						break;
					}
				}
			}
		}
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
			env: { ...context.env, CODEGRAPH_DIR: name },
		};
	}
	// init and an explicitly targeted index rebuild do not use the CLI's ancestor fallback.
	const exact =
		action === "init" || (action === "index" && explicit !== undefined);
	const directories: string[] = [];
	for (const root of ancestors(start)) {
		signal.throwIfAborted();
		const name = await default_directory(root, context);
		const directory = join(root, name);
		if (exact) return { args, directory };
		// Looked up in the checkout the call read. If the call recorded its
		// identity, the CLI's path names it again at the spawn or is refused.
		const checked = join(root === start ? physical_start : root, name);
		if (await retirement_pending(checked)) {
			directories.push(directory);
			continue;
		}
		const db = await optional_stat(join(checked, INDEX_DATABASE), true);
		if (db?.isFile() && db.size >= 100) directories.push(directory);
	}
	if (directories.length < 2 && action !== "unlock")
		return { args, directory: directories[0] };
	const guarded = await probe_schema(
		directories,
		INDEX_DATABASE,
		context,
		signal,
	);
	if (guarded !== undefined) return { args, directory: guarded ?? undefined };
	const selected = await cli_status_directory(context, start, signal);
	for (const directory of directories) {
		if (directory === selected || (await retirement_pending(directory)))
			return { args, directory };
	}
	return { args, delegate_unlock: true };
}
