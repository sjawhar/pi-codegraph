import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run_codegraph } from "./run";
import { fixture_db } from "./test_fixtures";

let fixture: string | undefined;
afterEach(() => {
	vi.unstubAllEnvs();
	if (fixture !== undefined) {
		rmSync(fixture, { recursive: true, force: true });
		fixture = undefined;
	}
});

function fake_cli(script: string): string {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-contention-"));
	fixture = dir;
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("TMPDIR", dir);
	vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
	writeFileSync(join(dir, "codegraph"), `#!${process.execPath}\n${script}`, {
		mode: 0o700,
	});
	return dir;
}

async function during_sync(dir: string, run: (pid: number) => Promise<void>) {
	const index = join(dir, ".codegraph");
	mkdirSync(index);
	fixture_db(join(index, "codegraph.db"));
	const lock = join(index, "codegraph.lock");
	const child = spawn(join(dir, "codegraph"), ["sync", dir], { cwd: dir });
	const done = once(child, "exit");
	try {
		const until = performance.now() + 3000;
		while (!existsSync(lock) && performance.now() < until) await wait(10);
		expect(readFileSync(lock, "utf8")).toBe(String(child.pid));
		if (child.pid === undefined) throw new Error("fixture sync did not start");
		await run(child.pid);
	} finally {
		child.kill();
		await done;
	}
}

const CLI = `const fs = require('node:fs');
const path = require('node:path');
const [action, arg] = process.argv.slice(2);
if (action === 'sync') {
  const lock = path.join(arg, '.codegraph', 'codegraph.lock');
  fs.writeFileSync(lock + '.prepared', String(process.pid));
  fs.renameSync(lock + '.prepared', lock);
  setTimeout(() => process.exit(0), 7000);
} else if (arg === 'idle') {
  fs.writeFileSync('idle.pid', String(process.pid));
  // The unpatched runner must exit on the real clock, independently of the tool's timers.
  setTimeout(() => {
    fs.writeFileSync('idle-normal-exit', '');
    console.log('eventual query result');
  }, 3600);
} else if (arg === 'descendant') {
  // The npm launcher uses spawnSync; killing it alone leaves the real child.
  require('node:child_process').spawnSync(process.execPath, ['-e',
    "require('node:fs').writeFileSync('grandchild.pid', String(process.pid)); setTimeout(() => {}, 6500);"
  ], {stdio:'inherit'});
} else if (arg === 'working') {
  const end = performance.now() + 2700;
  while (performance.now() < end) Math.sqrt(performance.now());
  console.log('query result');
} else if (action === 'unlock') {
  fs.writeFileSync('raw-unlock-started', '');
  fs.writeFileSync(path.join(arg, '.codegraph', 'codegraph.lock'), String(process.pid), {flag:'wx'});
  fs.unlinkSync(path.join(arg, '.codegraph', 'codegraph.lock'));
} else {
  console.log('query result');
}`;

