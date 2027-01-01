/**
 * A stopped CodeGraph write can leave a large SQLite write-ahead log.
 * One stopped `sync` left 456 GB, which later calls spent their deadlines
 * reading before the first query.
 *
 * On Linux, the runner records the open database before signaling the
 * process. After it exits, the detached checkpoint runs on the runtime and
 * loads the guarded extension that the call pinned, checks for visible
 * writers, copies frames with PASSIVE, and limits the TRUNCATE lock wait to
 * one second. Other namespaces can still hold writers.
 * Each outcome is one JSON line in {@link wal_flush_log_path}.
 */

import { spawn } from "node:child_process";
import {
	appendFile,
	mkdir,
	readdir,
	readFile,
	readlink,
	stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CallContext } from "./call_context";
import { context_changed } from "./call_identity";
import { LEGACY_INDEX_LOCK_SCRIPT } from "./index_lock";
import { INDEX_DATABASE, OVERLAY_DATABASE } from "./index_target";
import { descendants, proc_stat } from "./process_tree";

/** A log this size or smaller is left alone: about SQLite's own automatic checkpoint. */
export const WAL_FLOOR_BYTES = 4 * 1024 * 1024;

/** How long the flush waits for another write run to let go of the database. */
const HOLD_WAIT_MS = 60_000;

/** A CodeGraph database a process has open, identified by device and inode. */
export type OpenDatabase = {
	readonly path: string;
	readonly dev: string;
	readonly ino: string;
};

/** The CodeGraph databases a stopped write leaves to flush. */
export type FlushTarget = {
	readonly databases: readonly OpenDatabase[];
};

/**
 * The flush, run as `<runtime> -e WAL_FLUSH_SCRIPT <db> <dev> <ino>
 * <floor-bytes> <log> <hold-wait-ms> <extension>` on CodeGraph's own runtime, which has
 * `node:sqlite`. CommonJS, so `-e` runs it on any Node that CodeGraph supports.
 */
export const WAL_FLUSH_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const [db, dev, ino, floor, log, hold_wait, extension] = process.argv.slice(1);
const WRITE_ACTIONS = ["init", "index", "sync"];
${LEGACY_INDEX_LOCK_SCRIPT}
const record = (fields) => {
	try {
		fs.mkdirSync(path.dirname(log), { recursive: true });
		fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), db, ...fields }) + "\\n");
	} catch {}
};
const wal_bytes = () => {
	try {
		return fs.statSync(db + "-wal").size;
	} catch {
		return 0;
	}
};
const holds_database = (pid) => {
	let fds;
	try {
		fds = fs.readdirSync("/proc/" + pid + "/fd");
	} catch {
		return false;
	}
	return fds.some((fd) => {
		try {
			const st = fs.statSync("/proc/" + pid + "/fd/" + fd, { bigint: true });
			return String(st.dev) === dev && String(st.ino) === ino;
		} catch {
			return false;
		}
	});
};
const write_run_holds = () =>
	fs.readdirSync("/proc").some((pid) => {
		if (!/^[0-9]+$/.test(pid) || pid === String(process.pid)) return false;
		let argv;
		try {
			argv = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\\0");
		} catch {
			return false;
		}
		const cli = argv.findIndex((arg) => arg.endsWith("/codegraph.js") || arg.endsWith("/codegraph"));
		return cli >= 0 && WRITE_ACTIONS.includes(argv[cli + 1]) && holds_database(pid);
	});
