/**
 * The files a CodeGraph tool call pins when it begins, and the check that
 * each still has the identity it had then, made just before each spawn.
 */

import { lstatSync, statSync } from "node:fs";
import type { CallContext } from "./call_context";

/** A file's identity when the call began. */
export type FileIdentity = {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
};

/** A program the call runs: a real path, never a symlink, never mise's own binary. */
export type PinnedProgram = {
	/** The real path the call spawns. */
	readonly executable: string;
	/** The name it was found under (its PATH entry or mise's answer), for multicall binaries. */
	readonly argv0: string;
	/** The arguments before the caller's own: Node's switches and the npm entry. */
	readonly args: readonly string[];
	/** Each file the spawn runs, checked again just before it. */
	readonly files: readonly FileIdentity[];
};

/** The CodeGraph CLI, with the path that keys its readiness cache. */
export type PinnedCli = PinnedProgram & { readonly resolved_path: string };

function changed_file(file: FileIdentity, follow: boolean) {
	try {
		const now = follow
			? statSync(file.path, { bigint: true })
			: lstatSync(file.path, { bigint: true });
		return now.dev !== file.dev || now.ino !== file.ino;
	} catch {
		return true;
	}
}

/**
 * Just before a spawn: a refusal when the checkout, the index directory,
 * `program`'s files or the `extension` it loads are no longer what the call
 * began with. Synchronous, so a caller has nothing to await between it and
 * its spawn.
 */
export function context_changed(
	context: Pick<CallContext, "checkout" | "index_directory">,
	action: string,
	program?: PinnedProgram,
	extension?: FileIdentity,
): string | undefined {
	const refuse = (what: string, path: string) =>
		`CodeGraph did not run ${action}: ${path} is no longer the ${what} this call began with; another process moved or replaced it while the call ran.`;
	const { checkout, index_directory } = context;
	if (
		checkout?.dev !== undefined &&
		checkout.ino !== undefined &&
		changed_file(
			{ path: checkout.root, dev: checkout.dev, ino: checkout.ino },
			true,
		)
	)
		return refuse("checkout", checkout.root);
	if (
		index_directory?.dev !== undefined &&
		index_directory.ino !== undefined &&
		changed_file(
			{
				path: index_directory.path,
				dev: index_directory.dev,
				ino: index_directory.ino,
			},
			false,
		)
	)
		return refuse("index directory", index_directory.path);
	for (const file of program?.files ?? []) {
		if (changed_file(file, true)) return refuse("executable", file.path);
	}
	if (extension && changed_file(extension, true))
		return refuse("extension", extension.path);
	return undefined;
}
