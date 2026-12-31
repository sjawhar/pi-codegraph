import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	rmSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BUILD_GATE } from "./build_gate";
import { run_codegraph } from "./run";
import {
	BUILD_CLI,
	cgroup_fixture,
	checkouts,
	fake_cli,
	GIB,
	hold_lock,
	intervals,
	level,
	lock_free,
	log_gate_flock,
	reset_gate,
} from "./test_gate";

const servers: { process: ChildProcess; fifo: string }[] = [];
const write_ends: number[] = [];

afterEach(async () => {
	// A read blocked on a write end the test holds gets end of file and returns.
	for (const fd of write_ends.splice(0)) closeSync(fd);
	for (const { process: server, fifo } of servers.splice(0)) {
		if (server.exitCode === null && server.signalCode === null) {
			server.kill("SIGKILL");
			await once(server, "exit");
		}
		// A read still blocked on the FIFO gets end of file and returns.
		for (let reader = 0; reader < 4; reader++) {
			try {
				closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
			} catch {}
		}
	}
	await reset_gate();
});

/**
 * Makes the cgroup's memory.current a FIFO that answers its first read with
 * `first` bytes in use, and its second read only after `delay_s` seconds, with
 * `second`: a memory read that is slow to return. The file `writing` appears
 * just before the second answer.
 */
function slow_memory_current(
	root: string,
	first: number,
	delay_s: number,
	second: number,
) {
	const fifo = join(root, "memory.current");
	const writing = join(root, "writing-second");
	rmSync(fifo);
	expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
	const server = spawn(
		"sh",
		[
			"-c",
			`printf '%s\\n' "$1" > "$0"; sleep "$2"; : > "$4"; printf '%s\\n' "$3" > "$0"`,
			fifo,
			String(first),
			String(delay_s),
			String(second),
			writing,
		],
		{ stdio: "ignore" },
	);
	servers.push({ process: server, fifo });
	return { server, writing };
}

/**
 * Opens the write end of `fifo` once a reader has it open or waits in its
 * open: a non-blocking open fails with ENXIO until then. Each try is one system
 * call. A forked lock probe here would stall, for seconds under load, the
 * event loop that the gate under test runs on.
 */
function write_end_once_read(fifo: string) {
	return vi.waitFor(
		() => openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK),
		{ timeout: 10_000, interval: 20 },
	);
}

