import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import { install_test_cli } from "../test/guarded_cli_fixture";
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
	const launcher = install_test_cli(join(dir, "bundle"), script);
	vi.stubEnv(
		"PATH",
		`${dirname(launcher)}${delimiter}${process.env.PATH ?? ""}`,
	);
	return dir;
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
