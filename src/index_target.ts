import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";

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
};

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
		if (!entry.isFile()) return undefined;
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
		// A submodule or a checkout with a separate Git directory is not a linked worktree.
		return undefined;
	}
	return undefined;
}

async function default_directory(root: string) {
	const configured = process.env.CODEGRAPH_DIR?.trim();
	if (configured) {
		// CodeGraph accepts one directory segment, including on Windows.
		return configured === "." ||
			configured.includes("..") ||
			/[/\\:]/.test(configured) ||
			configured.includes("\0")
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

export async function prepare_index_target(
	args: readonly string[],
	cwd: string,
	signal: AbortSignal,
): Promise<IndexTarget> {
	const action = args[0] ?? "";
	const positional = POSITIONAL_PATHS.includes(action);
	if (!positional && !QUERY_PATHS.includes(action)) return { args };
	const flag = positional ? -1 : args.lastIndexOf("--path");
	const path_slot = positional ? 1 : flag === -1 ? -1 : flag + 1;
	const candidate = args[path_slot];
	const explicit =
		candidate && !candidate.startsWith("-") ? candidate : undefined;
	const start = resolve(cwd, explicit ?? ".");
	const physical_start = await realpath(start).catch(() => start);
	const worktree = await linked_root(physical_start, signal);
	if (worktree) {
		const fingerprint = createHash("sha256")
			.update(worktree)
			.digest("hex")
			.slice(0, 24);
		const name = `.codegraph-worktree-${fingerprint}`;
		const directory = join(worktree, name);
		// Even a damaged local SQLite file can cause the CLI to fall back to an ancestor.
		for (const parent of ancestors(dirname(worktree))) {
			signal.throwIfAborted();
			if (await optional_stat(join(parent, name))) {
				throw new Error(
					`CodeGraph cannot isolate the worktree index: ${join(parent, name)} already exists outside ${worktree}.`,
				);
			}
		}
		const data = await optional_stat(directory);
		if (data && !data.isDirectory())
			throw new Error(
				`CodeGraph worktree index is not a local directory: ${directory}.`,
			);
		for (const file of [
			DATABASE,
			`${DATABASE}-wal`,
			`${DATABASE}-shm`,
			"codegraph.lock",
			"writer.pid",
			"rebuild.pid",
		]) {
			signal.throwIfAborted();
			const entry = await optional_stat(join(directory, file));
			if (
				entry &&
				(!entry.isFile() || (file.startsWith(DATABASE) && entry.nlink !== 1))
			) {
				throw new Error(
					`CodeGraph worktree index has a non-local file: ${join(directory, file)}.`,
				);
			}
			if (file === DATABASE && !entry && action !== "init") {
				throw new Error(
					`CodeGraph is not initialized in linked worktree ${worktree}. Run the CodeGraph tool's init action for this worktree.`,
				);
			}
		}
		const local = [...args];
		if (explicit) local[path_slot] = worktree;
		else if (positional) local.splice(1, 0, worktree);
		else local.push("--path", worktree);
		if (action === "init") local.push("--local-only");
		return {
			args: local,
			directory,
			env: { ...process.env, CODEGRAPH_DIR: name },
		};
	}
	// init and an explicitly targeted index rebuild do not use the CLI's ancestor fallback.
	const exact =
		action === "init" || (action === "index" && explicit !== undefined);
	for (const root of ancestors(start)) {
		signal.throwIfAborted();
		const directory = join(root, await default_directory(root));
		if (
			exact ||
			(await optional_stat(join(directory, DATABASE), true))?.isFile()
		)
			return { args, directory };
	}
	return { args };
}
