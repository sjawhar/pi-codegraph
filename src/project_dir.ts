import { statSync } from "node:fs";
import { resolve } from "node:path";

/** The directory an init or index runs in, with its identity when the call began. */
export type ProjectDir = { path: string; dev: number; ino: number };

/** The directory `path` names and its identity, or undefined when it names none. */
function directory_identity(path: string): ProjectDir | undefined {
	try {
		const found = statSync(path);
		if (found.isDirectory()) return { path, dev: found.dev, ino: found.ino };
	} catch {}
	return undefined;
}

/**
 * CodeGraph's init creates the directory it is given, so an init or index
 * runs only in a directory that exists: the path after the action, else the
 * working directory. Other actions get undefined. The runner reads the
 * arguments of the call when it begins, and the CLI's own arguments once it
 * has rewritten them.
 */
export function project_dir(
	args: readonly string[],
	cwd: string,
): ProjectDir | { refused: string } | undefined {
	const action = args[0];
	if (action !== "init" && action !== "index") return undefined;
	const explicit = args[1] && !args[1].startsWith("-") ? args[1] : undefined;
	const path = resolve(cwd, explicit ?? ".");
	return (
		directory_identity(path) ?? {
			refused: `CodeGraph did not run ${action}: ${path} is not an existing directory.`,
		}
	);
}

/**
 * Just before the CLI starts: a refusal unless each path still names the
 * directory it named when the call began. A call can wait up to 15 minutes for
 * the pod's build lock, and another process can move or remove a directory
 * meanwhile; the CLI would then create a new one at the path. The runner
 * passes the directory of the call and the one the CLI's own arguments name,
 * which for a linked worktree is its physical root or an alias of it, and
 * calls this with nothing to await between it and the spawn.
 */
export function project_dir_changed(
	action: string,
	...dirs: readonly (ProjectDir | undefined)[]
): string | undefined {
	for (const dir of dirs) {
		if (!dir) continue;
		const now = directory_identity(dir.path);
		if (now?.dev === dir.dev && now.ino === dir.ino) continue;
		return `CodeGraph did not run ${action}: ${dir.path} is no longer the directory this ${action} began with; another process moved or removed it while the call waited.`;
	}
	return undefined;
}
