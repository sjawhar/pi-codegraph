import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BUILD_GATE } from "./build_gate";
import { run_codegraph } from "./run";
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
	level,
	lock_free,
	reset_gate,
	within,
} from "./test_gate";

afterEach(reset_gate);

const on_path = (name: string) =>
	spawnSync("sh", ["-c", `command -v ${name}`], {
		encoding: "utf8",
	}).stdout.trim();

// Read before any row puts a fake CLI first on PATH. CI has no CodeGraph CLI.
const REAL_CLI = on_path("codegraph");

/** Memory for no full build: a call that waits for it refuses at the deadline. */
function no_memory_for_a_build(dir: string, wait_ms: number) {
	cgroup_fixture(dir, { "": level(10 * GIB, 8 * GIB) });
	BUILD_GATE.headroom_bytes = 9 * GIB;
	BUILD_GATE.poll_ms = 100;
	BUILD_GATE.wait_ms = wait_ms;
}

const until = (what: string, ready: () => boolean, timeout = 10_000) =>
	vi.waitFor(
		() => {
			if (!ready()) throw new Error(what);
		},
		{ timeout, interval: 20 },
	);

// Logs the file on the CLI's own descriptor 3 and the file the lock path names.
const INODE_CLI = `const fs = require('node:fs');
const path = require('node:path');
const lock_path = path.join(path.dirname(process.env.BUILD_LOG), 'full-build.lock');
let held = null;
try { held = fs.statSync('/proc/self/fd/3').ino; } catch {}
fs.writeFileSync(process.env.BUILD_LOG + '.inode', JSON.stringify({ held, named: fs.statSync(lock_path).ino }));
console.log('index done');`;

