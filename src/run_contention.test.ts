import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { prepare_index_target } from "./index_target";
import { run_codegraph } from "./run";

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

function fixture_db(path: string, schema = "nodes") {
	const db = new DatabaseSync(path);
	db.exec(`CREATE TABLE ${schema}(n INTEGER)`);
	db.close();
}

function fixture_git(dir: string, ...args: string[]) {
	const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout;
}

function fixture_linked_checkout(dir: string) {
	fixture_git(dir, "init");
	fixture_git(
		dir,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"--allow-empty",
		"-m",
		"fixture",
	);
	const linked = join(dir, "-linked");
	fixture_git(dir, "worktree", "add", "--detach", linked);
	return linked;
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
				const elapsed = performance.now() - start;
				expect(elapsed).toBeGreaterThanOrEqual(2000);
				expect(elapsed).toBeLessThan(3500);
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

		// Retirement holds each lock of the contract alone: any one of them must leave the schema unknown.
		test.each([
			{ database: "regular file", symlink: false, lock: "sidecar" },
			{ database: "symlink target", symlink: true, lock: "sidecar" },
			{ database: "regular file", symlink: false, lock: "index directory" },
			{ database: "symlink target", symlink: true, lock: "index directory" },
			{ database: "regular file", symlink: false, lock: "database inode" },
			{ database: "symlink target", symlink: true, lock: "database inode" },
		])("given retirement holds only the $lock of a nested database at its $database: should leave its schema unknown until the lock is released", async ({
			symlink,
			lock,
		}) => {
			const dir = fake_cli(CLI);
			const nested = join(dir, "nested");
			const inner_index = join(nested, ".codegraph");
			const outer_index = join(dir, ".codegraph");
			mkdirSync(inner_index, { recursive: true });
			mkdirSync(outer_index);
			const inner_db = join(inner_index, "codegraph.db");
			const physical_db = symlink
				? join(dir, "other-checkout", ".codegraph", "codegraph.db")
				: inner_db;
			if (symlink) mkdirSync(dirname(physical_db), { recursive: true });
			fixture_db(physical_db, "other");
			if (symlink) symlinkSync(physical_db, inner_db);
			fixture_db(join(outer_index, "codegraph.db"));
			const args = ["unlock", nested];
			const signal = new AbortController().signal;
			const fd =
				lock === "sidecar"
					? openSync(`${physical_db}.flock`, "a")
					: openSync(
							lock === "index directory" ? dirname(physical_db) : physical_db,
							"r",
						);
			try {
				const held = spawnSync("flock", ["-xn", "3"], {
					stdio: ["ignore", "ignore", "pipe", fd],
				});
				expect(held.status).toBe(0);
				expect((await prepare_index_target(args, dir, signal)).directory).toBe(
					inner_index,
				);
			} finally {
				closeSync(fd);
			}
			expect((await prepare_index_target(args, dir, signal)).directory).toBe(
				outer_index,
			);
		}, 10000);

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
		}, 8000);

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
		}, 15000);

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
			const dir = fake_cli(`const {spawn} = require('node:child_process');
spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync('silent.pid',String(process.pid)); setTimeout(()=>{},6500)"],{stdio:'ignore'});
setTimeout(()=>{},6500);`);
			const ready = join(dir, "silent.pid");
			const controller = new AbortController();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const pending = run_codegraph(
				["query", "silent"],
				dir,
				controller.signal,
			);
			try {
				const until = performance.now() + 3000;
				while (!existsSync(ready) && performance.now() < until) await wait(10);
				expect(existsSync(ready)).toBe(true);
				controller.abort();
				const settled = pending.then(() => true);
				expect(await Promise.race([settled, wait(500, false)])).toBe(false);
				await vi.advanceTimersByTimeAsync(15_000);
				expect((await pending).stdout_head).toMatch(/cancelled/i);
				const id = Number(readFileSync(ready, "utf8"));
				vi.useRealTimers();
				await vi.waitFor(() => {
					const path = `/proc/${id}/stat`;
					if (existsSync(path))
						expect(readFileSync(path, "utf8")).toMatch(/\) Z /);
				});
			} finally {
				vi.useRealTimers();
				if (existsSync(ready)) {
					try {
						process.kill(Number(readFileSync(ready, "utf8")), "SIGKILL");
					} catch {}
				}
			}
		}, 8000);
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

