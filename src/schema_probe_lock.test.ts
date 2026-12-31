import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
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
import { call_context } from "./call_context";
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
			const sidecar = lock === "sidecar" ? ".flock" : undefined;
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
				const context = await call_context(args, dir, process.env, signal);
				expect(
					(await prepare_index_target(args, context, signal)).directory,
				).toBe(inner_index);
			} finally {
				closeSync(fd);
			}
			const context = await call_context(args, dir, process.env, signal);
			expect(
				(await prepare_index_target(args, context, signal)).directory,
			).toBe(outer_index);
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
		])("given a $extension guarded extension and a schemaless child: should let stock unlock clear the initialized parent without opening SQLite in the adapter", async ({
			extension,
		}) => {
			const dir = fake_cli(
				`
const { unlinkSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const [action, nested] = process.argv.slice(2);
// Stock status can fail with a partial schema when native unlock still succeeds.
if (action !== "unlock") process.exit(1);
writeFileSync("native-unlock", nested);
unlinkSync(join(dirname(nested), ".codegraph", "codegraph.lock"));
console.log("Removed stale lock artifacts.");
`,
				false,
			);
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
			const stock_child_lock = join(nested, ".codegraph", "codegraph.lock");
			writeFileSync(stock_child_lock, "2147483647");
			utimesSync(stock_child_lock, 1, 1);
			const preload = join(dir, "record-sqlite.cjs");
			const opens = join(dir, "sqlite-opens");
			writeFileSync(opens, "");
			writeFileSync(
				preload,
				`
const { appendFileSync } = require("node:fs");
const sqlite = require("node:sqlite");
sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
	constructor(file, ...args) {
		if (file !== ":memory:") appendFileSync(${JSON.stringify(opens)}, String(file) + "\\n");
		super(file, ...args);
	}
};
require("node:module").syncBuiltinESMExports();
`,
			);
			vi.stubEnv("NODE_OPTIONS", `--require="${preload}"`);
			const result = await run_codegraph(["unlock", nested], dir);
			expect(readFileSync(opens, "utf8")).toBe("");
			expect({
				exit: result.exit_code,
				message: result.stdout_head,
				lock_exists: existsSync(lock),
			}).toEqual({
				exit: 0,
				message: expect.stringMatching(/removed stale lock/i),
				lock_exists: false,
			});
			expect(readFileSync(join(dir, "native-unlock"), "utf8")).toBe(nested);
			expect(existsSync(stock_child_lock)).toBe(true);
		});

		test("given a mise shim: should probe with the installed CLI and resolve its path afresh", async () => {
			const dir = fake_cli(CLI);
			const bundle = join(dir, "bundle", "bin", "codegraph");
			const second = install_test_cli(join(dir, "second"), "");
			const { selection } = mise_shim(dir);
			const nested = join(dir, "nested");
			const inner_index = join(nested, ".codegraph");
			const outer_index = join(dir, ".codegraph");
			mkdirSync(inner_index, { recursive: true });
			mkdirSync(outer_index);
			fixture_db(join(inner_index, "codegraph.db"), "other");
			fixture_db(join(outer_index, "codegraph.db"));
			const signal = new AbortController().signal;
			const args = ["unlock", nested];
			const context = () => call_context(args, dir, process.env, signal);
			expect(
				(await prepare_index_target(args, await context(), signal)).directory,
			).toBe(outer_index);
			expect((await context()).cli?.resolved_path).toBe(bundle);
			writeFileSync(selection, second);
			expect((await context()).cli?.resolved_path).toBe(second);
			// A shim whose tool mise cannot name runs nothing: never mise itself.
			writeFileSync(selection, "");
			await expect(context()).rejects.toThrow(
				`\`mise which codegraph\` failed`,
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

		test("given a CLI without a SQLite runtime: should select the index reported by its status", async () => {
			const dir = fake_cli(
				`
const [action, root, flag] = process.argv.slice(2);
if (action !== "status" || flag !== "--json") process.exit(1);
const { dirname, join } = require("node:path");
console.log(JSON.stringify({ initialized: true, indexPath: join(dirname(root), ".codegraph") }));
`,
				false,
			);
			const node = join(dir, "bundle", "node");
			unlinkSync(node);
			writeFileSync(
				node,
				`#!/bin/sh\nexec "${process.execPath}" --no-experimental-sqlite "$@"\n`,
				{ mode: 0o700 },
			);
			const nested = join(dir, "nested");
			const child = join(nested, ".codegraph");
			const parent = join(dir, ".codegraph");
			mkdirSync(child, { recursive: true });
			mkdirSync(parent);
			fixture_db(join(child, "codegraph.db"));
			fixture_db(join(parent, "codegraph.db"));
			const signal = new AbortController().signal;
			const args = ["unlock", nested];
			const context = await call_context(args, dir, process.env, signal);
			expect(
				(await prepare_index_target(args, context, signal)).directory,
			).toBe(parent);
		});

		test("given the stock CLI is replaced during a candidate status probe: should refuse the next probe without launching it", async () => {
			const dir = fake_cli(
				`
const { renameSync, writeFileSync } = require("node:fs");
if (process.argv[2] !== "status") process.exit(1);
writeFileSync("first-status", process.argv[3]);
renameSync("next-codegraph", "bundle/bin/codegraph");
console.log(JSON.stringify({ initialized: false }));
`,
				false,
			);
			const root = join(dir, "worktree");
			const nested = join(root, "nested");
			linked_checkout(dir, root);
			for (const checkout of [nested, root]) {
				const index = join(checkout, ".codegraph");
				mkdirSync(index, { recursive: true });
				fixture_db(join(index, "codegraph.db"));
			}
			writeFileSync(
				join(dir, "next-codegraph"),
				`#!/bin/sh\ntouch replacement-ran\n`,
				{ mode: 0o700 },
			);
			const args = ["unlock", nested];
			const signal = new AbortController().signal;
			const context = await call_context(args, dir, process.env, signal);
			const refusal = await prepare_index_target(args, context, signal).then(
				() => undefined,
				(error: unknown) => String(error),
			);
			expect(readFileSync(join(dir, "first-status"), "utf8")).toBe(nested);
			expect({
				refusal,
				replacement_ran: existsSync(join(dir, "replacement-ran")),
			}).toEqual({
				refusal: expect.stringContaining(
					`${join(dir, "bundle", "bin", "codegraph")} is no longer the executable this call began with`,
				),
				replacement_ran: false,
			});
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

		const args = ["unlock", nested];
		const signal = new AbortController().signal;
		const context = await call_context(args, dir, process.env, signal);
		const original = process.platform;
		Object.defineProperty(process, "platform", { value: platform });
		try {
			const target = await prepare_index_target(args, context, signal);
			expect(target.directory).toBe(outer_index);
		} finally {
			Object.defineProperty(process, "platform", { value: original });
		}
	});
});
