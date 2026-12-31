import { Worker } from "node:worker_threads";

export const SCHEMA_SELECT =
	"SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes'";

export function probe_schema_in_thread(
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
