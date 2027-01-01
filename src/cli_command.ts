import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
	basename,
	delimiter,
	dirname,
	isAbsolute,
	join,
	resolve,
} from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import type { FileIdentity, PinnedCli, PinnedProgram } from "./call_identity";

const exec_file = promisify(execFile);
// mise answers in milliseconds; a loaded pod can take seconds to start it.
const MISE_TIMEOUT_MS = 10_000;
const WASM_FLAG = "--liftoff-only";
const NPM_ENTRY =
	/[/\\]@colbymchenry[/\\]codegraph[/\\]dist[/\\]bin[/\\]codegraph\.js$/;
const NPM_SHIM = /[/\\]@colbymchenry[/\\]codegraph[/\\]npm-shim\.js$/;
const SHEBANG = "#!/usr/bin/env node";
const flags_by_runtime = new Map<string, { mtime: number; flags: string[] }>();

async function executable(
	name: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
) {
	for (const segment of (env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
		signal.throwIfAborted();
		const path = resolve(cwd, segment, name);
		try {
			await access(path, constants.X_OK);
			if ((await stat(path)).isFile()) return path;
		} catch {
			// Search the same PATH as the npm script's /usr/bin/env shebang.
		}
	}
	return undefined;
}

async function node_flags(
	node: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
) {
	const runtime = await realpath(node);
	const mtime = (await stat(runtime)).mtimeMs;
	// A version manager can choose another Node without changing its own binary.
	const is_node = basename(runtime) === "node";
	const cached = is_node ? flags_by_runtime.get(runtime) : undefined;
	if (cached?.mtime === mtime) return cached.flags;
	const flags = [WASM_FLAG];
	try {
		const { stdout } = await exec_file(node, ["--version"], {
			cwd,
			env,
			signal,
			timeout: 1000,
		});
		const parsed = /^v(\d+)\.(\d+)\./.exec(stdout);
		const major = Number(parsed?.[1]);
		const minor = Number(parsed?.[2]);
		if (
			major > 21 ||
			(major === 21 && minor >= 3) ||
			(major === 20 && minor >= 11)
		) {
			flags.unshift(
				"--disable-warning=ExperimentalWarning",
				"--max-semi-space-size=16",
			);
		}
		if (is_node && parsed) flags_by_runtime.set(runtime, { mtime, flags });
	} catch {
		signal.throwIfAborted();
	}
	return flags;
}

function installed_bundle(
	entry: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	signal.throwIfAborted();
	return new Promise((accept, reject) => {
		const worker = new Worker(
			`
			const { createRequire } = require("node:module");
			const { parentPort, workerData } = require("node:worker_threads");
			let launcher;
			try {
				launcher = createRequire(workerData).resolve("@colbymchenry/codegraph-" + process.platform + "-" + process.arch + "/bin/codegraph");
			} catch {}
			parentPort.postMessage(launcher);
		`,
			{ eval: true, workerData: entry },
		);
		const abort = () => {
			void worker.terminate();
			reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		worker.once("message", (launcher: string | undefined) => {
			signal.removeEventListener("abort", abort);
			accept(launcher);
		});
		worker.once("error", (error) => {
			signal.removeEventListener("abort", abort);
			reject(error);
		});
		worker.once("exit", () => {
			signal.removeEventListener("abort", abort);
			reject(new Error("CodeGraph npm bundle lookup exited without a result."));
		});
	});
}

async function bundled_launcher(
	entry: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
) {
	const installed = await installed_bundle(entry, signal);
	if (installed) return installed;
	const platform = `${process.platform}-${process.arch}`;
	let version: unknown;
	try {
		({ version } = JSON.parse(
			await readFile(join(dirname(entry), "package.json"), {
				encoding: "utf8",
				signal,
			}),
		) as { version?: unknown });
	} catch {
		signal.throwIfAborted();
		// No readable version: no bundle cache to look in.
	}
	if (
		typeof version === "string" &&
		/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)
	) {
		const cache = env.CODEGRAPH_INSTALL_DIR
			? resolve(cwd, env.CODEGRAPH_INSTALL_DIR)
			: join(homedir(), ".codegraph");
		const cached = join(
			cache,
			"bundles",
			`${platform}-${version}`,
			"bin",
			"codegraph",
		);
		try {
			await access(cached, constants.X_OK);
			if ((await stat(cached)).isFile()) return cached;
		} catch {
			// Initial installation is not a CodeGraph tool action.
		}
	}
	throw new Error(
		"CodeGraph's npm platform bundle is missing. Run `codegraph --version` in a shell once to finish installation.",
	);
}

export function guarded_sqlite_extension(entry: string) {
	const bin = dirname(entry);
	const dist = dirname(bin);
	if (
		basename(entry) === "codegraph.js" &&
		basename(bin) === "bin" &&
		basename(dist) === "dist"
	) {
		return join(dist, "db", "codegraph-fts-scorer.so");
	}
	return undefined;
}

async function has_node_shebang(entry: string) {
	const file = await open(entry, "r");
	try {
		const prefix = Buffer.alloc(SHEBANG.length + 1);
		const { bytesRead } = await file.read(prefix);
		return prefix.subarray(0, bytesRead).toString("utf8") === `${SHEBANG}\n`;
	} finally {
		await file.close();
	}
}

/** A pinned program for the file at `real`, found as `found`. */
async function pin(
	found: string,
	real: string,
	args: readonly string[] = [],
	also: readonly string[] = [],
): Promise<PinnedProgram> {
	const files: FileIdentity[] = [];
	for (const path of [real, ...also]) {
		const identity = await stat(path, { bigint: true });
		files.push({ path, dev: identity.dev, ino: identity.ino });
	}
	return { executable: real, argv0: found, args, files };
}

/** `path`'s real file and its identity; undefined when it is not a file. */
async function pin_file(path: string): Promise<FileIdentity | undefined> {
	try {
		const real = await realpath(path);
		const found = await stat(real, { bigint: true });
		if (found.isFile()) return { path: real, dev: found.dev, ino: found.ino };
	} catch {
		// No such file: nothing to pin.
	}
	return undefined;
}

/**
 * The runtime and guarded SQLite extension of `cli`, if it has them. The
 * extension is pinned as its real file, and absent when no file is there.
 */
export async function cli_sqlite_runtime(
	cli: PinnedCli,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<{ runtime: PinnedProgram; extension?: FileIdentity } | undefined> {
	const entry = cli.resolved_path;
	const extension = guarded_sqlite_extension(entry);
	const pinned = async (runtime: PinnedProgram, path: string) => ({
		runtime,
		extension: await pin_file(path),
	});
	try {
		if (extension) {
			// The official npm entry is already resolved to Node by resolve_cli.
			if (cli.args.find((arg) => !arg.startsWith("-")) === entry)
				return pinned(await pin(cli.argv0, cli.executable), extension);
			if (!(await has_node_shebang(entry))) return undefined;
			const node = await locate("node", cwd, env, signal);
			if (node) return pinned(await pin(node.found, node.real), extension);
		}
		if (basename(entry) === "codegraph" && basename(dirname(entry)) === "bin") {
			const bundle = dirname(dirname(entry));
			const node = join(bundle, "node");
			return pinned(
				await pin(node, await realpath(node)),
				join(bundle, "lib", "dist", "db", "codegraph-fts-scorer.so"),
			);
		}
	} catch {
		signal.throwIfAborted();
		// No runtime to pin: the probe uses its fallback, and no flush starts.
	}
	return undefined;
}

function failure_text(error: unknown) {
	if (error instanceof Error && "stderr" in error) {
		const stderr = String(error.stderr).trim();
		if (stderr) return stderr;
	}
	return error instanceof Error ? error.message : String(error);
}

/** The real file `mise which name` selects in `cwd`; never mise itself. */
async function mise_which(
	mise: string,
	name: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
) {
	const refuse = (why: string) =>
		new Error(
			`CodeGraph could not find the ${name} that mise runs in ${cwd}: ${why}`,
		);
	let found: string;
	try {
		const { stdout } = await exec_file(mise, ["which", name], {
			cwd,
			env,
			signal,
			timeout: MISE_TIMEOUT_MS,
		});
		found = stdout.trimEnd();
	} catch (error) {
		signal.throwIfAborted();
		throw refuse(`\`mise which ${name}\` failed: ${failure_text(error)}`);
	}
	if (!isAbsolute(found)) throw refuse(`mise answered "${found}".`);
	const real = await realpath(found);
	if (real === mise || !(await stat(real)).isFile())
		throw refuse(`mise answered ${found}, which is not a program.`);
	await access(real, constants.X_OK);
	return { found, real };
}

/** `mise env --json` in `cwd` applied to `env`. */
async function mise_env(
	mise: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
) {
	let stdout: string;
	try {
		({ stdout } = await exec_file(mise, ["env", "--json"], {
			cwd,
			env,
			signal,
			timeout: MISE_TIMEOUT_MS,
		}));
	} catch (error) {
		signal.throwIfAborted();
		throw new Error(
			`CodeGraph could not read mise's environment for ${cwd}: ${failure_text(error)}`,
		);
	}
	const settings: unknown = JSON.parse(stdout);
	if (!settings || typeof settings !== "object" || Array.isArray(settings))
		throw new Error(
			`CodeGraph could not read mise's environment for ${cwd}: it is not a JSON object.`,
		);
	const activated = { ...env };
	for (const [key, value] of Object.entries(settings)) {
		if (typeof value === "string") activated[key] = value;
		else if (value === null) delete activated[key];
		else
			throw new Error(
				`CodeGraph could not read mise's environment for ${cwd}: ${key} is not a string.`,
			);
	}
	return activated;
}

/**
 * `name` on `env`'s PATH: the entry found and its real file. Through a mise
 * shim, the tool mise selects. Undefined when PATH has no such program.
 */
async function locate(
	name: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
) {
	const found = await executable(name, cwd, env, signal);
	if (!found) return undefined;
	const real = await realpath(found);
	return basename(real) === "mise"
		? mise_which(real, name, cwd, env, signal)
		: { found, real };
}

/** `name` on `env`'s PATH as a pinned program, or undefined when PATH has none. */
export async function locate_tool(
	name: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<PinnedProgram | undefined> {
	const tool = await locate(name, cwd, env, signal);
	return tool && pin(tool.found, tool.real);
}

/**
 * The CodeGraph CLI on `caller_env`'s PATH, pinned to the files it runs, and
 * the environment it runs in. Through a mise shim, the CLI is the tool mise
 * selects and the environment is mise's activation for `cwd`.
 */
export async function resolve_cli(
	cwd: string,
	caller_env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<{ cli?: PinnedCli; env: NodeJS.ProcessEnv }> {
	// The CLI colours its output when CI or FORCE_COLOR is set; the extension
	// reads that output (lock refusals) and shows it as text.
	let env: NodeJS.ProcessEnv = { ...caller_env, NO_COLOR: "1" };
	if (process.platform === "win32") {
		// Windows resolves the command itself.
		const cli = { executable: "codegraph", argv0: "codegraph", args: [] };
		return { cli: { ...cli, files: [], resolved_path: "codegraph" }, env };
	}
	const found = await executable("codegraph", cwd, env, signal);
	if (!found) return { env };
	let command = { found, real: await realpath(found) };
	if (basename(command.real) === "mise") {
		const mise = command.real;
		command = await mise_which(mise, "codegraph", cwd, env, signal);
		env = { ...(await mise_env(mise, cwd, env, signal)), NO_COLOR: "1" };
	}
	const entry = command.real;
	if (NPM_SHIM.test(entry)) {
		// The platform launcher execs its bundled Node. The npm shim would
		// retain an extra process while spawnSync waits for that launcher.
		const launcher = await bundled_launcher(entry, cwd, env, signal);
		const real = await realpath(launcher);
		return {
			cli: { ...(await pin(launcher, real)), resolved_path: real },
			env,
		};
	}
	const on_path = async () => ({
		cli: { ...(await pin(command.found, entry)), resolved_path: entry },
		env,
	});
	if (!NPM_ENTRY.test(entry) || !(await has_node_shebang(entry)))
		return on_path();
	const node = await locate("node", cwd, env, signal);
	if (!node) return on_path();
	// The official npm entry would otherwise fork synchronously to add this flag.
	// Supplying it directly preserves a single, signalable CLI process.
	const flags = await node_flags(node.real, cwd, env, signal);
	const cli = await pin(node.found, node.real, [...flags, entry], [entry]);
	return { cli: { ...cli, resolved_path: entry }, env };
}
