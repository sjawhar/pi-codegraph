/**
 * What one CodeGraph tool call runs with, read once before its first
 * CodeGraph subprocess and passed to every step: status, prepare, init, the
 * action, the schema probe and the write-ahead-log flush. No step reads
 * `process.env` or resolves the CLI again, so the steps of one call cannot
 * disagree about the checkout, the index directory or the executable.
 */

import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { FileIdentity, PinnedCli, PinnedProgram } from "./call_identity";
import { cli_sqlite_runtime, locate_tool, resolve_cli } from "./cli_command";
import { default_directory, index_request } from "./index_target";

const exec_file = promisify(execFile);

/** The checkout a call works on, with its directory's identity when it existed then. */
export type Checkout = {
	readonly root: string;
	readonly physical: string;
	readonly dev?: bigint;
	readonly ino?: bigint;
};

/** A shared checkout's index directory; no identity while it does not exist. */
export type IndexDirectory = {
	readonly path: string;
	readonly dev?: bigint;
	readonly ino?: bigint;
};

export type CallContext = {
	readonly cwd: string;
	/** The one environment every step uses: the caller's, mise's activation, NO_COLOR. */
	readonly env: Readonly<NodeJS.ProcessEnv>;
	/** Undefined when no CodeGraph CLI is on PATH. */
	readonly cli?: PinnedCli;
	/**
	 * The runtime of `cli`, and its guarded SQLite extension as a real path
	 * with its identity when the call began, for the schema probe and the
	 * write-ahead-log flush. No extension when none existed then.
	 */
	readonly sqlite?: {
		readonly runtime: PinnedProgram;
		readonly extension?: FileIdentity;
	};
	/** `codegraph-bases`, for a shared call; undefined when it is not on PATH. */
	readonly bases?: PinnedProgram;
	readonly codegraph_dir?: string;
	readonly shared_config?: string;
	/** `prepare --store`: the directory of `shared_config`. */
	readonly store?: string;
	readonly checkout?: Checkout;
	/** A shared call's index directory: the checkout's default data directory. */
	readonly index_directory?: IndexDirectory;
};

/** Whether this call prepares and initializes a shared checkout. */
export function shared_call(context: CallContext, args: readonly string[]) {
	return context.shared_config !== undefined && args[0] !== "unlock";
}

async function git_toplevel(context: CallContext, signal: AbortSignal) {
	try {
		const { stdout } = await exec_file(
			"git",
			["rev-parse", "--show-toplevel"],
			{ cwd: context.cwd, env: context.env, signal, timeout: 1000 },
		);
		const checkout = stdout.trimEnd();
		if (isAbsolute(checkout)) return checkout;
	} catch {
		signal.throwIfAborted();
	}
	return undefined;
}

async function checkout_of(root: string): Promise<Checkout> {
	try {
		const physical = await realpath(root);
		const found = await stat(physical, { bigint: true });
		return { root, physical, dev: found.dev, ino: found.ino };
	} catch {
		// A path that names nothing: the CLI reports it.
		return { root, physical: root };
	}
}

async function index_directory_of(
	checkout: Checkout,
	context: CallContext,
): Promise<IndexDirectory> {
	const path = join(
		checkout.physical,
		await default_directory(checkout.physical, context),
	);
	try {
		const found = lstatSync(path, { bigint: true });
		return { path, dev: found.dev, ino: found.ino };
	} catch {
		return { path };
	}
}

/**
 * Reads the call's context: the CLI and its environment (mise's activation
 * included), the variables CodeGraph reads from that environment, and the
 * checkout the arguments name. The only reader of `caller_env`.
 */
export async function call_context(
	args: readonly string[],
	cwd: string,
	caller_env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<CallContext> {
	signal.throwIfAborted();
	const { cli, env } = await resolve_cli(cwd, caller_env, signal);
	Object.freeze(env);
	const shared_config = env.CODEGRAPH_SHARED_CONFIG || undefined;
	const base: CallContext = {
		cwd,
		env,
		cli,
		sqlite: cli && (await cli_sqlite_runtime(cli, cwd, env, signal)),
		codegraph_dir: env.CODEGRAPH_DIR,
		shared_config,
		store: shared_config && dirname(resolve(cwd, shared_config)),
	};
	const request = index_request(args, cwd);
	if (!request) return Object.freeze(base);
	if (!shared_call(base, args)) {
		return Object.freeze({
			...base,
			checkout: await checkout_of(request.root),
		});
	}
	const root = request.explicit
		? request.root
		: ((await git_toplevel(base, signal)) ?? request.root);
	const checkout = await checkout_of(root);
	return Object.freeze({
		...base,
		bases: await locate_tool("codegraph-bases", cwd, env, signal),
		checkout,
		index_directory:
			checkout.dev === undefined
				? undefined
				: await index_directory_of(checkout, base),
	});
}
