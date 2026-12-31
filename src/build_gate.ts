/**
 * One full CodeGraph build per pod at a time.
 *
 * A full build (`index`, or `init` of a project with no index) of a large
 * repository peaked at 7.6 to 8.8 GiB of anonymous memory in cluster Jobs, and
 * every session of a pod shares one memory limit. Every `index` and `init`
 * takes an exclusive flock(2) on one file; one that will build waits after
 * that until the memory cgroup has room for one build. An `init` that finds an
 * index builds nothing, but holds the lock all the same: another session's
 * `uninit` or `index` can remove that index before the CLI looks. The CLI
 * inherits the locked descriptor, and the session then closes its own and
 * names the CLI in the file, so the lock lasts as long as the build does, even
 * when the session that started it dies. That record stays in the file after
 * the build; a waiter names a holder only while its PID is alive. A lock that
 * cannot be taken refuses the build: a build never runs beside another one
 * unannounced.
 */

import { closeSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import {
	busy_holder,
	clear_record,
	describe_holder,
	flock,
	type Lock,
	minutes,
	open_lock,
	still_at,
	write_record,
} from "./build_lock";
import {
	type Headroom,
	memory_headroom,
	own_use,
	type Unmeasured,
} from "./memory_headroom";

const GIB = 1024 ** 3;

/**
 * The pod's lock file: CODEGRAPH_BUILD_LOCK, else codegraph/build.lock under
 * XDG_STATE_HOME, else under ~/.local/state. Not under /tmp: a sandbox can give
 * a builder a /tmp of its own, and tmp cleanup can remove the file while a
 * build holds it. Not under ~/.cache either, which cache trims empty: the next
 * builder then locks a new file beside the running build. Every builder that
 * sees this path queues on one file; a builder in a mount namespace that does
 * not see it is not serialized with the others. The parts are joined as text,
 * as the session's warm-up and the image's codegraph join them: path.join
 * would fold a "link/.." that the kernel follows through the link.
 */
export function build_lock_path(env: NodeJS.ProcessEnv = process.env) {
	const state = env.XDG_STATE_HOME || `${env.HOME || homedir()}/.local/state`;
	return env.CODEGRAPH_BUILD_LOCK || `${state}/codegraph/build.lock`;
}

export const BUILD_GATE = {
	lock_path: build_lock_path(),
	// A full build of oh-my-pi or agent-infra took 122 to 156 s in cluster
	// Jobs, and longer on a loaded session pod. Fifteen minutes covers the build
	// that holds the lock and more queued before this one, and leaves half of
	// the runner's 30-minute write deadline for this build itself.
	wait_ms: 15 * 60_000,
	// The most a full build used in those Jobs, 8.8 GiB, and some room.
	headroom_bytes: 9 * GIB,
	// Under a memory limit that leaves less than headroom_bytes beside what this
	// process holds, the share of what it leaves that must be free before a
	// build starts.
	small_limit_share: 0.75,
	poll_ms: 5000,
	// The gate locks and measures only on Linux; tests set another platform.
	platform: process.platform as string,
	// How many times another process may replace the lock file while this one
	// waits, for the lock or for memory, before it refuses.
	replaced_tries: 3,
	// How long past the wait flock(1) may take to answer: a loaded pod can take
	// seconds to start it, and only a stuck one runs past this.
	flock_grace_ms: 5000,
	// How long a waiter reads a busy lock's record again while it names no live
	// holder: a holder writes its record only once its own flock(1) has exited,
	// which a loaded pod can be slow to report.
	record_grace_ms: 2000,
};

export type BuildGate = {
	/** Descriptor that holds the lock, for the CLI to inherit; absent when unlocked. */
	readonly fd?: number;
	/** Lines for the tool's result: how long the build waited, and on what. */
	readonly notes: readonly string[];
	/**
	 * Names the CLI with PID `pid`, which inherited `fd`, as the holder and
	 * closes this process's descriptor. Without a PID, the same as release.
	 */
	hand_over(pid: number | undefined): void;
	/** Clears this process's holder record and closes its descriptor. */
	release(): void;
	/**
	 * Called once the call has ended: a line for the tool's result when the
	 * lock's path no longer names the file this gate locked. Another builder
	 * then locked a new file at that path, maybe while this call built.
	 */
	replaced(): string | undefined;
};

export type GateRefusal = { readonly refused: string };

const gib = (bytes: number) => (bytes / GIB).toFixed(1);

/**
 * One memory sample, with what this process itself holds, raced against the
 * deadline and the caller's signal, so a read that is slow to return neither
 * starts a build after the deadline nor keeps the lock past a cancel. "late"
 * when the deadline comes first. A signal that is already aborted, as by a
 * cancel during the caller's index probe, stops it before it reads.
 */
async function sample(deadline: number, signal: AbortSignal) {
	signal.throwIfAborted();
	const timer = new AbortController();
	const stop = () => timer.abort();
	signal.addEventListener("abort", stop, { once: true });
	const measure = async () => {
		const [room, held] = await Promise.all([memory_headroom(), own_use()]);
		return "unmeasured" in room ? room : { ...room, held };
	};
	try {
		const room = await Promise.race([
			measure(),
			wait(Math.max(0, deadline - performance.now()), "late" as const, {
				signal: timer.signal,
			}).catch(() => "late" as const),
		]);
		signal.throwIfAborted();
		return room;
	} finally {
		signal.removeEventListener("abort", stop);
		timer.abort();
	}
}

export type GateJob = {
	readonly action: string;
	readonly root: string;
	/**
	 * False when this call builds nothing, as an init of a project that has an
	 * index: it then holds the lock but waits for no memory. Asked before the
	 * lock and again under it. Without it, the call builds.
	 */
	readonly needs_memory?: () => Promise<boolean>;
};

/**
 * Waits for the pod's full-build lock and, for a call that builds, for memory
 * for one build, then returns the descriptor that holds the lock. Refuses
 * after BUILD_GATE.wait_ms, at once when the lock cannot be taken, and at once
 * when its cgroup's memory cannot be measured. Off Linux it returns no lock,
 * with a note that says so.
 */
export async function enter_build_gate(
	job: GateJob,
	signal: AbortSignal,
	report: (text: string) => void,
): Promise<BuildGate | GateRefusal> {
	if (BUILD_GATE.platform !== "linux")
		return {
			notes: [
				`CodeGraph's one-build-per-pod gate runs only on Linux, so this ${job.action} on ${BUILD_GATE.platform} ran without its build lock and without a memory check.`,
			],
			hand_over: () => undefined,
			release: () => undefined,
			replaced: () => undefined,
		};
	const article = /^[aeiou]/.test(job.action) ? "An" : "A";
	const path = BUILD_GATE.lock_path;
	const need = BUILD_GATE.headroom_bytes;
	const share = BUILD_GATE.small_limit_share;
	const percent = `${Math.round(share * 100)}%`;
	const waits = minutes(BUILD_GATE.wait_ms);
	const started = performance.now();
	const deadline = started + BUILD_GATE.wait_ms;
	const by = deadline + BUILD_GATE.flock_grace_ms;
	const refuse = (reason: string, retry: string) => ({
		refused: `CodeGraph did not start the ${job.action}: ${reason}. ${retry}`,
	});
	const unmeasured = (room: Unmeasured) =>
		refuse(
			`${room.unmeasured}, so it cannot tell whether one full build (${gib(need)} GiB) fits in the memory this process may use`,
			"Retry once that can be read.",
		);
	const late = (shortfall: string | undefined) =>
		refuse(
			shortfall
				? `${shortfall}, and that stayed so to the end of its ${waits} wait`
				: `its ${waits} wait ended before it could read the memory free for one full build`,
			"Retry once other work has ended.",
		);
	const unlocked = (reason: string) =>
		refuse(
			`it could not take the pod's build lock ${path}: ${reason}`,
			"Retry once that path is one regular file, with one name, that flock(1) can lock.",
		);
	const wants_memory = async () =>
		need > 0 && (job.needs_memory === undefined || (await job.needs_memory()));
	// This process holds its own memory for the whole wait, so a limit that
	// leaves nothing beside it never makes room for a build.
	const no_room = (room: { ceiling: Headroom["ceiling"]; held: number }) =>
		room.ceiling.limit - room.held > 0
			? undefined
			: refuse(
					`the ${gib(room.ceiling.limit)} GiB memory limit at ${room.ceiling.source} leaves no memory beside the ${gib(room.held)} GiB this process holds`,
					"Retry from a process that holds less memory, or under a larger limit.",
				);
	// A cgroup it cannot measure is no reason to queue for the lock.
	if (await wants_memory()) {
		const first = await sample(deadline, signal);
		if (first === "late") return late(undefined);
		if ("unmeasured" in first) return unmeasured(first);
		const none = no_room(first);
		if (none) return none;
	}
	const notes: string[] = [];
	let lock: Lock | undefined;
	let released = false;
	let recorded = false;
	const release = () => {
		if (released || !lock) return;
		released = true;
		// A record left behind would name this process after it let go.
		if (recorded) clear_record(lock.fd);
		closeSync(lock.fd);
	};
	const hand_over = (pid: number | undefined) => {
		if (pid === undefined) return release();
		if (released || !lock) return;
		if (recorded) write_record(lock.fd, pid, job.action, job.root);
		released = true;
		closeSync(lock.fd);
	};
	const take = async (fd: number, args: string[]) => {
		const state = await flock(fd, args, signal, by);
		// A cancel that lands after flock(1) answered stops the call as well.
		if (state === "cancelled" || signal.aborted) throw signal.reason;
		return state;
	};
	try {
		let first_holder: string | undefined;
		let lock_waited = 0;
		let replaced = 0;
		let shortfall: string | undefined;
		let small_note: string | undefined;
		let memory_waited = 0;
		for (;;) {
			try {
				lock = open_lock(path);
			} catch (error) {
				lock = undefined;
				return unlocked((error as Error).message);
			}
			released = false;
			recorded = false;
			let state = await take(lock.fd, ["-n"]);
			if (state === "busy") {
				const holder = await busy_holder(
					lock.fd,
					Math.min(performance.now() + BUILD_GATE.record_grace_ms, deadline),
					signal,
				);
				first_holder ??= holder;
				report(
					`Waiting for the pod's CodeGraph build lock ${path}: ${holder}. ${article} ${job.action} waits up to ${waits}.`,
				);
				const seconds = Math.max(0.001, (deadline - performance.now()) / 1000);
				// flock(1) gives up at the deadline itself; the bound only catches a stuck one.
				state = await take(lock.fd, ["-w", seconds.toFixed(3)]);
				if (state === "busy") {
					const still = describe_holder(lock.fd);
					release();
					return refuse(
						`another full build held the pod's build lock ${path} for the whole ${waits} wait (${still})`,
						"Retry once that build ends.",
					);
				}
			}
			if (state === "late") {
				release();
				return refuse(
					`flock(1) did not answer on the pod's build lock ${path} within ${minutes(BUILD_GATE.flock_grace_ms)} of the end of its ${waits} wait`,
					"Retry once flock(1) answers.",
				);
			}
			if (state !== "acquired") {
				release();
				return unlocked(state.failed);
			}
			lock_waited = performance.now() - started;
			if (still_at(path, lock)) {
				if (lock.writable) {
					write_record(lock.fd, process.pid, job.action, job.root);
					recorded = true;
				}
				const memory_start = performance.now();
				const memory = await wants_memory();
				while (memory) {
					const room = await sample(deadline, signal);
					if (room === "late") {
						release();
						return late(shortfall);
					}
					if ("unmeasured" in room) {
						release();
						return unmeasured(room);
					}
					const none = no_room(room);
					if (none) {
						release();
						return none;
					}
					// This process holds its own memory for the whole wait, so a limit
					// that leaves less than one build's need beside it never makes room
					// for that build; a build then starts once most of the rest is free.
					const left = room.ceiling.limit - room.held;
					const small = left < need;
					const want = small ? left * share : need;
					const limit_left = `${gib(room.ceiling.limit)} GiB memory limit at ${room.ceiling.source} leaves ${gib(left)} GiB beside the ${gib(room.held)} GiB this process holds, less than one full build's ${gib(need)} GiB`;
					if (room.available >= want) {
						small_note = small
							? `The ${limit_left}, so CodeGraph started this build once ${percent} of that (${gib(want)} GiB) was free; a large build here can run out of memory.`
							: undefined;
						break;
					}
					const first_shortfall = shortfall === undefined;
					shortfall = `${gib(room.available)} GiB of memory is free under ${room.source} (limit ${gib(room.limit)} GiB, ${gib(room.used)} GiB in use apart from page cache), and ${
						small
							? `the ${limit_left}, so a build starts once ${percent} of that (${gib(want)} GiB) is free`
							: `one full build needs ${gib(need)} GiB`
					}`;
					if (first_shortfall)
						report(
							`CodeGraph holds the pod's build lock and waits for memory: ${shortfall}.`,
						);
					await wait(
						Math.min(
							BUILD_GATE.poll_ms,
							Math.max(0, deadline - performance.now()),
						),
						undefined,
						{ signal },
					);
				}
				memory_waited += performance.now() - memory_start;
				// Checked again after the memory wait, which can be long.
				if (still_at(path, lock)) break;
			}
			// The path names another file now: a lock on this one serializes nothing.
			release();
			replaced++;
			if (replaced >= BUILD_GATE.replaced_tries)
				return unlocked(
					`another process replaced that file ${replaced} times while this build waited for it`,
				);
		}
		if (first_holder)
			notes.push(
				`CodeGraph waited ${minutes(lock_waited)} for the pod's build lock ${path}; when it began to wait, ${first_holder}.`,
			);
		if (replaced)
			notes.push(
				`Another process replaced the pod's build lock file ${path} ${replaced === 1 ? "once" : `${replaced} times`} while this ${job.action} waited; it holds the lock on the file at that path now.`,
			);
		if (small_note) notes.push(small_note);
		if (shortfall)
			notes.push(
				`CodeGraph waited ${minutes(memory_waited)} for memory for one build.`,
			);
		const held = lock;
		return {
			fd: released ? undefined : lock.fd,
			notes,
			hand_over,
			release,
			// No wait can see a file replaced after this gate's last check; the
			// call can only say so at its end.
			replaced: () =>
				still_at(path, held)
					? undefined
					: `CodeGraph's build lock ${path} was replaced during this ${job.action}: another build may have run at the same time. Re-run index if the results look wrong.`,
		};
	} catch (error) {
		// A cancel can land just as flock(1) took the lock on this process's
		// open file, while the file still holds an older holder's record. A
		// flock -n on that open file then answers at once, and the record is
		// this process's to clear before it lets go.
		if (lock && !released && !recorded && lock.writable) {
			const mine = await flock(
				lock.fd,
				["-n"],
				new AbortController().signal,
				performance.now() + BUILD_GATE.flock_grace_ms,
			);
			if (mine === "acquired") clear_record(lock.fd);
		}
		release();
		throw error;
	}
}
