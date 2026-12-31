import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { install_test_cli } from "../test/guarded_cli_fixture";
import { run_codegraph } from "./run";
import {
	fixture_db,
	fixture_git,
	fixture_linked_checkout,
} from "./test_fixtures";

let fixture: string | undefined;
afterEach(() => {
	vi.unstubAllEnvs();
	if (fixture !== undefined) {
		rmSync(fixture, { recursive: true, force: true });
		fixture = undefined;
	}
});

// Each row starts git and a fake CLI several times. On a loaded pod each
// start can take seconds, so the default 30 s limit stopped rows that had not
// hung; the limit only stops a hung row.
const ROW_LIMIT_MS = 60_000;

function fake_cli(script: string): string {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-worktree-"));
	fixture = dir;
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("TMPDIR", dir);
	const launcher = install_test_cli(
		join(dir, "bundle"),
		script,
		process.platform === "linux",
	);
	vi.stubEnv(
		"PATH",
		`${dirname(launcher)}${delimiter}${process.env.PATH ?? ""}`,
	);
	return dir;
}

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
			// The init is a full build: any note from the build gate (as where
			// flock(1) is missing) comes before the CLI's own output.
			const init = await run_codegraph(["init", linked], dir);
			const own_index = init.stdout_head.trim().split("\n").at(-1) ?? "";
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
		});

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
		});
	},
	ROW_LIMIT_MS,
);
