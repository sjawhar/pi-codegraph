import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import { install_test_cli } from "../test/guarded_cli_fixture";
import { linked_checkout } from "../test/shared_index_fixture";
import { cli_command } from "./cli_command";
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

function fake_cli(script: string, guarded = true): string {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-contention-"));
	fixture = dir;
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
	vi.stubEnv("TMPDIR", dir);
	const launcher = install_test_cli(join(dir, "bundle"), script, guarded);
	vi.stubEnv(
		"PATH",
		`${dirname(launcher)}${delimiter}${process.env.PATH ?? ""}`,
	);
	return dir;
}

function mise_shim(dir: string) {
	const shims = join(dir, "shims");
	mkdirSync(shims);
	const mise = join(dir, "mise");
	writeFileSync(
		mise,
		`#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "env" && process.argv[3] === "--json") {
  console.log(fs.readFileSync("selected-env", "utf8"));
  process.exit(0);
}
if (process.argv[2] !== "which" || process.argv[3] !== "codegraph") process.exit(43);
const path = fs.readFileSync("selected-cli", "utf8");
if (path.length === 0) process.exit(44);
console.log(path);
`,
		{ mode: 0o700 },
	);
	const shim = join(shims, "codegraph");
	symlinkSync(mise, shim);
	vi.stubEnv("PATH", `${shims}${delimiter}${process.env.PATH ?? ""}`);
	const selection = join(dir, "selected-cli");
	writeFileSync(selection, join(dir, "bundle", "bin", "codegraph"));
	writeFileSync(join(dir, "selected-env"), "{}");
	return { shim, selection };
}

