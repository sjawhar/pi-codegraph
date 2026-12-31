import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { proc_stat } from "./process_tree";

export const LOCK_WAIT_MS = 2000;
export const POLL_MS = 150;
const EMPTY_LOCK_GRACE_MS = 10_000;
const PID_REUSE_TOLERANCE_MS = 5000;

/**
 * Linux retirement lock used by the WAL and schema-probe workers.
 * `with_legacy_index_lock(db, use, on_unavailable)` takes shared `flock`s on
 * the canonical index directory, the sidecar and the database inode, in that
 * order, and checks after each lock that every path still names the held
 * entry. `use(filename, changed)` opens SQLite on the canonical filename and
 * calls `changed()` once SQLite has opened it, before the first read. A busy
 * lock, a retirement marker or a changed entry calls `on_unavailable(why)`.
 */
export const LEGACY_INDEX_LOCK_SCRIPT = `
const with_legacy_index_lock = (db, use, on_unavailable) => {
	if (process.platform !== "linux") return use(db, () => undefined);
	const fs = require("node:fs");
	const { dirname } = require("node:path");
	const { spawnSync } = require("node:child_process");
	const { O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
	const CHANGED = ["ENOENT", "ENOTDIR", "ELOOP"];
	const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
	const entry = (name) => {
		try {
			return fs.lstatSync(name, { bigint: true });
		} catch (error) {
			if (error.code === "ENOENT") return undefined;
			throw error;
		}
	};
	const held = [];
	let filename;
	// Fresh lookups against the live descriptors: why the open is refused, or undefined.
	const check = () => {
		for (const { name, st, selected } of held) {
			const now = entry(name);
			if (!now || !same(now, st) || (selected && !same(st, selected))) return name + " changed while it was locked";
			if (name === filename && now.nlink !== 1n) return filename + " has another link";
		}
		if (entry("/proc/self/fd/" + held[0].fd + "/codegraph.db.retirement")) return "a retirement of the database is pending";
		if (fs.realpathSync(db) !== filename) return db + " names another file now";
		return undefined;
	};
	const refused = (error) => {
		if (!CHANGED.includes(error && error.code)) throw error;
		return (error.path || db) + " is missing or replaced";
	};
	const lock = (name, flags, kind, selected) => {
		// A substituted FIFO must not block before the file type check.
		const fd = fs.openSync(name, flags, 0o600);
		const st = fs.fstatSync(fd, { bigint: true });
		held.push({ name, fd, st, selected });
		if (!st[kind]()) return "Unsafe index lock: " + name;
		// flock locks the inherited open file description. Our descriptor
		// keeps the lock held until the SQLite connection closes.
		const busy = 75;
		const result = spawnSync("flock", ["-sn", "-E", String(busy), "3"], {
			stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8",
		});
		if (result.error) throw result.error;
		if (result.status === busy) return "the retirement lock is held";
		if (result.status !== 0) {
			throw new Error("Could not lock " + name + ": " + (result.stderr?.trim() || "flock failed"));
		}
		return check();
	};
	try {
		let why;
		try {
			filename = fs.realpathSync(db);
			const directory = dirname(filename);
			const selected_directory = fs.statSync(directory, { bigint: true });
			const selected_database = fs.lstatSync(filename, { bigint: true });
			why = lock(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW, "isDirectory", selected_directory) ??
				lock(filename + ".flock", O_CREAT | O_RDONLY | O_NOFOLLOW | O_NONBLOCK, "isFile") ??
				lock(filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK, "isFile", selected_database);
		} catch (error) {
			why = refused(error);
		}
		if (why) return on_unavailable(why);
		return use(filename, () => {
			try {
				return check();
			} catch (error) {
				return refused(error);
			}
		});
	} finally {
		// SQLite has closed: release the database, then the sidecar, then the directory.
		for (const { fd } of held.reverse()) fs.closeSync(fd);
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
