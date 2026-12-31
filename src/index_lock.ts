import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { proc_stat } from "./process_tree";

export const LOCK_WAIT_MS = 2000;
export const POLL_MS = 150;
const EMPTY_LOCK_GRACE_MS = 10_000;
const PID_REUSE_TOLERANCE_MS = 5000;

// Run only in the SQLite subprocesses. Registering the guarded VFS changes
// the default VFS and Unix VFS system calls for the whole process.
export const LEGACY_INDEX_LOCK_SCRIPT = String.raw`
const legacy_test_path = (name) =>
	process.env.VITEST === "true" ? process.env["PI_CODEGRAPH_TEST_" + name] : undefined;
const legacy_test_barrier = (phase) => {
	const ready = legacy_test_path(phase);
	if (!ready) return;
	const fs = require("node:fs");
	fs.writeFileSync(ready + ".tmp", String(process.pid));
	fs.renameSync(ready + ".tmp", ready);
	const delay = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + 30000;
	while (!fs.existsSync(ready + ".release")) {
		if (Date.now() >= deadline) throw new Error("SQLite worker test barrier timed out: " + phase);
		Atomics.wait(delay, 0, 0, 5);
	}
};

let legacy_sqlite;
const provenance_entry = "sqlite3_codegraph_provenance_init";
const load_legacy_sqlite = (extension) => {
	if (legacy_sqlite) return legacy_sqlite;
	if (!extension) throw new Error("the CodeGraph SQLite extension could not be located");
	const { DatabaseSync } = require("node:sqlite");
	const bootstrap = new DatabaseSync(":memory:", { allowExtension: true });
	try {
		bootstrap.loadExtension(extension, provenance_entry);
		bootstrap.loadExtension(extension, "sqlite3_codegraph_guarded_vfs_init");
	} finally {
		bootstrap.close();
	}
	legacy_sqlite = DatabaseSync;
	return legacy_sqlite;
};

const with_legacy_database = ({ db, extension, mode, expected }, use, on_unavailable) => {
	if (process.platform !== "linux") return on_unavailable("Cannot verify the SQLite retirement lock outside Linux");
	const fs = require("node:fs");
	const { basename, dirname } = require("node:path");
	const { spawnSync } = require("node:child_process");
	const { pathToFileURL } = require("node:url");
	const { O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
	const same = (a, b) => b && a.dev === b.dev && a.ino === b.ino;
	const entry = (name) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
	const held = [];
	const shared_lock = (fd, name) => {
		const busy = 75;
		const result = spawnSync("flock", ["-sn", "-E", String(busy), "3"], {
			stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8",
		});
		if (result.error) throw result.error;
		if (result.status === busy) throw new Error("the retirement lock is held: " + name);
		if (result.status !== 0) {
			throw new Error("could not lock " + name + ": " + (result.stderr?.trim() || "flock failed"));
		}
	};
	const lock = (name, flags, kind) => {
		// O_NONBLOCK prevents a replaced sidecar FIFO from blocking the open.
		const fd = fs.openSync(name, flags, 0o666);
		const file = { name, fd };
		held.push(file);
		file.st = fs.fstatSync(fd, { bigint: true });
		if (!file.st[kind]()) throw new Error("unsafe index lock: " + name);
		shared_lock(fd, name);
		return file;
	};
	const mounted_file = (filename) => {
		const escaped = filename.replace(/[ \t\n\\]/g, (char) =>
			"\\" + char.charCodeAt(0).toString(8).padStart(3, "0"));
		return fs.readFileSync(legacy_test_path("MOUNTINFO") ?? "/proc/self/mountinfo", "utf8")
			.split("\n").some((line) => line.split(" ", 5)[4] === escaped);
	};
	let connection;
	try {
		try {
			let DatabaseSync;
			let guarded = true;
			try {
				DatabaseSync = load_legacy_sqlite(extension);
			} catch (error) {
				if (mode !== "ro") throw error;
				DatabaseSync = require("node:sqlite").DatabaseSync;
				guarded = false;
			}
			const filename = fs.realpathSync(db);
			const directory = dirname(filename);
			const selected_directory = entry(directory);
			const selected_database = entry(filename);
			if (!selected_database?.isFile()) throw new Error("database is missing or is not a regular file");
			const identity = selected_database.dev + ":" + selected_database.ino;
			if (expected !== undefined && identity !== expected) throw new Error("another file is at the database path now");

			const dir_lock = lock(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW, "isDirectory");
			const anchor = "/proc/self/fd/" + dir_lock.fd;
			if (!same(dir_lock.st, selected_directory) || !same(dir_lock.st, fs.statSync(anchor, { bigint: true }))) {
				throw new Error("the held directory does not match " + directory);
			}
			const anchored_db = anchor + "/" + basename(filename);
			const revalidate = () => {
				for (const { name, st } of held) {
					if (!same(st, entry(name))) throw new Error(name + " changed while it was locked");
				}
				if (entry(anchor + "/codegraph.db.retirement")) throw new Error("a retirement of the database is pending");
				if (fs.realpathSync(db) !== filename) throw new Error(db + " names another file now");
				const current = entry(anchored_db);
				if (!same(selected_database, current) || !current.isFile() || current.nlink !== 1n) {
					throw new Error("database entry changed or has another link: " + filename);
				}
			};
			revalidate();
			if (mounted_file(filename)) throw new Error("the database file is a mount point");
			const sidecar_flags = O_CREAT | O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
			// Stock SQLite resolves the directory by name. Serialize with uninit
			// until it has finished accessing the database and its journals.
			if (mode === "rw" || !guarded) {
				lock(anchor + "/codegraph.db.mutation", sidecar_flags, "isFile");
				revalidate();
			}
			lock(filename + ".flock", sidecar_flags, "isFile");
			revalidate();

			const uri = pathToFileURL(anchored_db);
			uri.searchParams.set("mode", mode);
			let prior;
			if (guarded) {
				uri.searchParams.set("vfs", "codegraph-guarded");
				uri.searchParams.set("codegraph_retirement", "1");
				uri.searchParams.set("codegraph_inode", identity);
			} else {
				// Stock SQLite resolves procfs paths by name. Hold the captured inode
				// before the open and verify SQLite's own descriptor before any query.
				lock(anchored_db, O_RDONLY | O_NOFOLLOW | O_NONBLOCK, "isFile");
				revalidate();
				prior = new Set(fs.readdirSync("/proc/self/fd").filter((fd) =>
					fs.statSync("/proc/self/fd/" + fd, { throwIfNoEntry: false })));
			}
			legacy_test_barrier("BEFORE_OPEN");
			try {
				connection = new DatabaseSync(uri.href, { readOnly: mode === "ro", allowExtension: guarded });
			} finally {
				legacy_test_barrier("CONSTRUCTED");
			}
			revalidate();
			legacy_test_barrier("AFTER_OPEN");
			revalidate();
			if (guarded) {
				connection.loadExtension(extension, provenance_entry);
				connection.enableLoadExtension(false);
				legacy_test_barrier("BEFORE_PROVENANCE");
				const result = connection.prepare("SELECT codegraph_legacy_file_has_moved() AS moved").get();
				if (result?.moved !== 0) throw new Error("the opened database has moved");
			} else {
				const descriptor = fs.readdirSync("/proc/self/fd").find((fd) =>
					!prior.has(fd) && same(selected_database,
						fs.statSync("/proc/self/fd/" + fd, { bigint: true, throwIfNoEntry: false })));
				if (descriptor === undefined) throw new Error("SQLite did not open the locked database");
				shared_lock(Number(descriptor), filename);
				revalidate();
			}
			if (legacy_test_path("AFTER_WAL_OPEN")) {
				// SQLite opens WAL and SHM on its first database read, not during construction.
				connection.prepare("PRAGMA schema_version").get();
				legacy_test_barrier("AFTER_WAL_OPEN");
			}
		} catch (error) {
			return on_unavailable("Cannot verify the SQLite retirement lock: " + error.message, error);
		}
		return use(connection);
	} finally {
		try {
			connection?.close();
		} finally {
			// The database lock is released by SQLite, then the sidecars and directory.
			for (const { fd } of held.reverse()) fs.closeSync(fd);
		}
	}
};
`;

