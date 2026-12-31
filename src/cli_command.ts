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

const exec_file = promisify(execFile);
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
	const { version } = JSON.parse(
		await readFile(join(dirname(entry), "package.json"), {
			encoding: "utf8",
			signal,
		}),
	) as { version?: unknown };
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

export type CliCommand = {
	readonly executable: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly resolved_path: string;
};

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

export async function cli_sqlite_runtime(
	command: CliCommand,
	cwd: string,
	signal: AbortSignal,
) {
	const entry = command.resolved_path;
	const extension = guarded_sqlite_extension(entry);
	if (extension) {
		// The official npm entry is already resolved to Node by cli_command.
		if (command.args.find((arg) => !arg.startsWith("-")) === entry) {
			return { runtime: command.executable, extension };
		}
		if (!(await has_node_shebang(entry))) return undefined;
		const runtime = await executable("node", cwd, command.env, signal);
		if (runtime) return { runtime, extension };
	}
	if (basename(entry) === "codegraph" && basename(dirname(entry)) === "bin") {
		const bundle = dirname(dirname(entry));
		const dist = join(bundle, "lib", "dist");
		return {
			runtime: join(bundle, "node"),
			extension: join(dist, "db", "codegraph-fts-scorer.so"),
		};
	}
	return undefined;
}

async function mise_codegraph(
	mise: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
) {
	try {
		const { stdout } = await exec_file(mise, ["which", "codegraph"], {
			cwd,
			env,
			signal,
			timeout: 2000,
		});
		const path = stdout.trimEnd();
		if (!isAbsolute(path)) return undefined;
		const entry = await realpath(path);
		if (entry === mise || !(await stat(entry)).isFile()) return undefined;
		await access(entry, constants.X_OK);
		const activation = await exec_file(mise, ["env", "--json"], {
			cwd,
			env,
			signal,
			timeout: 2000,
		});
		const settings: unknown = JSON.parse(activation.stdout);
		if (!settings || typeof settings !== "object" || Array.isArray(settings))
			return undefined;
		const activated = { ...env };
		for (const [key, value] of Object.entries(settings)) {
			if (typeof value === "string") activated[key] = value;
			else if (value === null) delete activated[key];
			else return undefined;
		}
		return { entry, env: { ...activated, NO_COLOR: "1" } };
	} catch {
		signal.throwIfAborted();
		// A missing mise tool still reports the shim's own failure when run.
	}
	return undefined;
}

export async function cli_command(
	args: readonly string[],
	cwd: string,
	caller_env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<CliCommand> {
	// The CLI colours its output when CI or FORCE_COLOR is set; the extension
	// reads that output (lock refusals) and shows it as text.
	let env = { ...caller_env, NO_COLOR: "1" };
	const fallback = {
		executable: "codegraph",
		args,
		env,
		resolved_path: "codegraph",
	};
	if (process.platform === "win32") return fallback;
	let command = await executable("codegraph", cwd, env, signal);
	if (!command) return fallback;
	let entry = await realpath(command);
	if (basename(entry) === "mise") {
		const resolved = await mise_codegraph(entry, cwd, env, signal);
		if (resolved) {
			command = entry = resolved.entry;
			env = resolved.env;
		}
	}
	const on_path = {
		...fallback,
		env,
		executable: command,
		resolved_path: entry,
	};
	if (NPM_SHIM.test(entry)) {
		// The platform launcher execs its bundled Node. The npm shim would
		// retain an extra process while spawnSync waits for that launcher.
		const launcher = await bundled_launcher(entry, cwd, env, signal);
		const resolved_path = await realpath(launcher);
		return {
			executable: launcher,
			args,
			env,
			resolved_path,
		};
	}
	if (!NPM_ENTRY.test(entry) || !(await has_node_shebang(entry)))
		return on_path;
	const node = await executable("node", cwd, env, signal);
	if (!node) return on_path;
	// The official npm entry would otherwise fork synchronously to add this flag.
	// Supplying it directly preserves a single, signalable CLI process.
	const flags = await node_flags(node, cwd, env, signal);
	return {
		executable: node,
		args: [...flags, entry, ...args],
		env,
		resolved_path: entry,
	};
}