describe.skipIf(process.platform === "win32")(
	"run_codegraph() linked worktrees",
	() => {
		test("given a nested linked worktree: should keep its init, sync and query off the main index", async () => {
			const dir = fake_cli(`const fs = require('node:fs');
const path = require('node:path');
const [action, arg, ...args] = process.argv.slice(2);
const target = action === 'query' ? args[args.indexOf('--path') + 1] : arg;
const name = process.env.CODEGRAPH_DIR || '.codegraph';
let data = path.join(target, name);
if (action === 'init') {
  fs.mkdirSync(data, {recursive:true});
  fs.writeFileSync(path.join(data, 'codegraph.db'), 'index fixture');
  fs.writeFileSync(path.join(data, '.gitignore'), args.includes('--local-only') ? '*\\n' : '*\\n!.gitignore\\n');
} else {
  if (!fs.existsSync(path.join(data, 'codegraph.db'))) data = path.join(path.dirname(target), name);
  if (action === 'sync') fs.writeFileSync(path.join(data, 'last-sync'), 'touched');
}
console.log(data);`);
			const linked = fixture_linked_checkout(dir);
			const main_index = join(dir, ".codegraph");
			mkdirSync(main_index);
			fixture_db(join(main_index, "codegraph.db"));
			const fresh = await run_codegraph(
				["query", "symbol", "--path", "-linked"],
				dir,
			);
			expect(fresh.stdout_head).toMatch(/init/i);
			const own_index = (
				await run_codegraph(["init", linked], dir)
			).stdout_head.trim();
			expect(own_index.startsWith(`${linked}/.codegraph-worktree-`)).toBe(true);
			const sync = await run_codegraph(["sync"], linked);
			const query = await run_codegraph(
				["query", "symbol", "--path", linked],
				dir,
			);
			expect([sync.stdout_head.trim(), query.stdout_head.trim()]).toEqual([
				own_index,
				own_index,
			]);
			expect(readFileSync(join(own_index, "last-sync"), "utf8")).toBe(
				"touched",
			);
			expect(existsSync(join(main_index, "last-sync"))).toBe(false);
			expect(fixture_git(dir, "-C", linked, "status", "--porcelain")).toBe("");

			const ancestor_alias = join(dir, basename(own_index));
			mkdirSync(ancestor_alias);
			writeFileSync(join(ancestor_alias, "codegraph.db"), "ancestor decoy");
			const ambiguous = await run_codegraph(["sync"], linked);
			expect(ambiguous.stdout_head).toMatch(/cannot isolate.*outside/i);
			expect(existsSync(join(ancestor_alias, "last-sync"))).toBe(false);
			rmSync(ancestor_alias, { recursive: true });

			unlinkSync(join(own_index, "codegraph.db"));
			linkSync(
				join(main_index, "codegraph.db"),
				join(own_index, "codegraph.db"),
			);
			unlinkSync(join(own_index, "last-sync"));
			const aliased = await run_codegraph(["sync"], linked);
			expect(aliased.stdout_head).toMatch(/non-local file.*codegraph\.db/i);
			expect(existsSync(join(own_index, "last-sync"))).toBe(false);
		}, 10000);

		test("given a worktree with an existing local index: should reuse its database without init or parent fallback", async () => {
			const dir = fake_cli(`const fs=require('node:fs');
const path=require('node:path');
let root=path.resolve(process.argv[3]);
const name=process.env.CODEGRAPH_DIR || '.codegraph';
const real=fs.realpathSync(root);
fs.writeFileSync('chosen-root', root);
if (process.env.PLANT_MISSING_DB) fs.renameSync(path.join(real,name,'codegraph.db'),path.join(real,name,'parked.db'));
while (!fs.existsSync(path.join(root,name,'codegraph.db'))) {
  if (path.dirname(root)===root) { console.error('not initialized'); process.exit(1); }
  root=path.dirname(root);
}
if(process.argv[2] !== 'sync') throw Error('unexpected index rebuild');
fs.writeFileSync(path.join(root,name,'last-sync'),'touched');
const shown=path.join(root,name);
process.stdout.write(shown.slice(0, 15));
setTimeout(()=>console.log(shown.slice(15)), 30);`);
			vi.stubEnv("TMPDIR", dirname(dir));
			const linked = fixture_linked_checkout(dir);
			const main = join(dir, ".codegraph");
			const own = join(linked, ".codegraph");
			mkdirSync(main);
			mkdirSync(own);
			fixture_db(join(main, "codegraph.db"));
			fixture_db(join(own, "codegraph.db"));
			const ino = statSync(join(own, "codegraph.db")).ino;
			const indexed = await run_codegraph(["sync", linked], dir);
			expect(indexed.stdout_head.trim()).toBe(own);
			expect(readFileSync(indexed.temp_file_path, "utf8").trim()).toBe(own);
			const chosen = readFileSync(join(dir, "chosen-root"), "utf8");
			expect(chosen).not.toBe(linked);
			expect(basename(chosen)).toBe(basename(linked));
			expect(existsSync(dirname(chosen))).toBe(false);
			expect(statSync(join(own, "codegraph.db")).ino).toBe(ino);
			vi.stubEnv("PLANT_MISSING_DB", "yes");
			const failure = await run_codegraph(["sync", linked], dir);
			expect(failure.exit_code).not.toBe(0);
			expect(existsSync(join(main, "last-sync"))).toBe(false);
		});

		test("given a legacy data directory pointing at the main index: should refuse before spawning", async () => {
			const dir = fake_cli(
				"require('node:fs').writeFileSync('unsafe-spawn', '')",
			);
			const linked = fixture_linked_checkout(dir);
			const main = join(dir, ".codegraph");
			mkdirSync(main);
			fixture_db(join(main, "codegraph.db"));
			symlinkSync(main, join(linked, ".codegraph"), "dir");
			const result = await run_codegraph(["sync", linked], dir);
			expect(result.stdout_head).toMatch(/not a local directory/i);
			expect(existsSync(join(dir, "unsafe-spawn"))).toBe(false);
		});

		test("given an ordinary nested checkout in an uninitialized worktree: should not use the main index", async () => {
			const dir = fake_cli(
				"require('node:fs').writeFileSync('unsafe-spawn', '')",
			);
			const linked = fixture_linked_checkout(dir);
			const main = join(dir, ".codegraph");
			mkdirSync(main);
			fixture_db(join(main, "codegraph.db"));
			const nested = join(linked, "vendor");
			fixture_git(dir, "init", nested);
			const result = await run_codegraph(["sync", nested], dir);
			expect(result.stdout_head).toMatch(/not initialized in linked worktree/i);
			expect(existsSync(join(dir, "unsafe-spawn"))).toBe(false);
		});

		test("given a nested checkout with its own index: should keep using that index", async () => {
			const dir = fake_cli(
				"console.log(process.argv[process.argv.indexOf('--path') + 1])",
			);
			vi.stubEnv("TMPDIR", dirname(dir));
			const linked = fixture_linked_checkout(dir);
			const nested = join(linked, "vendor");
			fixture_git(dir, "init", nested);
			for (const root of [dir, linked, nested]) {
				mkdirSync(join(root, ".codegraph"));
				fixture_db(join(root, ".codegraph", "codegraph.db"));
			}
			const result = await run_codegraph(
				["query", "symbol", "--path", nested],
				dir,
			);
			expect(result.stdout_head.trim()).toBe(nested);
		}, 10000);
	},
);
