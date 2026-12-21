import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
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

async function during_sync(dir: string, run: (pid: number) => Promise<void>) {
	const index = join(dir, ".codegraph");
	mkdirSync(index);
	writeFileSync(join(index, "codegraph.db"), "index fixture");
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
  fs.writeFileSync(path.join(arg, '.codegraph', 'codegraph.lock'), String(process.pid));
  setTimeout(() => process.exit(0), 7000);
} else if (arg === 'idle') {
  setTimeout(() => console.log('eventual query result'), 3600);
} else if (arg === 'working') {
  const end = performance.now() + 2700;
  while (performance.now() < end) Math.sqrt(performance.now());
  console.log('query result');
} else if (action === 'unlock') {
  fs.unlinkSync(path.join(arg, '.codegraph', 'codegraph.lock'));
  console.log('removed stale lock');
} else {
  console.log('query result');
}`;

describe.skipIf(process.platform !== "linux")(
	"run_codegraph() contention",
	() => {
		test("given an idle reader and a live sync: should report the holder before the reader's normal exit", async () => {
			const dir = fake_cli(CLI);
			await during_sync(dir, async (pid) => {
				const start = performance.now();
				const result = await run_codegraph(["query", "idle"], dir);
				expect(result.stdout_head).toMatch(
					new RegExp(`index busy:.*PID ${pid}.*sync.*age [0-9.]+s`, "i"),
				);
				expect(performance.now() - start).toBeLessThan(3500);
				expect(
					readFileSync(join(dir, ".codegraph", "codegraph.lock"), "utf8"),
				).toBe(String(pid));
			});
		}, 8000);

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

		test("given a stale lock whose PID belongs to an unrelated live process: should allow unlock", async () => {
			const dir = fake_cli(CLI);
			mkdirSync(join(dir, ".codegraph"));
			const lock = join(dir, ".codegraph", "codegraph.lock");
			writeFileSync(join(dir, ".codegraph", "codegraph.db"), "index fixture");
			writeFileSync(lock, String(process.pid));
			const result = await run_codegraph(["unlock", dir], dir);
			expect(result.stdout_head).toContain("removed stale lock");
			expect(existsSync(lock)).toBe(false);
		});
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
			const linked = join(dir, "linked");
			const git = (...args: string[]) => {
				const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
				if (result.status !== 0) throw new Error(result.stderr);
				return result.stdout;
			};
			git("init");
			git(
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
			git("worktree", "add", "--detach", linked);
			const main_index = join(dir, ".codegraph");
			mkdirSync(main_index);
			writeFileSync(join(main_index, "codegraph.db"), "main index");
			const fresh = await run_codegraph(
				["query", "symbol", "--path", linked],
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
			expect(git("-C", linked, "status", "--porcelain")).toBe("");
		}, 10000);
	},
);
