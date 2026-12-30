import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BUILD_GATE, build_lock_path } from "./build_gate";
import { type RunnerResult, run_codegraph } from "./run";
import { fixture_db } from "./test_fixtures";
import {
	BUILD_CLI,
	cgroup_fixture,
	checkouts,
	edges,
	fake_cli,
	GIB,
	hold_lock,
	INIT_CLI,
	type Interval,
	intervals,
	level,
	lock_free,
	log_gate_flock,
	overlap,
	reset_gate,
	within,
} from "./test_gate";

afterEach(reset_gate);

/** This process's descriptors that name `path`. */
const own_descriptors = (path: string) =>
	readdirSync("/proc/self/fd").filter((fd) => {
		try {
			return readlinkSync(`/proc/self/fd/${fd}`) === path;
		} catch {
			return false;
		}
	});

/**
 * Starts a full build at the default lock path under a home of its own. Once
 * it runs, empties that home's .cache, as a cache trim that the pod's rules ask
 * agents for does, and starts a second build. Returns whether the second build
 * started while the first ran, what it reported, and the times of both.
 */
async function trim_during_build(lock_in_cache: boolean) {
	const dir = fake_cli(BUILD_CLI);
	const home = join(dir, "home");
	BUILD_GATE.lock_path = build_lock_path(
		lock_in_cache
			? { HOME: home, XDG_STATE_HOME: join(home, ".cache", "state") }
			: { HOME: home },
	);
	const release = join(dir, "release");
	vi.stubEnv("BUILD_UNTIL", release);
	const [a, b] = checkouts(dir, "a", "b") as [string, string];
	const started = (root: string) =>
		edges(dir).some((edge) => edge.edge === "start" && edge.dir === root);
	const reports: string[] = [];
	const first = run_codegraph(["init", a], a);
	let second: Promise<RunnerResult> | undefined;
	let second_started = false;
	try {
		await vi.waitFor(
			() => {
				if (!started(a)) throw new Error("the first build has not started");
			},
			{ timeout: 10_000, interval: 20 },
		);
		rmSync(join(home, ".cache"), { recursive: true, force: true });
		second = run_codegraph(["init", b], b, undefined, (text) =>
			reports.push(text),
		);
		await vi.waitFor(
			() => {
				if (!reports.length && !started(b))
					throw new Error("the second build has neither waited nor started");
			},
			{ timeout: 15_000, interval: 20 },
		);
		second_started = started(b);
	} finally {
		writeFileSync(release, "");
	}
	const results = await Promise.all([first, second]);
	expect(results.map((result) => result?.exit_code)).toEqual([0, 0]);
	const builds = intervals(dir, [a, b]) as [Interval, Interval];
	return { second_started, reports, builds };
}

