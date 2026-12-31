/**
 * The pod's lock file and its holder record: opening it safely, flock(1) on
 * its descriptor, and the record a holder writes into it.
 */

import { spawn } from "node:child_process";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	type Stats,
	writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

export type FlockResult =
	| "acquired"
	| "busy"
	| "late"
	| "cancelled"
	| { readonly failed: string };

export type Lock = {
	readonly fd: number;
	readonly writable: boolean;
	readonly dev: number;
	readonly ino: number;
};

export const minutes = (ms: number) =>
	ms >= 60_000
		? `${Math.round(ms / 60_000)} min`
		: `${Math.round(ms / 1000)} s`;

function file_type(info: Stats) {
	if (info.isFIFO()) return "a FIFO";
	if (info.isDirectory()) return "a directory";
	if (info.isSocket()) return "a socket";
	if (info.isCharacterDevice()) return "a character device";
	if (info.isBlockDevice()) return "a block device";
	if (info.isSymbolicLink()) return "a symbolic link";
	return "not a regular file";
}

/**
 * Opens the lock file, and creates it and its directory when they are missing.
 * O_NOFOLLOW refuses a symbolic link, O_NONBLOCK keeps a FIFO at the path from
 * blocking the open, and libuv adds O_CLOEXEC. Throws unless the descriptor is
 * one regular file with one name: the gate never changes another file's mode
 * or text, and never waits on anything but a lock.
 */
export function open_lock(path: string): Lock {
	mkdirSync(dirname(path), { recursive: true });
	const safe = constants.O_NOFOLLOW | constants.O_NONBLOCK;
	let fd: number;
	let writable = true;
	try {
		try {
			fd = openSync(path, constants.O_RDWR | constants.O_CREAT | safe, 0o666);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
			fd = openSync(path, constants.O_RDONLY | safe);
			writable = false;
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ELOOP") throw new Error("it is a symbolic link");
		if (code === "EISDIR") throw new Error("it is a directory");
		throw error;
	}
	const info = fstatSync(fd);
	if (!info.isFile() || info.nlink !== 1) {
		closeSync(fd);
		throw new Error(
			info.isFile() ? "it has more than one name" : `it is ${file_type(info)}`,
		);
	}
	if (writable) {
		try {
			// Another user's session may need to open it too; flock needs no write.
			fchmodSync(fd, 0o666);
		} catch {}
	}
	return { fd, writable, dev: info.dev, ino: info.ino };
}

/** True while `path` still names the file that `lock` opened. */
export function still_at(path: string, lock: Lock) {
	try {
		const now = lstatSync(path);
		return now.isFile() && now.dev === lock.dev && now.ino === lock.ino;
	} catch {
		return false;
	}
}

/**
 * Runs util-linux flock(1) on the inherited descriptor 3. The lock belongs to
 * the open file description, which this process still holds. A flock(1) that
 * has not answered by `by`, or whose caller cancels, gets SIGKILL whatever its
 * state, stopped included, and this function answers only once it has exited:
 * no flock(1) holds a copy of the descriptor after the answer, so a cancelled
 * or stuck helper never keeps the lock. "late" past `by`, "cancelled" on the
 * signal.
 */
export function flock(
	fd: number,
	args: string[],
	signal: AbortSignal,
	by: number,
) {
	// The package's lib is ES2022, which has no Promise.withResolvers.
	return new Promise<FlockResult>((resolve) => {
		let ended: FlockResult | undefined;
		const child = spawn("flock", [...args, "-E", "75", "-x", "3"], {
			stdio: ["ignore", "ignore", "ignore", fd],
		});
		const end = (result: FlockResult) => {
			ended ??= result;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(
			() => end("late"),
			Math.max(0, by - performance.now()),
		);
		const cancel = () => end("cancelled");
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) cancel();
		const done = (result: FlockResult) => {
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
			resolve(result);
		};
		child.once("error", (error: NodeJS.ErrnoException) => {
			// Only a flock(1) that never started has no exit to wait for.
			if (child.pid !== undefined) return;
			done({
				failed:
					error.code === "ENOENT"
						? "flock(1) is not on PATH"
						: `flock(1) could not run (${error.message})`,
			});
		});
		child.once("exit", (code, exit_signal) => {
			done(
				ended ??
					(code === 0
						? "acquired"
						: code === 75
							? "busy"
							: { failed: `flock(1) exited ${code ?? exit_signal}` }),
			);
		});
	});
}

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export const NO_RECORD = "its holder left no live record";

/** The record a holder writes: PID, action, start in ms since the epoch, root. */
export function describe_holder(fd: number) {
	let text = "";
	try {
		const buffer = Buffer.alloc(Math.min(fstatSync(fd).size, 64 * 1024));
		text = buffer
			.subarray(0, readSync(fd, buffer, 0, buffer.length, 0))
			.toString();
	} catch {}
	const [pid, action, since, ...root] = text.split("\n");
	const id = Number(pid);
	if (!Number.isSafeInteger(id) || id <= 0 || !alive(id)) return NO_RECORD;
	const age = Date.now() - Number(since);
	const running = Number.isFinite(age) ? ` for ${minutes(age)}` : "";
	return `PID ${id} has run codegraph ${action} of ${root.join("\n").trim()}${running}`;
}

/** The holder of a busy lock, read again until it names a live one or `by` passes. */
export async function busy_holder(fd: number, by: number, signal: AbortSignal) {
	for (;;) {
		const holder = describe_holder(fd);
		if (holder !== NO_RECORD || performance.now() >= by) return holder;
		await wait(Math.min(50, Math.max(0, by - performance.now())), undefined, {
			signal,
		});
	}
}

export function write_record(
	fd: number,
	pid: number,
	action: string,
	root: string,
) {
	try {
		ftruncateSync(fd, 0);
		writeSync(fd, `${pid}\n${action}\n${Date.now()}\n${root}\n`, 0);
	} catch {
		// A waiter then names no holder; the lock itself still holds.
	}
}

/** Empties the holder record. */
export function clear_record(fd: number) {
	try {
		ftruncateSync(fd, 0);
	} catch {}
}
