/**
 * The first call in a checkout of a repository with a central base index
 * (INFRA-6812). Where the checkout has no index and `codegraph-base classify`
 * lists it, the call first runs `codegraph init` through the image's launcher,
 * which installs the newest usable base and never builds the repository in
 * full, then runs the action. Where `codegraph-base` is missing or does not
 * list the checkout, the call runs as it always did.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { executable } from "./cli_command";
import { type MissingIndex, missing_index } from "./index_target";
import { type ProgressReport, type RunnerResult, run_codegraph } from "./run";

/** classify reads git config and the image's list; it needs no network. */
const CLASSIFY_DEADLINE_MS = 60_000;

const NO_BUILD = "and no local full build runs for this repository";
const LATER = "a later codegraph call tries the base again";

/** The guidance for each state the launcher's init exits with when it installs no base. */
const BASE_STATES: Readonly<Record<number, (root: string) => string>> = {
	3: (root) =>
		`CodeGraph has no index for ${root}: no central base of this repository is ready for this CodeGraph engine yet (base-missing), ${NO_BUILD}. Read the source with your usual tools; ${LATER}.`,
	4: (root) =>
		`CodeGraph has no index for ${root}: the disk has too little free space to install this repository's central base (disk-low: it needs the base's size plus 4 GiB free), ${NO_BUILD}. Free disk space, or read the source with your usual tools; ${LATER}.`,
	5: (root) =>
		`CodeGraph has no index for ${root}: the central base did not match this checkout's files, so it was removed (check-failed), ${NO_BUILD}. Read the source with your usual tools; ${LATER}.`,
};

/** The exit code of `codegraph-base classify <root>`, or undefined when it did not exit. */
async function classify(
	base: string,
	missing: MissingIndex,
	cwd: string,
	signal: AbortSignal,
): Promise<number | undefined> {
	const child = spawn(base, ["classify", missing.root], {
		cwd,
		env: missing.env,
		signal,
		stdio: "ignore",
		timeout: CLASSIFY_DEADLINE_MS,
	});
	try {
		const [code] = (await once(child, "close")) as [number | null];
		return code ?? undefined;
	} catch {
		return undefined;
	}
}

/** The checkout to give a base before `args` run, or undefined to run them as before. */
async function listed_checkout(
	args: readonly string[],
	cwd: string,
	signal: AbortSignal,
) {
	try {
		const missing = await missing_index(args, cwd, signal);
		if (!missing) return undefined;
		const base = await executable("codegraph-base", cwd, missing.env, signal);
		if (!base) return undefined;
		return (await classify(base, missing, cwd, signal)) === 0
			? missing
			: undefined;
	} catch {
		// The action's own run reports what made the checkout unreadable.
		return undefined;
	}
}

/**
 * Runs `args` as `run_codegraph` does, after installing the checkout's central
 * base when it has no index and its repository is listed. An init that
 * installs no base answers with its state's guidance, and the action does not
 * run.
 */
export async function run_with_base(
	args: readonly string[],
	cwd?: string,
	signal?: AbortSignal,
	report?: ProgressReport,
): Promise<RunnerResult> {
	const working_dir = cwd ?? process.cwd();
	const listed = await listed_checkout(
		args,
		working_dir,
		signal ?? new AbortController().signal,
	);
	if (!listed) return run_codegraph(args, cwd, signal, report);
	const init = await run_codegraph(
		["init", listed.root],
		working_dir,
		signal,
		report,
		{ base: true },
	);
	const state = BASE_STATES[init.exit_code];
	if (state) {
		const guidance = state(listed.root);
		return {
			...init,
			stdout_head: init.stdout_head
				? `${guidance}\n\n${init.stdout_head}`
				: guidance,
		};
	}
	if (init.exit_code !== 0) return init;
	const result = await run_codegraph(args, cwd, signal, report);
	return {
		...result,
		// Another call's init can install the base first; this init then finds it.
		stdout_head: `CodeGraph found no index for ${listed.root}; the checkout now has its repository's central base index.\n${result.stdout_head}`,
	};
}