describe.skipIf(process.platform !== "linux")("the pod's build gate", () => {
	test("given two concurrent full builds: should run them one after the other", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a, b] = checkouts(dir, "a", "b");
		const reports: string[] = [];
		const results = await Promise.all(
			[a, b].map((root) =>
				run_codegraph(["init", root as string], root, undefined, (text) =>
					reports.push(text),
				),
			),
		);
		expect(results.map((result) => result.exit_code)).toEqual([0, 0]);
		const [first, second] = intervals(dir, [a as string, b as string]);
		expect(overlap([first as Interval, second as Interval])).toBe(false);
		expect(reports.join("\n")).toMatch(
			/Waiting for the pod's CodeGraph build lock .*full-build\.lock: PID \d+ has run codegraph init of /,
		);
		expect(results.map((result) => result.stdout_head).join("\n")).toMatch(
			/CodeGraph waited \d+ s for the pod's build lock/,
		);
	}, 20_000);

	test("given the same two builds and a flock(1) that reports a lock it never took: should overlap (control)", async () => {
		const dir = fake_cli(BUILD_CLI);
		writeFileSync(join(dir, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const [a, b] = checkouts(dir, "a", "b");
		const results = await Promise.all(
			[a, b].map((root) => run_codegraph(["init", root as string], root)),
		);
		expect(results.map((result) => result.exit_code)).toEqual([0, 0]);
		const [first, second] = intervals(dir, [a as string, b as string]);
		expect(overlap([first as Interval, second as Interval])).toBe(true);
	}, 20_000);

	test("given a running full build: should leave the lock to the CLI alone, under the CLI's PID", async () => {
		const dir = fake_cli(BUILD_CLI);
		// The build runs until the row has read the lock. A build on a clock can end
		// first on a loaded pod, and its lock is then free.
		const release = join(dir, "release");
		vi.stubEnv("BUILD_UNTIL", release);
		const [a] = checkouts(dir, "a");
		const pending = run_codegraph(["init", a as string], a);
		try {
			const start = await vi.waitFor(
				() => {
					const found = edges(dir).find((edge) => edge.edge === "start");
					if (!found) throw new Error("the build has not started");
					return found;
				},
				{ timeout: 10_000, interval: 20 },
			);
			const [pid, action, , root] = readFileSync(BUILD_GATE.lock_path, "utf8")
				.trimEnd()
				.split("\n");
			expect({ pid: Number(pid), action, root }).toEqual({
				pid: start.pid,
				action: "init",
				root: a,
			});
			expect(own_descriptors(BUILD_GATE.lock_path)).toEqual([]);
			expect(lock_free()).toBe(false);
		} finally {
			writeFileSync(release, "");
		}
		expect((await pending).exit_code).toBe(0);
		expect(lock_free()).toBe(true);
	}, 20_000);

	test("given a cache trim during a full build: should keep the next build waiting at the default lock path", async () => {
		const { second_started, reports, builds } = await trim_during_build(false);
		expect(second_started).toBe(false);
		expect(reports[0]).toMatch(/^Waiting for the pod's CodeGraph build lock /);
		expect(overlap(builds)).toBe(false);
	}, 45_000);

	test("given a lock file inside the trimmed cache: should let the next build start beside the running one (control)", async () => {
		const { second_started, builds } = await trim_during_build(true);
		expect(second_started).toBe(true);
		expect(overlap(builds)).toBe(true);
	}, 45_000);

	/** Runs one full build and does `change` to the lock file while it runs. */
	async function change_lock_during_build(change: (path: string) => void) {
		const dir = fake_cli(BUILD_CLI);
		const release = join(dir, "release");
		vi.stubEnv("BUILD_UNTIL", release);
		const [a] = checkouts(dir, "a") as [string];
		const pending = run_codegraph(["init", a], a);
		try {
			await vi.waitFor(
				() => {
					if (!edges(dir).some((edge) => edge.edge === "start"))
						throw new Error("the build has not started");
				},
				{ timeout: 10_000, interval: 20 },
			);
			change(BUILD_GATE.lock_path);
		} finally {
			writeFileSync(release, "");
		}
		const result = await pending;
		expect(result.exit_code).toBe(0);
		return result.stdout_head;
	}
	const REPLACED =
		/CodeGraph's build lock \S+ was replaced during this init: another build may have run at the same time\. Re-run index if the results look wrong\./;

	test.each([
		["renamed", (path: string) => renameSync(path, `${path}.moved`)],
		["removed", (path: string) => rmSync(path)],
	])(
		"given a lock file %s during a full build: should say at its end that another build may have run beside it",
		async (_, change) => {
			expect(await change_lock_during_build(change)).toMatch(REPLACED);
		},
		20_000,
	);

	test("given a lock file left in place during a full build: should say nothing of a replaced lock (control)", async () => {
		expect(await change_lock_during_build(() => undefined)).not.toMatch(
			/was replaced during this/,
		);
	}, 20_000);

	test("given a finished build and a holder that wrote no record: should not name the finished build", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a, b] = checkouts(dir, "a", "b");
		expect((await run_codegraph(["init", a as string], a)).exit_code).toBe(0);
		await hold_lock(30);
		BUILD_GATE.wait_ms = 800;
		const reports: string[] = [];
		const result = await run_codegraph(
			["init", b as string],
			b,
			undefined,
			(text) => reports.push(text),
		);
		expect(result.exit_code).toBe(-1);
		for (const text of [reports[0], result.stdout_head])
			expect(text).toMatch(/its holder left no live record/);
	}, 20_000);

	test("given a build refused for memory and a holder that wrote no record: should not name the refused build", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a, b] = checkouts(dir, "a", "b");
		cgroup_fixture(dir, { "": level(10 * GIB, 8 * GIB) });
		BUILD_GATE.headroom_bytes = 5 * GIB;
		BUILD_GATE.poll_ms = 100;
		// The refusal must name the memory it read under the lock. The wait also
		// covers taking the lock, and a loaded pod can take seconds to start
		// flock(1): a 3 s wait could end before that reading.
		BUILD_GATE.wait_ms = 15_000;
		const refused = await run_codegraph(["init", a as string], a);
		expect(refused.stdout_head).toMatch(/did not start the init: 4\.0 GiB/);
		await hold_lock(30);
		BUILD_GATE.wait_ms = 800;
		const result = await run_codegraph(["init", b as string], b);
		expect(result.stdout_head).toMatch(
			/for the whole 1 s wait \(its holder left no live record\)/,
		);
	}, 45_000);

	test("given a warm-up build that holds the lock: should name it, wait, and start once it ends", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		const warm = join(dir, "warmed");
		const holder = await hold_lock(6, warm);
		const reports: string[] = [];
		const result = await run_codegraph(
			["index", a as string],
			a,
			undefined,
			(text) => reports.push(text),
		);
		// The record names the shell under flock(1) that holds the descriptor.
		expect(reports[0]).toMatch(
			new RegExp(
				`PID \\d+ has run codegraph index of ${warm} for \\d+ s\\. An index waits up to 15 min\\.$`,
			),
		);
		expect(holder.exitCode).toBe(0);
		expect(result.exit_code).toBe(0);
		expect(intervals(dir, [a as string])).toHaveLength(1);
	}, 20_000);

	test("given an init that waited while another build made its index: should run the CLI under the lock, with no memory wait", async () => {
		const dir = fake_cli(INIT_CLI);
		const [a] = checkouts(dir, "a");
		// Memory for no full build: an init that waited for it would refuse at
		// the deadline instead of running.
		cgroup_fixture(dir, { "": level(10 * GIB, 8 * GIB) });
		BUILD_GATE.headroom_bytes = 9 * GIB;
		BUILD_GATE.poll_ms = 100;
		BUILD_GATE.wait_ms = 10_000;
		const holder = await hold_lock(30, a);
		const reports: string[] = [];
		const pending = run_codegraph(["init", a as string], a, undefined, (text) =>
			reports.push(text),
		);
		// The gate reports its wait after the init read the index state, so an
		// index made now is one another build made while the init waited.
		await vi.waitFor(
			() => {
				if (!reports.length) throw new Error("the init has not begun to wait");
			},
			{ timeout: 10_000, interval: 20 },
		);
		mkdirSync(join(a as string, ".codegraph"));
		fixture_db(join(a as string, ".codegraph", "codegraph.db"));
		holder.kill("SIGKILL");
		const result = await within(
			15_000,
			"the init, once its holder was killed,",
			pending,
		);
		expect(result.exit_code).toBe(0);
		expect(result.stdout_head).toMatch(
			/CodeGraph waited \d+ s for the pod's build lock/,
		);
		expect(result.stdout_head).not.toMatch(/for memory/);
		expect(result.stdout_head).toContain(`Already initialized in ${a}`);
		expect(edges(dir)).toEqual([
			expect.objectContaining({
				dir: a,
				edge: "already",
				lock: "held",
				inherited: true,
			}),
		]);
		expect(lock_free()).toBe(true);
	}, 60_000);

	test("given a holder that outlasts the wait: should refuse at the deadline with what it waited on", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		// Just under 2 s: a wait rounded up to whole seconds would pass the deadline.
		BUILD_GATE.wait_ms = 1950;
		const warm = join(dir, "warmed");
		await hold_lock(30, warm);
		const gate_flock = log_gate_flock(dir);
		// The gate's own wait is the flock -w read below. This guard only fails a
		// gate that waited on the 30 s holder: a pod at load average 96 to 158
		// took 5.6 s for this 2 s wait, starting its processes. The row's own
		// limit, 60 s, leaves room for a slow start, so this guard ends a hung row.
		const result = await within(
			15_000,
			"the gate, after a 1.95 s wait on a holder of 30 s,",
			run_codegraph(["init", a as string], a),
		);
		expect(lock_free()).toBe(false);
		const waits = gate_flock().flatMap(
			(line) => /^-w (\S+) /.exec(line)?.[1] ?? [],
		);
		expect(waits).toHaveLength(1);
		expect(Number(waits[0])).toBeGreaterThan(0);
		expect(Number(waits[0])).toBeLessThanOrEqual(1.95);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toMatch(
			new RegExp(
				`did not start the init: another full build held the pod's build lock .* for the whole 2 s wait \\(PID \\d+ has run codegraph index of ${warm}`,
			),
		);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
	}, 60_000);

	test("given a lock path that is a symbolic link: should refuse, and leave the file it names as it was", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		const other = join(dir, "other-file");
		writeFileSync(other, "not a lock\n", { mode: 0o600 });
		symlinkSync(other, BUILD_GATE.lock_path);
		const result = await run_codegraph(["init", a as string], a);
		expect(readFileSync(other, "utf8")).toBe("not a lock\n");
		expect(statSync(other).mode & 0o777).toBe(0o600);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`could not take the pod's build lock ${BUILD_GATE.lock_path}: it is a symbolic link.`,
		);
		expect(existsSync(join(dir, "builds.jsonl"))).toBe(false);
	}, 20_000);

	test("given a fixture holder that the test killed: should leave the lock free", async () => {
		fake_cli(BUILD_CLI);
		const holder = await hold_lock(30, "warmed");
		holder.kill("SIGKILL");
		await once(holder, "exit");
		expect(
			spawnSync("flock", ["-n", BUILD_GATE.lock_path, "true"]).status,
		).toBe(0);
	}, 20_000);

	test("given a trace in which one build never ended: should refuse to measure overlap", () => {
		const dir = fake_cli(BUILD_CLI);
		const trace = [
			{ dir: "a", edge: "start", at: 1 },
			{ dir: "b", edge: "start", at: 2 },
			{ dir: "b", edge: "end", at: 3 },
		];
		writeFileSync(
			join(dir, "builds.jsonl"),
			trace.map((entry) => JSON.stringify(entry)).join("\n"),
		);
		expect(() => intervals(dir, ["a", "b"])).toThrow(
			"the trace has no complete build of a",
		);
	});
});
