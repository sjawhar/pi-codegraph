import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BUILD_GATE } from "./build_gate";
import type * as index_target from "./index_target";
import { MEMORY_SOURCES } from "./memory_headroom";
import { run_codegraph } from "./run";
import {
	BUILD_CLI,
	cgroup_fixture,
	checkouts,
	fake_cli,
	GIB,
	level,
	lock_free,
	reset_gate,
	within,
} from "./test_gate";

// The gate asks whether the init builds twice: before it queues, and again
// once it holds the lock. The second probe waits for the test.
const probe = vi.hoisted(() => ({
	calls: 0,
	resume: undefined as (() => void) | undefined,
}));
vi.mock("./index_target", async (actual) => ({
	...(await actual<typeof index_target>()),
	index_initialized: async () => {
		if (++probe.calls === 2)
			await new Promise<void>((resume) => {
				probe.resume = resume;
			});
		return false;
	},
}));
/** Lets the held probe return. */
const resume_probe = () => probe.resume?.();

afterEach(reset_gate);

/** A writer on `fifo` once a reader has it open, else undefined. */
const writer = (fifo: string) => {
	try {
		return openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
	} catch {
		return undefined;
	}
};

/** Both files a sample may read this process's own use from, each with an answer. */
const own_use_files = () => {
	const self = join(MEMORY_SOURCES.proc_root, "self");
	return [
		[join(self, "smaps_rollup"), "Pss_Anon:\t1024 kB\nPss_Shmem:\t0 kB\n"],
		[join(self, "status"), "RssAnon:\t1024 kB\nRssShmem:\t0 kB\n"],
	] as const;
};

describe.skipIf(process.platform !== "linux")(
	"a cancel while an init holds the pod's build lock",
	() => {
		// The memory sample reads this process's own use from FIFOs that answer
		// only when the test writes, so a sample that starts never returns alone.
		for (const when of [
			"while the memory sample reads (control)",
			"before the memory sample starts",
		])
			test(`given a cancel ${when}: should answer at once with the lock free`, async () => {
				const dir = fake_cli(BUILD_CLI);
				const [a] = checkouts(dir, "a") as [string];
				BUILD_GATE.headroom_bytes = 9 * GIB;
				BUILD_GATE.wait_ms = 60_000;
				cgroup_fixture(dir, { "": level(12 * GIB, 2 * GIB) });
				const files = own_use_files();
				const writers = new Map<string, number>();
				const open_writers = () => {
					for (const [fifo] of files) {
						const fd = writers.get(fifo) ?? writer(fifo);
						if (fd !== undefined) writers.set(fifo, fd);
					}
					return writers.size;
				};
				probe.calls = 0;
				probe.resume = undefined;
				const cancel = new AbortController();
				const pending = run_codegraph(["init", a], dir, cancel.signal);
				try {
					await vi.waitFor(() => expect(probe.resume).toBeDefined(), {
						interval: 20,
						timeout: 12_000,
					});
					expect(lock_free()).toBe(false);
					for (const [fifo] of files) {
						unlinkSync(fifo);
						expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
					}
					if (when.startsWith("before")) {
						cancel.abort();
						resume_probe();
					} else {
						resume_probe();
						await vi.waitFor(() => expect(open_writers()).toBeGreaterThan(0), {
							interval: 20,
							timeout: 12_000,
						});
						cancel.abort();
					}
					const result = await within(5_000, "the cancelled init", pending);
					expect(result.stdout_head).toContain(
						"CodeGraph execution was cancelled.",
					);
					expect(lock_free()).toBe(true);
				} finally {
					open_writers();
					for (const [fifo, text] of files) {
						const fd = writers.get(fifo);
						if (fd === undefined) continue;
						writeSync(fd, text);
						closeSync(fd);
					}
					await vi.waitFor(() => expect(lock_free()).toBe(true), {
						interval: 20,
						timeout: 20_000,
					});
				}
			}, 60_000);
	},
);
