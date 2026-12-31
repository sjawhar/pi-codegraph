import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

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
 * directory it named when the runner read it, and the call's directory, as
 * the kernel resolves it now, is the CLI's directory or lies below it. A call
 * can wait up to 15 minutes for the pod's build lock, and another process can
 * move or remove a directory meanwhile; the CLI would then create a new one
 * at the path. For a linked worktree the CLI's directory is the worktree's
 * physical root, or an alias of it, which the runner reads only once it has
 * prepared the CLI's arguments: a move during that preparation, with another
 * directory put at the old path, keeps both identities and fails only the
 * last test. That test does not catch a move of the worktree beneath the new
 * directory at its old path, with the call's link re-pointed there: the CLI
 * then runs on the new directory. An init can create an index there, and an
 * index deletes and rebuilds the database at the data path it selects there:
 * the new directory's own, or, through an index alias, the moved worktree's.
 * The runner calls this with nothing to await between it and the spawn.
 */
export function project_dir_changed(
	action: string,
	project: ProjectDir | undefined,
	cli?: ProjectDir,
): string | undefined {
	for (const dir of [project, cli]) {
		if (!dir) continue;
		const now = directory_identity(dir.path);
		if (now?.dev === dir.dev && now.ino === dir.ino) continue;
		return `CodeGraph did not run ${action}: ${dir.path} is no longer the directory this ${action} began with; another process moved or removed it while the call waited.`;
	}
	if (!project || !cli) return undefined;
	try {
		const below = relative(realpathSync(cli.path), realpathSync(project.path));
		if (!isAbsolute(below) && below !== ".." && !below.startsWith(`..${sep}`))
			return undefined;
	} catch {}
	return `CodeGraph did not run ${action}: ${project.path} no longer lies in ${cli.path}, the directory the CLI would build in; another process moved a directory while the call waited.`;
}