function fixture_db(path: string, schema = "nodes") {
	const db = new DatabaseSync(path);
	db.exec(`CREATE TABLE ${schema}(n INTEGER)`);
	db.close();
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
		// Retirement holds each lock of the contract alone: any one of them must leave the schema unknown.
		test.each([
			{ database: "regular file", symlink: false, lock: "sidecar" },
			{ database: "symlink target", symlink: true, lock: "sidecar" },
			{ database: "regular file", symlink: false, lock: "index directory" },
			{ database: "symlink target", symlink: true, lock: "index directory" },
			{ database: "regular file", symlink: false, lock: "database inode" },
			{ database: "symlink target", symlink: true, lock: "database inode" },
			{
				database: "stock index",
				symlink: false,
				lock: "index directory",
				guarded: false,
			},
			{
				database: "stock index",
				symlink: false,
				lock: "sidecar",
				guarded: false,
			},
			{
				database: "stock index",
				symlink: false,
				lock: "database inode",
				guarded: false,
			},
			{
				database: "stock index",
				symlink: false,
				lock: "mutation sidecar",
				guarded: false,
			},
		])("given retirement holds only the $lock of a nested database at its $database: should leave its schema unknown until the lock is released", async ({
			symlink,
			lock,
			guarded,
		}) => {
			const dir = fake_cli(CLI, guarded);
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
			const sidecar =
				lock === "mutation sidecar"
					? ".mutation"
					: lock === "sidecar"
						? ".flock"
						: undefined;
			const fd = sidecar
				? openSync(`${physical_db}${sidecar}`, "a")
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

		test.each([
			{ extension: "missing" },
			{ extension: "unloadable" },
		])("given a $extension guarded extension and a schemaless child: should clear the initialized parent lock", async ({
			extension,
		}) => {
			const dir = fake_cli(CLI, false);
			if (extension === "unloadable") {
				writeFileSync(
					join(dir, "bundle", "lib", "dist", "db", "codegraph-fts-scorer.so"),
					"not a loadable extension",
				);
			}
			const nested = join(dir, "nested");
			mkdirSync(join(nested, ".codegraph"), { recursive: true });
			fixture_db(join(nested, ".codegraph", "codegraph.db"), "other");
			mkdirSync(join(dir, ".codegraph"));
			fixture_db(join(dir, ".codegraph", "codegraph.db"));
			const lock = join(dir, ".codegraph", "codegraph.lock");
			writeFileSync(lock, "2147483647");
			utimesSync(lock, 1, 1);
			const result = await run_codegraph(["unlock", nested], dir);
			expect({
				exit: result.exit_code,
				message: result.stdout_head,
				lock_exists: existsSync(lock),
			}).toEqual({
				exit: 0,
				message: expect.stringMatching(/removed stale lock/i),
				lock_exists: false,
			});
		});

		test("given a mise shim: should probe with the installed CLI and resolve its path afresh", async () => {
			const dir = fake_cli(CLI);
			const bundle = join(dir, "bundle", "bin", "codegraph");
			const second = install_test_cli(join(dir, "second"), "");
			const { shim, selection } = mise_shim(dir);
			const nested = join(dir, "nested");
			const inner_index = join(nested, ".codegraph");
			const outer_index = join(dir, ".codegraph");
			mkdirSync(inner_index, { recursive: true });
			mkdirSync(outer_index);
			fixture_db(join(inner_index, "codegraph.db"), "other");
			fixture_db(join(outer_index, "codegraph.db"));
			const signal = new AbortController().signal;
			expect(
				(await prepare_index_target(["unlock", nested], dir, signal)).directory,
			).toBe(outer_index);
			expect(
				(await cli_command([], dir, process.env, signal)).resolved_path,
			).toBe(bundle);
			writeFileSync(selection, second);
			expect(
				(await cli_command([], dir, process.env, signal)).resolved_path,
			).toBe(second);
			writeFileSync(selection, "");
			expect((await cli_command([], dir, process.env, signal)).executable).toBe(
				shim,
			);
		});

		test.each([
			{ change: "selection" },
			{ change: "target symlink" },
		])("given a change to mise's $change after a stock readiness check: should run the action with the CLI that answered the check", async ({
			change,
		}) => {
			const primary = `
if (process.argv[2] === "status") {
  require("node:fs").renameSync("next-cli", ${JSON.stringify(change === "selection" ? "selected-cli" : "selected-link")});
  console.log(JSON.stringify({ initialized: true }));
} else console.log("answer from the original CLI");
`;
			const dir = fake_cli(primary);
			const alternate = install_test_cli(
				join(dir, "alternate"),
				'console.log("answer from the alternate CLI");',
			);
			// A symlink to these launchers can execute the selected script from any directory.
			writeFileSync(
				join(dir, "bundle", "bin", "codegraph"),
				`#!${process.execPath}\n${primary}`,
			);
			writeFileSync(
				alternate,
				`#!${process.execPath}\nconsole.log("answer from the alternate CLI");`,
			);
			const { selection } = mise_shim(dir);
			if (change === "selection") {
				writeFileSync(join(dir, "next-cli"), alternate);
			} else {
				const selected_link = join(dir, "selected-link");
				symlinkSync(join(dir, "bundle", "bin", "codegraph"), selected_link);
				writeFileSync(selection, selected_link);
				symlinkSync(alternate, join(dir, "next-cli"));
			}
			vi.stubEnv("CODEGRAPH_SHARED_CONFIG", join(dir, "shared.json"));
			const result = await run_codegraph(
				["query", "symbol", "--path", dir],
				dir,
			);
			expect(result.stdout_head.trim()).toBe("answer from the original CLI");
		});

		test("given a mise shim with checkout environment variables: should pass them to the selected CLI", async () => {
			const dir = fake_cli(
				'console.log(process.env.CODEGRAPH_DIR ?? "missing directory");',
			);
			mise_shim(dir);
			writeFileSync(
				join(dir, "selected-env"),
				JSON.stringify({ CODEGRAPH_DIR: "nested-index" }),
			);
			const result = await run_codegraph(
				["query", "symbol", "--path", dir],
				dir,
			);
			expect(result.stdout_head.trim()).toBe("nested-index");
		});

		test.each([
			{ runtime: "missing from PATH" },
			{ runtime: "without SQLite" },
		])("given the CLI's Node is $runtime: should still use SQLite to select the initialized parent", async ({
			runtime,
		}) => {
			const dir = fake_cli(CLI, false);
			if (runtime === "missing from PATH") {
				const flock = spawnSync("sh", ["-c", "command -v flock"], {
					encoding: "utf8",
				});
				expect(flock.status, flock.stderr).toBe(0);
				symlinkSync(flock.stdout.trim(), join(dir, "flock"));
				writeFileSync(join(dir, "codegraph"), "#!/bin/sh\nexit 0\n", {
					mode: 0o700,
				});
				vi.stubEnv("PATH", dir);
			} else {
				const node = join(dir, "bundle", "node");
				unlinkSync(node);
				writeFileSync(
					node,
					`#!/bin/sh\nexec "${process.execPath}" --no-experimental-sqlite "$@"\n`,
					{ mode: 0o700 },
				);
			}
			const nested = join(dir, "nested");
			const parent_index = join(dir, ".codegraph");
			mkdirSync(join(nested, ".codegraph"), { recursive: true });
			mkdirSync(parent_index);
			fixture_db(join(nested, ".codegraph", "codegraph.db"), "other");
			fixture_db(join(parent_index, "codegraph.db"));
			const signal = new AbortController().signal;
			expect(
				(await prepare_index_target(["unlock", nested], dir, signal)).directory,
			).toBe(parent_index);
		});

		test("given a nearer pending retirement with no main database: should leave the initialized ancestor lock in place", async () => {
			const dir = fake_cli(CLI);
			const nested = join(dir, "nested");
			const inner_index = join(nested, ".codegraph");
			const parent_index = join(dir, ".codegraph");
			mkdirSync(inner_index, { recursive: true });
			mkdirSync(parent_index);
			writeFileSync(join(inner_index, "codegraph.db.retirement"), "");
			fixture_db(join(parent_index, "codegraph.db"));
			const lock = join(parent_index, "codegraph.lock");
			writeFileSync(lock, "2147483647");
			utimesSync(lock, 1, 1);
			const result = await run_codegraph(["unlock", nested], dir);
			expect(result.exit_code).toBe(0);
			expect(existsSync(lock)).toBe(true);
		});

		test("given a stock linked-worktree alias: should add its index directory to the resolved CLI environment", async () => {
			const dir = fake_cli(`
if (process.argv[2] === "status") console.log(JSON.stringify({ initialized: true }));
else console.log(JSON.stringify({ index: process.env.CODEGRAPH_DIR, no_color: process.env.NO_COLOR }));
`);
			const root = join(dir, "worktree");
			linked_checkout(dir, root);
			mkdirSync(join(root, ".codegraph"));
			fixture_db(join(root, ".codegraph", "codegraph.db"));
			vi.stubEnv("CODEGRAPH_SHARED_CONFIG", join(dir, "shared.json"));
			vi.stubEnv("NO_COLOR", undefined);
			const result = await run_codegraph(
				["query", "symbol", "--path", root],
				dir,
			);
			expect(JSON.parse(result.stdout_head)).toEqual({
				index: ".codegraph",
				no_color: "1",
			});
		});
	},
);

describe("prepare_index_target()", () => {
	test.each([
		"darwin",
		"win32",
	])("given a nested database without a nodes table on %s: should select the initialized parent", async (platform) => {
		const dir = mkdtempSync(join(tmpdir(), "codegraph-schema-"));
		fixture = dir;
		vi.stubEnv("CODEGRAPH_DIR", undefined);
		const nested = join(dir, "nested");
		const inner_index = join(nested, ".codegraph");
		const outer_index = join(dir, ".codegraph");
		mkdirSync(inner_index, { recursive: true });
		mkdirSync(outer_index);
		fixture_db(join(inner_index, "codegraph.db"), "other");
		fixture_db(join(outer_index, "codegraph.db"));

		const original = process.platform;
		Object.defineProperty(process, "platform", { value: platform });
		try {
			const target = await prepare_index_target(
				["unlock", nested],
				dir,
				new AbortController().signal,
			);
			expect(target.directory).toBe(outer_index);
		} finally {
			Object.defineProperty(process, "platform", { value: original });
		}
	});
});
