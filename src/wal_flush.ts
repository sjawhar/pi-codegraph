/**
 * Flush the write-ahead log a stopped CodeGraph write leaves behind.
 *
 * CodeGraph installs no SIGTERM handler for `init`, `index` or `sync`, so a
 * write the runner stops at its deadline or on cancellation ends at the signal
 * and leaves `codegraph.db-wal` as it was. The next process to open the
 * database must read the whole log before its first query. On 2026-12-04 one
 * stopped `sync` left a 456 GB log, and every later call on that checkout
 * spent its own deadline reading it.
 *
 * So, before it signals a write, the runner reads which CodeGraph database the
 * process has open (through `/proc`, Linux only) and the runtime it runs on.
 * Once the process has exited it starts {@link WAL_FLUSH_SCRIPT} on that
 * runtime, detached, at idle IO priority. The script checks for other writes
 * visible in its process namespace, then copies frames with PASSIVE before a
 * TRUNCATE with a one-second busy timeout. A writer outside that namespace can
 * still be active. Each outcome is one JSON line in {@link wal_flush_log_path}.
 */

import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** CodeGraph's database file name (its `DATABASE_FILENAME`). */
const DATABASE_FILENAME = "codegraph.db";

/**
 * The container that holds the index in cgcow's cow mode, where
 * `codegraph.db` is a pointer to it. The process holds this file open.
 */
const CONTAINER_NAME = /^codegraph\.db\.cgcow-[0-9a-f]{32}$/;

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

/**
 * What a stopped write leaves to flush, the runtime that can open it, and
 * the `cgcow.so` that the process had mapped, when it had cgcow loaded.
 */
export type FlushTarget = {
	readonly runtime: string;
	readonly cgcow?: string;
	readonly databases: readonly OpenDatabase[];
};

/**
 * The flush, run as `<runtime> -e WAL_FLUSH_SCRIPT <db> <dev> <ino>
 * <floor-bytes> <log> <hold-wait-ms> [<cgcow.so>]` on CodeGraph's own
 * runtime, which has `node:sqlite`. CommonJS, so `-e` runs it on any Node
 * that CodeGraph supports. A cgcow file (the container by its name, or a file
 * with the pointer or container magic) is opened only after the script loads
 * `<cgcow.so>` into its SQLite: a SQLite without cgcow that checkpoints a
 * container's log writes pages over the container's header.
 */
