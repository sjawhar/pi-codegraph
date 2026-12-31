import { statSync } from "node:fs";
import { resolve } from "node:path";

/** The directory an init or index runs in, with its identity when the call began. */
export type ProjectDir = { path: string; dev: number; ino: number };

/**
 * CodeGraph's init creates the directory it is given, so an init or index
 * runs only in a directory that exists: the path after the action, else the
 * working directory. Reads it once, when the call begins; other actions get
 * undefined.
 */
export function project_dir(
	args: readonly string[],
	cwd: string,
): ProjectDir | { refused: string } | undefined {
	const action = args[0];
	if (action !== "init" && action !== "index") return undefined;
	const explicit = args[1] && !args[1].startsWith("-") ? args[1] : undefined;
	const path = resolve(cwd, explicit ?? ".");
	try {
		const found = statSync(path);
		if (found.isDirectory()) return { path, dev: found.dev, ino: found.ino };
	} catch {}
	return {
		refused: `CodeGraph did not run ${action}: ${path} is not an existing directory.`,
	};
}

/**
 * Just before the CLI starts: a refusal unless the path still names the
 * directory the call began with. A call can wait up to 15 minutes for the
 * pod's build lock, and another process can move or remove that directory
 * meanwhile; the CLI would then create a new one at the path. The runner
 * calls this with nothing to await between it and the spawn.
 */
export function project_dir_changed(
	action: string,
	dir: ProjectDir | undefined,
): string | undefined {
	if (!dir) return undefined;
	try {
		const now = statSync(dir.path);
		if (now.isDirectory() && now.dev === dir.dev && now.ino === dir.ino)
			return undefined;
	} catch {}
	return `CodeGraph did not run ${action}: ${dir.path} is no longer the directory this ${action} began with; another process moved or removed it while the call waited.`;
}