export type LockHolder = {
	readonly pid?: number;
	readonly action?: string;
	readonly since: number;
};

function alive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

// procfs may wait on the holder's memory map. Never queue one read per tool call.
let command_probe:
	| { pid: number; value: Promise<string | undefined> }
	| undefined;
function holder_command(pid: number | undefined) {
	if (process.platform !== "linux" || pid === undefined) return undefined;
	if (!command_probe) {
		command_probe = {
			pid,
			value: readFile(`/proc/${pid}/cmdline`, "utf8")
				.catch(() => undefined)
				.finally(() => {
					command_probe = undefined;
				}),
		};
	}
	return command_probe.pid === pid ? command_probe.value : undefined;
}

type LockRecord = {
	readonly since: number;
	readonly content?: string;
	readonly identity?: string;
};

async function lock_record(path: string): Promise<LockRecord | undefined> {
	let info: Stats;
	try {
		info = await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return { since: 0 };
	}
	if (!info.isFile() || info.size > 4096) return { since: info.mtimeMs };
	try {
		return {
			since: info.mtimeMs,
			identity: `${info.dev}:${info.ino}`,
			content: (await readFile(path, "utf8")).trim(),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return { since: info.mtimeMs };
	}
}

function pid_holder(record: LockRecord): LockHolder | undefined {
	if (
		record.content === undefined ||
		(record.content === "" && Date.now() - record.since < EMPTY_LOCK_GRACE_MS)
	)
		return { since: record.since };
	const pid = Number.parseInt(record.content, 10);
	return alive(pid) ? { pid, since: record.since } : undefined;
}

async function marker_holder(path: string) {
	const lock = await lock_record(path);
	if (!lock?.content) return undefined;
	try {
		const marker = JSON.parse(lock.content) as {
			pid?: unknown;
			startedAt?: unknown;
			mode?: unknown;
		};
		if (typeof marker.pid !== "number" || !alive(marker.pid)) return undefined;
		return {
			pid: marker.pid,
			since:
				typeof marker.startedAt === "number" && marker.startedAt > 0
					? marker.startedAt
					: lock.since,
			action:
				marker.mode === "rebuild"
					? "index"
					: marker.mode === "daemon"
						? "serve"
						: undefined,
		};
	} catch {
		return undefined;
	}
}

export async function read_holder(
	directory: string,
	writer = false,
): Promise<LockHolder | undefined> {
	const record = await lock_record(join(directory, "codegraph.lock"));
	const file = record && (await live_holder(pid_holder(record)));
	const rebuild = await live_holder(
		await marker_holder(join(directory, "rebuild.pid")),
	);
	if (file && rebuild && file.pid === rebuild.pid)
		return { ...file, action: rebuild.action };
	return (
		file ??
		rebuild ??
		(writer
			? await live_holder(await marker_holder(join(directory, "writer.pid")))
			: undefined)
	);
}

async function live_holder(holder: LockHolder | undefined) {
	if (holder?.pid !== undefined && (await pid_reused(holder.pid, holder.since)))
		return undefined;
	return holder;
}

export async function reused_lock_pid(directory: string) {
	const record = await lock_record(join(directory, "codegraph.lock"));
	const holder = record && pid_holder(record);
	if (holder?.pid !== undefined && (await pid_reused(holder.pid, holder.since)))
		return holder.pid;
	return undefined;
}

export type HolderObservation = {
	readonly holder: LockHolder;
	action?: string;
};

export function observe_holder(holder: LockHolder): HolderObservation {
	const observation: HolderObservation = { holder, action: holder.action };
	if (!holder.action) {
		void holder_command(holder.pid)?.then((command) => {
			const args = command?.split("\0");
			const cli =
				args?.findIndex((arg) =>
					/^codegraph(?:\.js|\.exe)?$/.test(basename(arg)),
				) ?? -1;
			const action = cli >= 0 ? args?.[cli + 1] : undefined;
			if (action && /^[a-z][a-z-]*$/.test(action)) observation.action = action;
		});
	}
	return observation;
}

export async function describe_holder(holder: LockHolder): Promise<string> {
	const observation = observe_holder(holder);
	if (!observation.action) await holder_command(holder.pid);
	return busy_message(holder, observation.action);
}

export function busy_message(
	holder?: LockHolder,
	action = holder?.action,
	fallback_pid?: string,
) {
	const age = holder?.since
		? `${(Math.max(0, Date.now() - holder.since) / 1000).toFixed(1)}s`
		: "unknown";
	return `CodeGraph index busy: PID ${holder?.pid ?? fallback_pid ?? "unknown"}, action ${action ?? "unknown"}, age ${age}.`;
}

export const NATIVE_LOCK_REFUSAL =
	/CodeGraph database is locked by another process|Could not acquire file lock|Sync could not acquire the file lock|(?:Another|An) index rebuild is (?:already )?in progress|CodeGraph writer lock held by/i;

async function pid_reused(pid: number, mtime: number) {
	if (Date.now() - mtime <= PID_REUSE_TOLERANCE_MS) return false;
	// Linux exports starttime in 100 user ticks per second on these architectures.
	if (
		process.platform !== "linux" ||
		!["x64", "arm64", "ia32", "arm"].includes(process.arch)
	)
		return false;
	try {
		const fields = await proc_stat(pid);
		const boot = /^btime (\d+)$/m.exec(
			await readFile("/proc/stat", "utf8"),
		)?.[1];
		return (
			Number(boot) * 1000 + Number(fields[19]) * 10 >
			mtime + PID_REUSE_TOLERANCE_MS
		);
	} catch {
		return false;
	}
}

type UnlockResult =
	| { readonly message: string }
	| { readonly holder: LockHolder };

export async function try_unlock(
	directory: string,
	signal: AbortSignal,
): Promise<UnlockResult> {
	return unlock_path(join(directory, "codegraph.lock"), signal, 0);
}

async function unlock_path(
	path: string,
	signal: AbortSignal,
	depth: number,
): Promise<UnlockResult> {
	if (!(await lock_record(path)))
		return { message: "No stale CodeGraph lock file found." };
	// Use the CLI's breaker protocol, including its bounded recovery of stale breakers.
	const breaker = `${path}.break`;
	const token = `${process.pid} ${randomUUID()}`;
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		try {
			await writeFile(breaker, token, { flag: "wx" });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const record = await lock_record(breaker);
			const holder = record && (await live_holder(pid_holder(record)));
			if (holder || depth >= 3 || attempt > 0) {
				return { holder: holder ?? { since: record?.since ?? 0 } };
			}
			const reclaimed = await unlock_path(breaker, signal, depth + 1);
			if ("holder" in reclaimed) return reclaimed;
		}
	}
	try {
		const record = await lock_record(path);
		if (!record) return { message: "No stale CodeGraph lock file found." };
		const holder = await live_holder(pid_holder(record));
		if (holder) return { holder };
		// A live predecessor may have released its lock before dying. A new
		// writer can create a lock in that gap without consulting the breaker.
		const current = await lock_record(path);
		if (!current) return { message: "No stale CodeGraph lock file found." };
		if (
			current.identity !== record.identity ||
			current.since !== record.since ||
			current.content !== record.content
		) {
			return { holder: pid_holder(current) ?? { since: current.since } };
		}
		signal.throwIfAborted();
		await unlink(path);
		return { message: "Removed stale lock file from the CodeGraph index." };
	} finally {
		if ((await lock_record(breaker))?.content === token) await unlink(breaker);
	}
}