export const WAL_FLUSH_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const [db, dev, ino, floor, log, hold_wait, cgcow] = process.argv.slice(1);
const CONTAINER_NAME = new RegExp(${JSON.stringify(CONTAINER_NAME.source)});
const WRITE_ACTIONS = ["init", "index", "sync"];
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
const cow_file = () => {
	if (CONTAINER_NAME.test(path.basename(db))) return true;
	const head = Buffer.alloc(16);
	const fd = fs.openSync(db, "r");
	try {
		fs.readSync(fd, head, 0, 16, 0);
	} finally {
		fs.closeSync(fd);
	}
	return ["CGCOW-CONTAINER1", "CGCOW-POINTER-1\\n"].includes(head.toString("latin1"));
};
// cgcow registers itself as this process's default SQLite VFS, for every later connection.
const load_cgcow = () => {
	const loader = new (require("node:sqlite").DatabaseSync)(":memory:", { allowExtension: true });
	try {
		loader.loadExtension(cgcow);
	} finally {
		loader.close();
	}
};
const main = async () => {
	let st;
	try {
		st = fs.statSync(db, { bigint: true });
	} catch {
		return record({ flush: "skipped", why: "the database is gone" });
	}
	if (String(st.dev) !== dev || String(st.ino) !== ino) {
		return record({ flush: "skipped", why: "another file is at the database path now" });
	}
	if (cow_file()) {
		if (!cgcow) return record({ flush: "skipped", why: "cgcow not loaded" });
		try {
			load_cgcow();
		} catch (err) {
			return record({ flush: "skipped", why: "cgcow did not load", error: String((err && err.message) || err) });
		}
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
	// A rebuild can replace the file while we wait. Do not open a changed target.
	try {
		st = fs.statSync(db, { bigint: true });
	} catch {
		return record({ flush: "skipped", why: "the database is gone" });
	}
	if (String(st.dev) !== dev || String(st.ino) !== ino) {
		return record({ flush: "skipped", why: "another file is at the database path now" });
	}
	const { DatabaseSync } = require("node:sqlite");
	const started = Date.now();
	const con = new DatabaseSync(db);
	try {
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
	} finally {
		con.close();
	}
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
			const name = basename(path);
			if (name !== DATABASE_FILENAME && !CONTAINER_NAME.test(name)) {
				continue;
			}
			// cgcow opens the base read-only. When the index cannot link to it,
			// the base is the store's own file, which can also be named
			// codegraph.db. A read-only descriptor leaves no log to flush.
			const flags = /^flags:\s+([0-7]+)$/m.exec(
				await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8"),
			)?.[1];
			if (flags !== undefined && (Number.parseInt(flags, 8) & 3) === 0) {
				continue;
			}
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

const child_pids = async (pid: number): Promise<number[]> => {
	try {
		return (await readFile(`/proc/${pid}/task/${pid}/children`, "utf8"))
			.split(" ")
			.filter((field) => field !== "")
			.map(Number);
	} catch {
		return [];
	}
};

/**
 * The `cgcow.so` that `pid` has mapped, which means its SQLite has cgcow
 * loaded, however it was loaded. A library deleted since reads
 * "<path> (deleted)" and does not count.
 */
const mapped_cgcow = async (pid: number): Promise<string | undefined> => {
	let maps: string;
	try {
		maps = await readFile(`/proc/${pid}/maps`, "utf8");
	} catch {
		return undefined;
	}
	for (const line of maps.split("\n")) {
		const path = /^(?:\S+\s+){5}(\/.*)$/.exec(line)?.[1];
		if (path?.endsWith("/cgcow.so")) return path;
	}
	return undefined;
};

/**
 * The CodeGraph database `pid` or one of its children has open, the runtime
 * of the process holding it (the CLI may run under a launcher that does not
 * exec), and the `cgcow.so` that process has mapped. Undefined when neither
 * has a database open, or off Linux. Read it while the process runs.
 */
export const find_flush_target = async (
	pid: number,
): Promise<FlushTarget | undefined> => {
	if (process.platform !== "linux") return undefined;
	for (const candidate of [pid, ...(await child_pids(pid))]) {
		const databases = await open_databases(candidate);
		if (databases.length === 0) {
			continue;
		}
		try {
			const runtime = await readlink(`/proc/${candidate}/exe`);
			const cgcow = await mapped_cgcow(candidate);
			return cgcow ? { runtime, cgcow, databases } : { runtime, databases };
		} catch {
			return undefined;
		}
	}
	return undefined;
};

/**
 * Starts the flush of each database in `target`, detached and at idle IO
 * priority, so it outlives the tool call and the session that made it.
 */
export const start_wal_flush = async (target: FlushTarget): Promise<void> => {
	const log = wal_flush_log_path();
	try {
		await mkdir(dirname(log), { recursive: true });
	} catch {
		// The flush records nothing then; it still runs.
	}
	for (const db of target.databases) {
		const child = spawn(
			"ionice",
			[
				"-t",
				"-c3",
				"nice",
				"-n19",
				target.runtime,
				"-e",
				WAL_FLUSH_SCRIPT,
				db.path,
				db.dev,
				db.ino,
				String(WAL_FLOOR_BYTES),
				log,
				String(HOLD_WAIT_MS),
				...(target.cgcow ? [target.cgcow] : []),
			],
			{ detached: true, stdio: "ignore" },
		);
		// No ionice on this machine: the log stays until the next write closes it.
		child.on("error", () => {});
		child.unref();
	}
};