describe.skipIf(process.platform !== "linux")(
	"run_codegraph() contention",
	() => {
		test("given an idle reader and a live sync: should report the holder before the reader's normal exit", async () => {
			const dir = fake_cli(CLI);
			await during_sync(dir, async (pid) => {
				const lock = join(dir, ".codegraph", "codegraph.lock");
				const acquired = statSync(lock).mtimeMs;
				const start = performance.now();
				const result = await run_codegraph(["query", "idle"], dir);
				const busy = new RegExp(
					`index busy:.*PID ${pid}.*sync.*age ([0-9.]+)s`,
					"i",
				).exec(result.stdout_head);
				expect(busy?.[1]).toBeDefined();
				expect(Number(busy?.[1])).toBeCloseTo(
					(Date.now() - acquired) / 1000,
					0,
				);
				// No upper bound on this clock: it also counts the reader's start, which
				// a loaded machine stretches. The reader's own clock decides its normal
				// exit, and the busy answer above and the check below show the tool
				// answered first.
				expect(performance.now() - start).toBeGreaterThanOrEqual(2000);
				const idle_pid = Number(readFileSync(join(dir, "idle.pid"), "utf8"));
				await vi.waitFor(() =>
					expect(() => process.kill(idle_pid, 0)).toThrow(/ESRCH/),
				);
				expect(existsSync(join(dir, "idle-normal-exit"))).toBe(false);
				expect(() => process.kill(pid, 0)).not.toThrow();
				expect(
					readFileSync(join(dir, ".codegraph", "codegraph.lock"), "utf8"),
				).toBe(String(pid));
			});
		}, 8000);

		test("given a launcher with a stalled CLI descendant: should terminate the descendant too", async () => {
			const dir = fake_cli(CLI);
			await during_sync(dir, async () => {
				const result = await run_codegraph(["query", "descendant"], dir);
				const pid = Number(readFileSync(join(dir, "grandchild.pid"), "utf8"));
				const stat_path = `/proc/${pid}/stat`;
				try {
					expect(result.stdout_head).toMatch(/index busy/i);
					await vi.waitFor(() => {
						if (existsSync(stat_path))
							expect(readFileSync(stat_path, "utf8")).toMatch(/\) Z /);
					});
				} finally {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			});
		}, 10000);

		test("given a schemaless nested database: should watch the initialized parent lock", async () => {
			const dir = fake_cli(CLI);
			const nested = join(dir, "nested");
			mkdirSync(join(nested, ".codegraph"), { recursive: true });
			fixture_db(join(nested, ".codegraph", "codegraph.db"), "other");
			await during_sync(dir, async (pid) => {
				const result = await run_codegraph(["query", "idle"], nested);
				expect(result.stdout_head).toMatch(
					new RegExp(`index busy:.*PID ${pid}`, "i"),
				);
			});
		}, 8000);

		// The row claims that both readers answer, not how fast: the progressing
		// reader must not be stopped as idle while the sync holds the index. Its
		// limit is the config's 30 s, which only stops a hang; a loaded pod takes
		// seconds to start each reader.
		test("given fast and progressing readers and a live sync: should let both answer", async () => {
			const dir = fake_cli(CLI);
			await during_sync(dir, async () => {
				const [fast, slow] = await Promise.all([
					run_codegraph(["query", "fast"], dir),
					run_codegraph(["query", "working"], dir),
				]);
				expect([fast.stdout_head.trim(), slow.stdout_head.trim()]).toEqual([
					"query result",
					"query result",
				]);
			});
		});

		test("given a live writer: should not send another sync to that index", async () => {
			const dir = fake_cli(CLI);
			await during_sync(dir, async (pid) => {
				const result = await run_codegraph(["sync", dir], dir);
				expect(result.stdout_head).toMatch(
					new RegExp(`index busy:.*PID ${pid}`, "i"),
				);
				expect(
					readFileSync(join(dir, ".codegraph", "codegraph.lock"), "utf8"),
				).toBe(String(pid));
			});
		}, 10000);

		test.each([
			"init",
			"index",
			"sync",
		])("given a native %s lock refusal after spawn: should report the racing holder", async (action) => {
			const dir = fake_cli(`const fs = require('node:fs');
const [action, ...args] = process.argv.slice(2);
const pid = ${process.pid};
fs.writeFileSync('.codegraph/codegraph.lock', String(pid));
fs.writeFileSync('.codegraph/rebuild.pid', JSON.stringify({pid, mode:'rebuild', startedAt:Date.now()-50}));
if (!args.includes('-q')) console.error('Could not acquire file lock - another process may be indexing');
process.exitCode = action === 'init' ? 0 : 1;`);
			mkdirSync(join(dir, ".codegraph"));
			fixture_db(join(dir, ".codegraph", "codegraph.db"));
			const result = await run_codegraph(
				action === "init" ? [action, dir] : [action, dir, "-q"],
				dir,
			);
			expect(result.exit_code).not.toBe(0);
			expect(result.stdout_head).toMatch(
				new RegExp(`index busy:.*PID ${process.pid}.*action index`, "i"),
			);
		});

		test("given a stale parent lock whose PID has been reused: should clear it without running native unlock", async () => {
			const dir = fake_cli(CLI);
			const nested = join(dir, "nested");
			mkdirSync(join(nested, ".codegraph"), { recursive: true });
			fixture_db(join(nested, ".codegraph", "codegraph.db"), "other");
			mkdirSync(join(dir, ".codegraph"));
			fixture_db(join(dir, ".codegraph", "codegraph.db"));
			const lock = join(dir, ".codegraph", "codegraph.lock");
			writeFileSync(lock, String(process.pid));
			utimesSync(lock, 1, 1);
			const result = await run_codegraph(["unlock", nested], dir);
			expect(result.stdout_head).toMatch(/removed stale lock/i);
			expect(existsSync(lock)).toBe(false);
			expect(existsSync(join(dir, "raw-unlock-started"))).toBe(false);
		});

		test("given a stale lock whose PID was reused: should let a reader finish", async () => {
			const dir = fake_cli(CLI);
			const index = join(dir, ".codegraph");
			mkdirSync(index);
			fixture_db(join(index, "codegraph.db"));
			const lock = join(index, "codegraph.lock");
			writeFileSync(lock, String(process.pid));
			utimesSync(lock, 1, 1);
			const result = await run_codegraph(["query", "idle"], dir);
			expect(result.stdout_head.trim()).toBe("eventual query result");
		}, 8000);

		test("given a dead unlock breaker in a custom directory: should clear the stale index lock", async () => {
			const dir = fake_cli(CLI);
			vi.stubEnv("CODEGRAPH_DIR", "cache:graph");
			for (const name of [".codegraph", "cache:graph"]) {
				const index = join(dir, name);
				mkdirSync(index);
				fixture_db(join(index, "codegraph.db"));
				const lock = join(index, "codegraph.lock");
				writeFileSync(lock, String(process.pid));
				utimesSync(lock, 1, 1);
			}
			const custom = join(dir, "cache:graph", "codegraph.lock");
			writeFileSync(`${custom}.break`, "2147483647 stopped");
			const result = await run_codegraph(["unlock"], dir);
			expect(result.stdout_head).toMatch(/removed stale lock/i);
			expect(existsSync(custom)).toBe(false);
			expect(existsSync(`${custom}.break`)).toBe(false);
			expect(existsSync(join(dir, ".codegraph", "codegraph.lock"))).toBe(true);
		});

		test("given a silent descendant that ignores termination: should escalate even after the launcher exits", async () => {
			// Both live a minute, so only the stop's signals end them inside the row.
			const dir = fake_cli(`const {spawn} = require('node:child_process');
require('node:fs').writeFileSync('launcher.pid', String(process.pid));
spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync('silent.pid',String(process.pid)); setTimeout(()=>{},60000)"],{stdio:'ignore'});
setTimeout(()=>{},60000);`);
			const ready = join(dir, "silent.pid");
			const gone = (id: number) => {
				const path = `/proc/${id}/stat`;
				return !existsSync(path) || /\) Z /.test(readFileSync(path, "utf8"));
			};
			const controller = new AbortController();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const pending = run_codegraph(
				["query", "silent"],
				dir,
				controller.signal,
			);
			try {
				// A setup wait, not what the row tests: a loaded pod can take seconds to
				// start the launcher and its child.
				const until = performance.now() + 15_000;
				while (!existsSync(ready) && performance.now() < until) await wait(10);
				expect(existsSync(ready)).toBe(true);
				controller.abort();
				const settled = pending.then(() => true);
				expect(await Promise.race([settled, wait(500, false)])).toBe(false);
				// The stop sends SIGTERM to the launcher only after it has listed the
				// launcher's descendants. Pass the grace once the launcher has exited.
				const launcher = Number(
					readFileSync(join(dir, "launcher.pid"), "utf8"),
				);
				const exit_by = performance.now() + 10_000;
				while (!gone(launcher) && performance.now() < exit_by) await wait(10);
				expect(gone(launcher)).toBe(true);
				// SIGTERM alone must not end it: only the escalation after the grace may.
				const id = Number(readFileSync(ready, "utf8"));
				expect(gone(id)).toBe(false);
				await vi.advanceTimersByTimeAsync(15_000);
				expect((await pending).stdout_head).toMatch(/cancelled/i);
				vi.useRealTimers();
				await vi.waitFor(() => expect(gone(id)).toBe(true), {
					timeout: 10_000,
				});
			} finally {
				vi.useRealTimers();
				for (const file of ["silent.pid", "launcher.pid"]) {
					try {
						const id = Number(readFileSync(join(dir, file), "utf8"));
						if (!gone(id)) process.kill(id, "SIGKILL");
					} catch {}
				}
			}
		});
		test("given two unlocks and a live library writer: should preserve the lock", async () => {
			const dir = fake_cli(CLI);
			mkdirSync(join(dir, ".codegraph"));
			fixture_db(join(dir, ".codegraph", "codegraph.db"));
			const lock = join(dir, ".codegraph", "codegraph.lock");
			// This process stands in for a writer using CodeGraph's library, not its CLI.
			writeFileSync(lock, String(process.pid));
			const calls = await Promise.all([
				run_codegraph(["unlock"], dir),
				run_codegraph(["unlock"], dir),
			]);
			expect(
				calls.every((result) => /index busy/i.test(result.stdout_head)),
			).toBe(true);
			expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
			expect(existsSync(join(dir, "raw-unlock-started"))).toBe(false);
		}, 9000);
	},
);
