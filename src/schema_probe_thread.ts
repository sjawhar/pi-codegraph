import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import type { CallContext } from "./call_context";
import { context_changed } from "./call_identity";
import { LEGACY_INDEX_LOCK_SCRIPT } from "./index_lock";

const SCHEMA_SELECT =
	"SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes'";

const exec_file = promisify(execFile);
const SCHEMA_PROBE_SCRIPT = `
const { join } = require("node:path");
${LEGACY_INDEX_LOCK_SCRIPT}
const [extension, database, ...directories] = process.argv.slice(1);
// A missing or unloadable guarded extension disables the entire probe.
load_legacy_sqlite(extension);
const selected = directories.find((directory) => {
	const db = join(directory, database);
	// SQLITE_NOTADB is a negative result. A busy or unverifiable index still
	// takes precedence over an ancestor.
	const unknown = (error) => error?.errcode !== 26;
	try {
		return with_legacy_database({ db, extension, mode: "ro" }, (connection) =>
			Boolean(connection.prepare(${JSON.stringify(SCHEMA_SELECT)}).get()),
			(_reason, error) => unknown(error));
	} catch (error) {
		return unknown(error);
	}
});
process.stdout.write(JSON.stringify(selected ?? null));
`;

// `undefined` means the guarded probe is unavailable; `null` means it found no schema.
export async function probe_schema(
	directories: readonly string[],
	database_name: string,
	context: CallContext,
	signal: AbortSignal,
): Promise<string | null | undefined> {
	signal.throwIfAborted();
	if (directories.length === 0) return null;
	const { sqlite } = context;
	const changed = context_changed(context, "the schema probe", sqlite?.runtime);
	if (changed) throw new Error(changed);
	if (process.platform !== "linux")
		return (
			(await probe_schema_in_thread(directories, database_name, signal)) ?? null
		);
	try {
		if (
			!sqlite ||
			!statSync(sqlite.extension, { throwIfNoEntry: false })?.isFile()
		)
			return undefined;
		const { stdout } = await exec_file(
			sqlite.runtime.executable,
			[
				"-e",
				SCHEMA_PROBE_SCRIPT,
				sqlite.extension,
				database_name,
				...directories,
			],
			{ cwd: context.cwd, env: context.env, signal, killSignal: "SIGKILL" },
		);
		const selected: unknown = JSON.parse(stdout);
		return selected === null
			? null
			: (directories.find((directory) => directory === selected) ??
					directories[0]);
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}

export async function cli_status_directory(
	context: CallContext,
	root: string,
	signal: AbortSignal,
	directory_name?: string,
) {
	const { cli } = context;
	if (!cli) return undefined;
	const env =
		directory_name === undefined
			? context.env
			: { ...context.env, CODEGRAPH_DIR: directory_name };
	const changed = context_changed(context, "the stock status probe", cli);
	if (changed) throw new Error(changed);
	try {
		const { stdout } = await exec_file(
			cli.executable,
			[...cli.args, "status", root, "--json"],
			{ cwd: context.cwd, env, signal, killSignal: "SIGKILL" },
		);
		const status = JSON.parse(stdout);
		return status?.initialized === true && typeof status.indexPath === "string"
			? status.indexPath
			: undefined;
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}

function probe_schema_in_thread(
	directories: readonly string[],
	database_name: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	return new Promise((accept, reject) => {
		const cancelled = new Int32Array(
			new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
		);
		const worker = new Worker(
			`
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { join } = require("node:path");
const { directories, database_name, cancelled } = workerData;
const selected = directories.find((directory) => {
	if (Atomics.load(cancelled, 0) !== 0) return false;
	try {
		const connection = new DatabaseSync(join(directory, database_name), { readOnly: true });
		try {
			return Boolean(connection.prepare(${JSON.stringify(SCHEMA_SELECT)}).get());
		} finally {
			connection.close();
		}
	} catch (error) {
		// SQLITE_NOTADB is a negative result. Other failures leave the schema unknown.
		return error.errcode !== 26;
	}
});
parentPort.postMessage(selected);
`,
			{ eval: true, workerData: { directories, database_name, cancelled } },
		);
		const abort = () => {
			// Let the worker finish any SQLite I/O and close its connection.
			Atomics.store(cancelled, 0, 1);
			worker.unref();
			reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		worker.once("message", (directory: string | undefined) => {
			signal.removeEventListener("abort", abort);
			accept(directory);
		});
		worker.once("error", (error) => {
			signal.removeEventListener("abort", abort);
			reject(error);
		});
		worker.once("exit", () => {
			signal.removeEventListener("abort", abort);
			reject(new Error("CodeGraph schema probe exited without a result."));
		});
	});
}