const checkpoint = (con, before) => {
	const started = Date.now();
	// PASSIVE copies frames without waiting for the writer lock. Keep the subsequent
	// TRUNCATE wait below CodeGraph's 5-second writer busy timeout.
	const passive = con.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
	con.exec("PRAGMA busy_timeout = 1000");
	const r = con.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
	record({
		flush: "checkpoint",
		passive,
		busy: r.busy,
		log: r.log,
		checkpointed: r.checkpointed,
		wal_before: before,
		wal_after: wal_bytes(),
		ms: Date.now() - started,
	});
};
const checkpoint_overlay = (before) => {
	// A rebuild can replace the file while we wait.
	let st;
	try {
		st = fs.statSync(db, { bigint: true });
	} catch {
		return record({ flush: "skipped", why: "the database is gone" });
	}
	if (String(st.dev) !== dev || String(st.ino) !== ino) {
		return record({ flush: "skipped", why: "another file is at the database path now" });
	}
	const { DatabaseSync } = require("node:sqlite");
	const con = new DatabaseSync(db);
	try {
		return checkpoint(con, before);
	} finally {
		con.close();
	}
};
const main = async () => {
	if (process.platform !== "linux" && path.basename(db) === ${JSON.stringify(INDEX_DATABASE)}) {
		return record({ flush: "skipped", why: "Cannot verify the SQLite retirement lock outside Linux" });
	}
	let st;
	try {
		st = fs.statSync(db, { bigint: true });
	} catch {
		return record({ flush: "skipped", why: "the database is gone" });
	}
	if (String(st.dev) !== dev || String(st.ino) !== ino) {
		return record({ flush: "skipped", why: "another file is at the database path now" });
	}
	const wait_until = Date.now() + Number(hold_wait);
	while (write_run_holds()) {
		if (Date.now() >= wait_until) {
			return record({ flush: "skipped", why: "another write run holds the database" });
		}
		await require("node:timers/promises").setTimeout(1000);
	}
	const before = wal_bytes();
	if (before <= Number(floor)) {
		return record({ flush: "skipped", why: "log is at or below the floor", wal_before: before });
	}
	if (${OVERLAY_DATABASE}.test(path.basename(db))) return checkpoint_overlay(before);
	if (path.basename(db) !== ${JSON.stringify(INDEX_DATABASE)}) {
		return record({ flush: "skipped", why: "unrecognized CodeGraph database name" });
	}

	return with_legacy_database({ db, extension, mode: "rw", expected: dev + ":" + ino },
		(con) => checkpoint(con, before),
		(why) => record({ flush: "skipped", why, wal_before: before }),
	);
};
main().catch((err) => record({ flush: "failed", error: String((err && err.message) || err) }));
`;

/** Where each flush outcome is recorded, one JSON line apiece. */
export const wal_flush_log_path = (): string =>
	join(
		process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
		"pi-codegraph",
		"wal-flush.jsonl",
	);

const open_databases = async (pid: number): Promise<OpenDatabase[]> => {
	const fd_dir = `/proc/${pid}/fd`;
	let fds: string[];
	try {
		fds = await readdir(fd_dir);
	} catch {
		return [];
	}
	const found: OpenDatabase[] = [];
	for (const fd of fds) {
		try {
			const path = await readlink(join(fd_dir, fd));
			// A deleted file reads "<path> (deleted)", so it never matches.
			const file = basename(path);
			if (file !== INDEX_DATABASE && !OVERLAY_DATABASE.test(file)) continue;
			const fd_info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8");
			const flags = /^flags:\s*([0-7]+)$/m.exec(fd_info)?.[1];
			// A shared CLI also opens its immutable base. Only a writer leaves WAL frames.
			if (!flags || (Number.parseInt(flags, 8) & 3) === 0) continue;
			const st = await stat(join(fd_dir, fd), { bigint: true });
			const dev = String(st.dev);
			const ino = String(st.ino);
			// Each of CodeGraph's worker threads holds a connection: one flush per file.
			if (!found.some((db) => db.dev === dev && db.ino === ino)) {
				found.push({ path, dev, ino });
			}
		} catch {
			// The descriptor closed between the listing and the read.
		}
	}
	return found;
};

/** `databases`, when `pid` is still the process that started at `start`. */
async function flush_target(
	pid: number,
	databases: readonly OpenDatabase[],
	start?: string,
): Promise<FlushTarget | undefined> {
	try {
		if (start !== undefined && (await proc_stat(pid))[19] !== start) return;
		return { databases };
	} catch {
		return undefined;
	}
}

/**
 * The CodeGraph databases `pid` or one of its children has open for writing:
 * the CLI may run under a launcher that does not exec. Undefined when neither
 * has one open, or off Linux. Only the databases: the flush runs the runtime
 * and extension the call pinned, not those of the process it stops.
 */
export const find_flush_target = async (
	pid: number,
): Promise<FlushTarget | undefined> => {
	if (process.platform !== "linux") return undefined;
	const own_databases = await open_databases(pid);
	if (own_databases.length > 0) return flush_target(pid, own_databases);
	for (const child of await descendants(pid)) {
		const databases = await open_databases(child.pid);
		if (databases.length === 0) continue;
		const target = await flush_target(child.pid, databases, child.start);
		if (target) return target;
	}
	return undefined;
};

/**
 * Starts the flush of each database in `target`, detached and at idle IO
 * priority, so it outlives the tool call and the session that made it. A
 * flush spawns only the runtime and loads only the guarded extension that
 * the call pinned, just after a check that the checkout, its index
 * directory, the runtime's files and the extension are still the files the
 * call began with. When the call pinned no runtime, or one of those files
 * changed, it records why and spawns nothing. `ionice` and `nice` come from
 * PATH and are not checked.
 */
export const start_wal_flush = async (
	target: FlushTarget,
	context: Pick<CallContext, "checkout" | "index_directory" | "sqlite" | "env">,
): Promise<void> => {
	const log = wal_flush_log_path();
	try {
		await mkdir(dirname(log), { recursive: true });
	} catch {
		// The flush records nothing then; it still runs.
	}
	const { sqlite } = context;
	const skipped: string[] = [];
	for (const db of target.databases) {
		// Nothing to await from this check to the spawn.
		const why = sqlite
			? context_changed(
					context,
					"the write-ahead-log flush",
					sqlite.runtime,
					sqlite.extension,
				)
			: "CodeGraph did not run the write-ahead-log flush: the call pinned no SQLite runtime for its CLI.";
		if (why || !sqlite) {
			const at = new Date().toISOString();
			skipped.push(
				`${JSON.stringify({ at, db: db.path, flush: "skipped", why })}\n`,
			);
			continue;
		}
		const child = spawn(
			"ionice",
			[
				"-t",
				"-c3",
				"nice",
				"-n19",
				sqlite.runtime.executable,
				"-e",
				WAL_FLUSH_SCRIPT,
				db.path,
				db.dev,
				db.ino,
				String(WAL_FLOOR_BYTES),
				log,
				String(HOLD_WAIT_MS),
				sqlite.extension?.path ?? "",
			],
			{ detached: true, env: { ...context.env }, stdio: "ignore" },
		);
		// No ionice on this machine: the log stays until the next write closes it.
		child.on("error", () => {});
		child.unref();
	}
	if (skipped.length === 0) return;
	try {
		await appendFile(log, skipped.join(""));
	} catch {
		// The skip goes unrecorded, as a flush whose log cannot be written does.
	}
};
