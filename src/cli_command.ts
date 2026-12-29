import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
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

export async function cli_command(
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
	pin_executable = false,
): Promise<CliCommand> {
	const fallback = {
		executable: "codegraph",
		args,
		env,
		resolved_path: "codegraph",
	};
	if (process.platform === "win32") return fallback;
	const command = await executable("codegraph", cwd, env, signal);
	if (!command) return fallback;
	const entry = await realpath(command);
	const on_path = {
		...fallback,
		executable: pin_executable ? entry : command,
		resolved_path: entry,
	};
	if (NPM_SHIM.test(entry)) {
		// The platform launcher execs its bundled Node. The npm shim would
		// retain an extra process while spawnSync waits for that launcher.
		const launcher = await bundled_launcher(entry, cwd, env, signal);
		const resolved_path = await realpath(launcher);
		return {
			executable: pin_executable ? resolved_path : launcher,
			args,
			env,
			resolved_path,
		};
	}
	if (!NPM_ENTRY.test(entry)) return on_path;
	const file = await open(entry, "r");
	try {
		const prefix = Buffer.alloc(SHEBANG.length + 1);
		const { bytesRead } = await file.read(prefix);
		if (prefix.subarray(0, bytesRead).toString("utf8") !== `${SHEBANG}\n`)
			return on_path;
	} finally {
		await file.close();
	}
	const node = await executable("node", cwd, env, signal);
	if (!node) return on_path;
	// The official npm entry would otherwise fork synchronously to add this flag.
	// Supplying it directly preserves a single, signalable CLI process.
	const flags = await node_flags(node, cwd, env, signal);
	return {
		executable: pin_executable ? await realpath(node) : node,
		args: [...flags, entry, ...args],
		env,
		resolved_path: entry,
	};
}