describe.skipIf(process.platform !== "linux")("the gate's memory wait", () => {
	test("given too little headroom: should hold the lock and wait until a build fits", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 5 * GIB;
		BUILD_GATE.poll_ms = 100;
		cgroup_fixture(dir, { "": level(10 * GIB, 8 * GIB) });
		const reports: string[] = [];
		const pending = run_codegraph(["init", a as string], a, undefined, (text) =>
			reports.push(text),
		);
		await vi.waitFor(() => expect(reports).toHaveLength(1), {
			timeout: 10_000,
			interval: 50,
		});
		expect(reports[0]).toMatch(
			/holds the pod's build lock and waits for memory: 4\.0 GiB of memory is free .*one full build needs 5\.0 GiB/,
		);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
		expect(lock_free()).toBe(false);
		cgroup_fixture(dir, { "": level(10 * GIB, 4 * GIB) });
		const result = await pending;
		expect(result.exit_code).toBe(0);
		expect(result.stdout_head).toMatch(
			/waited \d+ s for memory for one build\./,
		);
	}, 20_000);

	test("given headroom that never comes: should refuse at the end of the wait", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 5 * GIB;
		BUILD_GATE.poll_ms = 100;
		// The row tests what the refusal says, not how long the wait is. The wait
		// also covers taking the lock, and a loaded pod can take seconds to start
		// flock(1): a 3 s wait then ended before the first reading under the lock.
		BUILD_GATE.wait_ms = 15_000;
		cgroup_fixture(dir, { "": level(10 * GIB, 8 * GIB) });
		const result = await run_codegraph(["init", a as string], a);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toMatch(
			/did not start the init: 4\.0 GiB of memory is free .* and that stayed so to the end of its 15 s wait/,
		);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
	}, 30_000);

	test("given a memory limit below one build's need and 75% of it free: should start without waiting (control)", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 9 * GIB;
		BUILD_GATE.poll_ms = 100;
		BUILD_GATE.wait_ms = 15_000;
		// 7 GiB of the 8 GiB limit is free: 1 GiB anonymous, 2 GiB clean cache.
		const root = cgroup_fixture(dir, { "": level(8 * GIB, 3 * GIB) });
		const result = await run_codegraph(["init", a as string], a);
		expect(result.exit_code).toBe(0);
		expect(result.stdout_head).toContain(
			`The 8.0 GiB memory limit at ${root} leaves 8.0 GiB beside the 0.0 GiB this process holds, less than one full build's 9.0 GiB, so CodeGraph started this build once 75% of that (6.0 GiB) was free`,
		);
		expect(intervals(dir, [a as string])).toHaveLength(1);
	}, 30_000);

	test("given an 8 GiB limit with 128 MiB free: should wait for 75% of the limit, naming both figures", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 9 * GIB;
		BUILD_GATE.poll_ms = 100;
		// As above: a 15 s wait, as taking the lock can use seconds of a short one.
		BUILD_GATE.wait_ms = 15_000;
		const used = 8 * GIB - 128 * 1024 ** 2;
		const root = cgroup_fixture(dir, {
			"": {
				max: 8 * GIB,
				current: used,
				stat: `anon ${used}\nactive_file 0\ninactive_file 0\nfile_dirty 0\nfile_writeback 0\n`,
			},
		});
		const reports: string[] = [];
		const result = await run_codegraph(
			["init", a as string],
			a,
			undefined,
			(text) => reports.push(text),
		);
		const figures = `0.1 GiB of memory is free under ${root} (limit 8.0 GiB, 7.9 GiB in use apart from page cache), and the 8.0 GiB memory limit at ${root} leaves 8.0 GiB beside the 0.0 GiB this process holds, less than one full build's 9.0 GiB, so a build starts once 75% of that (6.0 GiB) is free`;
		expect(reports).toContain(
			`CodeGraph holds the pod's build lock and waits for memory: ${figures}.`,
		);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`did not start the init: ${figures}, and that stayed so to the end of its 15 s wait`,
		);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
	}, 30_000);

	// At exactly one build's need, a rule that asks for the whole limit free
	// never starts a build: this process's own memory never leaves it free.
	for (const [limit, note] of [
		[8, "leaves 7.9 GiB beside the 0.1 GiB this process holds"],
		[9, "leaves 8.9 GiB beside the 0.1 GiB this process holds"],
		[10, undefined],
	] as const)
		test(`given a limit of ${limit} GiB and 128 MiB that this process holds: should start without waiting${note ? ", under the share rule" : ""}`, async () => {
			const dir = fake_cli(BUILD_CLI);
			const [a] = checkouts(dir, "a");
			BUILD_GATE.headroom_bytes = 9 * GIB;
			BUILD_GATE.poll_ms = 100;
			BUILD_GATE.wait_ms = 15_000;
			const held = 128 * 1024 ** 2;
			const root = cgroup_fixture(
				dir,
				{
					"": {
						max: limit * GIB,
						current: held,
						stat: `anon ${held}\nfile 0\nactive_file 0\ninactive_file 0\nfile_dirty 0\nfile_writeback 0\n`,
					},
				},
				{ held },
			);
			const result = await run_codegraph(["init", a as string], a);
			expect(result.stdout_head).not.toMatch(/waited \d+ s for memory/);
			expect(result.exit_code).toBe(0);
			if (note)
				expect(result.stdout_head).toContain(
					`The ${limit}.0 GiB memory limit at ${root} ${note}`,
				);
			else expect(result.stdout_head).not.toContain("memory limit at");
			expect(intervals(dir, [a as string])).toHaveLength(1);
		}, 30_000);

	// No wait frees memory this process holds itself; a share of nothing, or
	// of less than nothing, would start a build at once.
	for (const held_gib of [9, 10])
		test(`given a 9 GiB limit and ${held_gib} GiB that this process holds: should refuse before it queues, and build nothing`, async () => {
			const dir = fake_cli(BUILD_CLI);
			const [a] = checkouts(dir, "a");
			BUILD_GATE.headroom_bytes = 9 * GIB;
			BUILD_GATE.wait_ms = 15_000;
			const root = cgroup_fixture(
				dir,
				{
					"": {
						max: 9 * GIB,
						current: 9 * GIB,
						stat: `anon ${9 * GIB}\nfile 0\nactive_file 0\ninactive_file 0\nfile_dirty 0\nfile_writeback 0\n`,
					},
				},
				{ held: held_gib * GIB },
			);
			const result = await run_codegraph(["init", a as string], a);
			expect(result.exit_code).toBe(-1);
			expect(result.stdout_head).toBe(
				`CodeGraph did not start the init: the 9.0 GiB memory limit at ${root} leaves no memory beside the ${held_gib}.0 GiB this process holds. Retry from a process that holds less memory, or under a larger limit.`,
			);
			expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
			expect(lock_free()).toBe(true);
		}, 30_000);

	test("given a cgroup that cannot be placed: should refuse before it queues, naming what it could not read", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 5 * GIB;
		const root = cgroup_fixture(
			dir,
			{ "": level(32 * GIB, 4 * GIB) },
			{ mount_root: "/tenant", membership: "/other" },
		);
		await hold_lock(30, join(dir, "warmed"));
		const result = await run_codegraph(["init", a as string], a);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`did not start the init: it could not place this process's memory cgroup: its cgroup /other is outside the cgroup2 mount at ${root}, whose root is /tenant, so it cannot tell whether one full build (5.0 GiB) fits in the memory this process may use.`,
		);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
	}, 20_000);

	test("given a cgroup level whose use cannot be read: should refuse before it queues for the lock", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 5 * GIB;
		BUILD_GATE.wait_ms = 3000;
		const root = cgroup_fixture(dir, { "": { max: 10 * GIB } });
		mkdirSync(join(root, "memory.current"));
		await hold_lock(30, join(dir, "warmed"));
		const gate_flock = log_gate_flock(dir);
		const result = await run_codegraph(["init", a as string], a);
		// It refused before it queued: it never ran flock(1) on the lock.
		expect(gate_flock()).toEqual([]);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`did not start the init: it could not read ${join(root, "memory.current")}`,
		);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
	}, 20_000);

	test("given a memory read that outlasts the wait: should refuse at the deadline, not start late", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 5 * GIB;
		BUILD_GATE.poll_ms = 100;
		BUILD_GATE.wait_ms = 1500;
		const root = cgroup_fixture(dir, { "": level(16 * GIB, 14 * GIB) });
		// The second read returns 8 s after the first. A gate that waited for it
		// answers after the file `writing` appears; one that kept its 1.5 s
		// deadline answers before, unless a load slows it by 6.5 s more.
		const { server, writing } = slow_memory_current(root, 14 * GIB, 8, 3 * GIB);
		const result = await run_codegraph(["init", a as string], a);
		expect(existsSync(writing)).toBe(false);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toMatch(/did not start the init/);
		expect(lock_free()).toBe(true);
		// Once the slow read returns, with memory enough, no build starts late.
		await Promise.race([once(server, "exit"), wait(15_000)]);
		expect(existsSync(writing)).toBe(true);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
	}, 40_000);

	test("given a call cancelled during a memory read: should free the lock at once", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		BUILD_GATE.headroom_bytes = 5 * GIB;
		BUILD_GATE.poll_ms = 100;
		const root = cgroup_fixture(dir, { "": level(16 * GIB, 14 * GIB) });
		const fifo = join(root, "memory.current");
		rmSync(fifo);
		expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
		const cancel = new AbortController();
		const pending = run_codegraph(["init", a as string], a, cancel.signal);
		const first = await write_end_once_read(fifo);
		writeSync(first, `${14 * GIB}\n`);
		closeSync(first);
		// The gate opens its lock file only after its first memory read returns,
		// so the next reader is its read under the lock. That write end stays
		// open with nothing written: the read blocks until the cancel.
		await vi.waitFor(
			() => expect(existsSync(BUILD_GATE.lock_path)).toBe(true),
			{ timeout: 10_000, interval: 20 },
		);
		write_ends.push(await write_end_once_read(fifo));
		expect(lock_free()).toBe(false);
		cancel.abort();
		expect((await pending).stdout_head).toMatch(/cancelled/);
		await vi.waitFor(() => expect(lock_free()).toBe(true), {
			timeout: 1000,
			interval: 20,
		});
	}, 20_000);
});