describe.skipIf(process.platform !== "linux")(
	"the build lock an init holds",
	() => {
		test("given an init of a checkout that has an index while another build holds the lock: should wait, then run the CLI under the lock with no memory wait", async () => {
			const dir = fake_cli(INIT_CLI);
			const [a] = checkouts(dir, "a");
			mkdirSync(join(a as string, ".codegraph"));
			fixture_db(join(a as string, ".codegraph", "codegraph.db"));
			no_memory_for_a_build(dir, 10_000);
			const holder = await hold_lock(30, "elsewhere");
			const reports: string[] = [];
			const pending = run_codegraph(
				["init", a as string],
				a,
				undefined,
				(text) => reports.push(text),
			);
			await until("the init has not begun to wait", () => reports.length > 0);
			expect(edges(dir)).toEqual([]);
			holder.kill("SIGKILL");
			const result = await within(15_000, "the init", pending);
			expect(result.exit_code).toBe(0);
			expect(result.stdout_head).toMatch(
				/CodeGraph waited \d+ s for the pod's build lock/,
			);
			expect(result.stdout_head).not.toMatch(/for memory/);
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

		test("given a call cancelled while its flock(1) has taken the lock and stopped: should leave the lock free and no stale record", async () => {
			const dir = fake_cli(BUILD_CLI);
			const [a] = checkouts(dir, "a");
			const real = on_path("flock");
			const marker = join(dir, "stopped");
			// The first flock(1) that takes the lock stops before it exits, with
			// the lock's open file still on its descriptor 3; later calls run as usual.
			writeFileSync(
				join(dir, "flock"),
				`#!/bin/sh\n'${real}' "$@"\ns=$?\nif [ $s -eq 0 ] && [ ! -e '${marker}' ]; then echo $$ > '${marker}.tmp' && mv '${marker}.tmp' '${marker}'; kill -STOP $$; fi\nexit $s\n`,
				{ mode: 0o700 },
			);
			// An older holder's record that names a live process.
			writeFileSync(
				BUILD_GATE.lock_path,
				`${process.pid}\nindex\n${Date.now()}\n/elsewhere\n`,
			);
			const cancel = new AbortController();
			const pending = run_codegraph(["init", a as string], a, cancel.signal);
			let stopped = 0;
			try {
				// Cancel only once it is stopped, where SIGKILL alone ends it; a
				// cancel before its SIGSTOP would end it on any signal.
				await until("flock(1) has not stopped", () => {
					if (existsSync(marker))
						stopped = Number(readFileSync(marker, "utf8"));
					if (!stopped) return false;
					const stat = readFileSync(`/proc/${stopped}/stat`, "utf8");
					return stat.slice(stat.lastIndexOf(")") + 2).startsWith("T");
				});
				cancel.abort();
				expect((await pending).stdout_head).toMatch(/cancelled/);
				await until("the lock is still held", lock_free, 3000);
				expect(readFileSync(BUILD_GATE.lock_path, "utf8")).toBe("");
				expect(edges(dir)).toEqual([]);
			} finally {
				try {
					if (stopped) process.kill(stopped, "SIGKILL");
				} catch {}
			}
		}, 30_000);

		test("given a lock file that another process replaced during the memory wait: should hold the file the path names when the build starts, and say so", async () => {
			const dir = fake_cli(INODE_CLI);
			const [a] = checkouts(dir, "a");
			no_memory_for_a_build(dir, 20_000);
			const reports: string[] = [];
			const pending = run_codegraph(
				["index", a as string],
				a,
				undefined,
				(text) => reports.push(text),
			);
			await until("the index has not begun to wait for memory", () =>
				reports.some((text) => text.includes("waits for memory")),
			);
			const fresh = join(dir, "fresh.lock");
			writeFileSync(fresh, "");
			renameSync(fresh, BUILD_GATE.lock_path);
			cgroup_fixture(dir, { "": level(64 * GIB, 8 * GIB) });
			const result = await within(20_000, "the index", pending);
			expect(result.exit_code).toBe(0);
			expect(result.stdout_head).toContain(
				`Another process replaced the pod's build lock file ${BUILD_GATE.lock_path} once`,
			);
			const { held, named } = JSON.parse(
				readFileSync(join(dir, "builds.jsonl.inode"), "utf8"),
			);
			expect(held).toBe(named);
		}, 60_000);
	},
);

/**
 * A codegraph first on PATH that runs the real CLI. Each call logs its start,
 * with the file on its descriptor 3, and its end; an init of `paused` waits
 * before the real CLI starts until `resume` is called.
 */
function real_cli(dir: string, paused: string) {
	const trace = join(dir, "real.log");
	writeFileSync(
		join(dir, "codegraph"),
		`#!/bin/sh
printf 'start %s %s %s\\n' "$1" "$2" "$(readlink /proc/$$/fd/3)" >> '${trace}'
if [ "$1" = init ] && [ "$2" = '${paused}' ]; then
  : > '${dir}/paused'
  i=0
  while [ ! -e '${dir}/resume' ] && [ $i -lt 7500 ]; do sleep .02; i=$((i+1)); done
fi
'${REAL_CLI}' "$@"
s=$?
printf 'end %s %s\\n' "$1" "$2" >> '${trace}'
exit $s
`,
		{ mode: 0o700 },
	);
	vi.stubEnv("CODEGRAPH_TELEMETRY_DISABLED", "1");
	vi.stubEnv("DO_NOT_TRACK", "1");
	return {
		paused: () => existsSync(join(dir, "paused")),
		resume: () => writeFileSync(join(dir, "resume"), ""),
		trace: () =>
			existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [],
	};
}

/** Git checkouts of one TypeScript file each. */
function projects(dir: string, ...names: string[]) {
	return checkouts(dir, ...names).map((root) => {
		expect(spawnSync("git", ["init", "-q", root]).status).toBe(0);
		writeFileSync(join(root, "sample.ts"), "export const sample = 1;\n");
		return root;
	});
}

const real = (args: string[]) =>
	spawnSync(REAL_CLI, args, { encoding: "utf8", timeout: 150_000 });

describe.skipIf(process.platform !== "linux" || !REAL_CLI)(
	"the build lock an init holds, with CodeGraph's own CLI",
	() => {
		test("given an init of an indexed checkout that holds the lock: should make an index of the same checkout wait, and both succeed", async () => {
			const dir = fake_cli("");
			const [a] = projects(dir, "a") as [string];
			expect(real(["init", a, "--yes"]).stdout).toMatch(/Initialized in /);
			const cli = real_cli(dir, a);
			const lock = BUILD_GATE.lock_path;
			const init = run_codegraph(["init", a], a);
			await until("the init's CLI has not started", cli.paused, 30_000);
			expect(lock_free()).toBe(false);
			const reports: string[] = [];
			const index = run_codegraph(["index", a], a, undefined, (text) =>
				reports.push(text),
			);
			await until("the index has not begun to wait", () =>
				reports.some((text) => text.startsWith("Waiting for the pod's")),
			);
			cli.resume();
			const first = await within(150_000, "the init", init);
			expect(first.exit_code).toBe(0);
			expect(first.stdout_head).toMatch(/Already initialized/);
			const second = await within(150_000, "the index", index);
			expect(second.exit_code).toBe(0);
			expect(second.stdout_head).not.toMatch(/UNIQUE/);
			expect(cli.trace()).toEqual([
				`start init ${a} ${lock}`,
				`end init ${a}`,
				`start index ${a} ${lock}`,
				`end index ${a}`,
			]);
		}, 300_000);

		test("given an init that holds the lock while another session removes its index: should build in full under the lock while another project's build waits", async () => {
			const dir = fake_cli("");
			const [a, b] = projects(dir, "a", "b") as [string, string];
			expect(real(["init", a, "--yes"]).stdout).toMatch(/Initialized in /);
			const cli = real_cli(dir, a);
			const lock = BUILD_GATE.lock_path;
			const init_a = run_codegraph(["init", a], a);
			await until("the init's CLI has not started", cli.paused, 30_000);
			const reports: string[] = [];
			const init_b = run_codegraph(["init", b], b, undefined, (text) =>
				reports.push(text),
			);
			await until("the other project's init has not begun to wait", () =>
				reports.some((text) => text.startsWith("Waiting for the pod's")),
			);
			expect(real(["uninit", a, "--force"]).stdout).toMatch(
				/Removed CodeGraph/,
			);
			cli.resume();
			const first = await within(150_000, "the first init", init_a);
			expect(first.exit_code).toBe(0);
			expect(first.stdout_head).not.toMatch(/Already initialized/);
			expect(existsSync(join(a, ".codegraph", "codegraph.db"))).toBe(true);
			const second = await within(150_000, "the second init", init_b);
			expect(second.exit_code).toBe(0);
			expect(cli.trace()).toEqual([
				`start init ${a} ${lock}`,
				`end init ${a}`,
				`start init ${b} ${lock}`,
				`end init ${b}`,
			]);
		}, 300_000);
	},
);
