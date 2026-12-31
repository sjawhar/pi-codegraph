import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BUILD_GATE } from "./build_gate";
import { flock } from "./build_lock";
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

		test("given a call cancelled while its flock(1) has taken the lock and stopped: should answer only with the lock free and no stale record", async () => {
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
				// The call answers only once the gate has killed and reaped flock(1),
				// run its flock -n and closed its descriptor: a competing flock -n
				// takes the lock at once.
				expect(lock_free()).toBe(true);
				expect(existsSync(`/proc/${stopped}`)).toBe(false);
				expect(readFileSync(BUILD_GATE.lock_path, "utf8")).toBe("");
				expect(edges(dir)).toEqual([]);
			} finally {
				try {
					if (stopped) process.kill(stopped, "SIGKILL");
				} catch {}
			}
		}, 45_000);

		test("given a CLI that cannot be found: should refuse before the gate opens the lock", async () => {
			const dir = fake_cli("");
			const [a] = checkouts(dir, "a");
			// codegraph on PATH resolves to the npm shim, with no package.json and
			// no bundle beside it.
			const shim = join(
				dir,
				"node_modules",
				"@colbymchenry",
				"codegraph",
				"npm-shim.js",
			);
			mkdirSync(join(shim, ".."), { recursive: true });
			writeFileSync(shim, "#!/usr/bin/env node\n", { mode: 0o700 });
			rmSync(join(dir, "codegraph"));
			symlinkSync(shim, join(dir, "codegraph"));
			const result = await run_codegraph(["init", a as string], a);
			expect(result.exit_code).toBe(-1);
			expect(result.stdout_head).toMatch(/npm platform bundle is missing/);
			expect(existsSync(BUILD_GATE.lock_path)).toBe(false);
		}, 60_000);

		// Mutation: skip the executable's identity check before the spawn; the
		// replacement then runs under the lock.
		test("given a CLI replaced after the gate let the call in: should refuse and leave the lock free", async () => {
			const dir = fake_cli(INIT_CLI);
			const [a] = checkouts(dir, "a");
			const cli = join(dir, "codegraph");
			const ran = join(dir, "replacement-ran");
			writeFileSync(
				`${cli}.next`,
				`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(ran)}, '');`,
				{ mode: 0o700 },
			);
			// The gate's flock(1) replaces the CLI's file, then takes the lock.
			const real = on_path("flock");
			writeFileSync(
				join(dir, "flock"),
				`#!/bin/sh\nmv -f '${cli}.next' '${cli}' 2>/dev/null\nexec '${real}' "$@"\n`,
				{ mode: 0o700 },
			);
			const result = await run_codegraph(["init", a as string], a);
			expect({
				exit: result.exit_code,
				refused: result.stdout_head.includes(
					`${realpathSync(cli)} is no longer the executable this call began with`,
				),
				ran: existsSync(ran),
				lock_opened: existsSync(BUILD_GATE.lock_path),
				lock_free: lock_free(),
			}).toEqual({
				exit: -1,
				refused: true,
				ran: false,
				lock_opened: true,
				lock_free: true,
			});
		}, 60_000);

		test("given a cancel while flock(1) waits: should answer only once flock(1) has exited", async () => {
			const dir = fake_cli(BUILD_CLI);
			await hold_lock(30);
			const real = on_path("flock");
			const pids = join(dir, "flock.pids");
			writeFileSync(
				join(dir, "flock"),
				`#!/bin/sh\necho $$ >> '${pids}'\nexec '${real}' "$@"\n`,
				{ mode: 0o700 },
			);
			const fd = openSync(BUILD_GATE.lock_path, "r");
			try {
				const cancel = new AbortController();
				const pending = flock(
					fd,
					["-w", "30"],
					cancel.signal,
					performance.now() + 60_000,
				);
				let pid = 0;
				await until("flock(1) does not wait on the lock", () => {
					if (existsSync(pids)) pid = Number(readFileSync(pids, "utf8"));
					if (!pid) return false;
					const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
					return stat.includes("(flock) S");
				});
				cancel.abort();
				expect(await pending).toBe("cancelled");
				// Read with no await after the answer: a flock(1) that has exited and
				// been reaped is gone, while one only sent SIGKILL still has a PID.
				expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
			} finally {
				closeSync(fd);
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

/**
 * A codegraph first on PATH that runs the real CLI. An index of `root` waits
 * once it has deleted the database, as a rebuild does first, until `resume`
 * is called. Each call logs its start and end.
 */
function real_cli_rebuild_paused(dir: string, root: string) {
	const db = join(root, ".codegraph", "codegraph.db");
	const deleted = join(dir, "deleted");
	const resume = join(dir, "resume");
	const preload = join(dir, "preload.cjs");
	writeFileSync(
		preload,
		`const fs = require("node:fs");
const rm = fs.rmSync;
fs.rmSync = function (path, ...rest) {
	const result = rm.call(this, path, ...rest);
	if (process.argv[2] === "index" && String(path) === ${JSON.stringify(db)}) {
		fs.writeFileSync(${JSON.stringify(deleted)}, String(process.pid));
		const stop = Date.now() + 120000;
		while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < stop)
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	}
	return result;
};
`,
	);
	const trace = join(dir, "real.log");
	writeFileSync(
		join(dir, "codegraph"),
		`#!/bin/sh
printf 'start %s\\n' "$1" >> '${trace}'
NODE_OPTIONS="--require=${preload}" '${REAL_CLI}' "$@"
s=$?
printf 'end %s\\n' "$1" >> '${trace}'
exit $s
`,
		{ mode: 0o700 },
	);
	vi.stubEnv("CODEGRAPH_TELEMETRY_DISABLED", "1");
	vi.stubEnv("DO_NOT_TRACK", "1");
	return {
		deleted: () => existsSync(deleted),
		resume: () => writeFileSync(resume, ""),
		trace: () =>
			existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [],
	};
}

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

		// The review's round-two race: an init whose CLI ran without the lock
		// made a new database while a rebuild of the same checkout had deleted
		// its own, and the rebuild then failed. A CLI started by hand takes no
		// lock at all.
		test("given an init by hand while a locked index rebuilds the same checkout: should break that rebuild on CodeGraph's schema table (control)", async () => {
			const dir = fake_cli("");
			const [a] = projects(dir, "a") as [string];
			expect(real(["init", a, "--yes"]).stdout).toMatch(/Initialized in /);
			const cli = real_cli_rebuild_paused(dir, a);
			const index = run_codegraph(["index", a], a);
			try {
				await until(
					"the index has not deleted the database",
					cli.deleted,
					60_000,
				);
				expect(lock_free()).toBe(false);
				const by_hand = real(["init", a, "--yes"]);
				expect(by_hand.status).toBe(0);
			} finally {
				cli.resume();
			}
			const rebuilt = await within(150_000, "the index", index);
			expect(rebuilt.exit_code).not.toBe(0);
			expect(`${rebuilt.stdout_head}\n${rebuilt.stderr}`).toMatch(
				/UNIQUE constraint failed: schema_versions\.version/,
			);
		}, 300_000);

		test("given the same init through the extension: should refuse while the rebuild holds CodeGraph's own index lock, and the rebuild succeed", async () => {
			const dir = fake_cli("");
			const [a] = projects(dir, "a") as [string];
			expect(real(["init", a, "--yes"]).stdout).toMatch(/Initialized in /);
			const cli = real_cli_rebuild_paused(dir, a);
			const index = run_codegraph(["index", a], a);
			let second: RunnerResult;
			try {
				await until(
					"the index has not deleted the database",
					cli.deleted,
					60_000,
				);
				second = await within(
					60_000,
					"the init",
					run_codegraph(["init", a], a),
				);
			} finally {
				cli.resume();
			}
			const rebuilt = await within(150_000, "the index", index);
			const index_pid = readFileSync(join(dir, "deleted"), "utf8");
			expect(second.exit_code).not.toBe(0);
			expect(second.stdout_head).toMatch(
				new RegExp(`^CodeGraph index busy: PID ${index_pid}, action index,`),
			);
			expect(rebuilt.exit_code).toBe(0);
			expect(`${rebuilt.stdout_head}\n${rebuilt.stderr}`).not.toMatch(/UNIQUE/);
			expect(cli.trace()).toEqual(["start index", "end index"]);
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
