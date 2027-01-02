import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { run_with_base } from "./base_index";
import { BUILD_GATE } from "./build_gate";
import {
	fixture_db,
	fixture_git,
	fixture_linked_checkout,
} from "./test_fixtures";
import { cgroup_fixture, fake_cli, GIB, level, reset_gate } from "./test_gate";

afterEach(reset_gate);

// Each row starts git and stub CLIs several times; on a loaded pod each start
// can take seconds. The limit stops a hung row, it does not time one.
const ROW_LIMIT_MS = 60_000;

// The image's launcher as the tool sees it: `init` of a listed checkout
// installs the base into CODEGRAPH_DIR (or .codegraph), or exits with the
// state's code and builds nothing. Every other command answers at once.
const CODEGRAPH = `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.BUILD_LOG, JSON.stringify({ tool: 'codegraph', args, dir: process.env.CODEGRAPH_DIR ?? null }) + '\\n');
if (args[0] === 'init') {
  const code = Number(process.env.STUB_INIT_EXIT || 0);
  if (code) {
    console.error('CodeGraph base: state ' + code + ' for github.com/fixture/repo (engine 0123456789ab); no local full build runs (INFRA-6812)');
    process.exit(code);
  }
  const data = path.join(args[1], process.env.CODEGRAPH_DIR || '.codegraph');
  fs.mkdirSync(data, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(data, 'codegraph.db'));
  db.exec('CREATE TABLE IF NOT EXISTS nodes(n INTEGER)');
  db.close();
  console.log('init done');
} else {
  console.log(args[0] + ' answered');
}`;

// codegraph-base classify: exits STUB_CLASSIFY_EXIT, 0 (listed) by default.
const CODEGRAPH_BASE = `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.BUILD_LOG, JSON.stringify({ tool: 'codegraph-base', args, dir: process.env.CODEGRAPH_DIR ?? null }) + '\\n');
process.exit(Number(process.env.STUB_CLASSIFY_EXIT || 0));`;

type Call = {
	readonly tool: string;
	readonly args: readonly string[];
	readonly dir: string | null;
};

/** Stub `codegraph` and, unless `base` is false, `codegraph-base` first on PATH. */
function tools(base = true) {
	const dir = realpathSync(fake_cli(CODEGRAPH));
	if (base)
		writeFileSync(
			join(dir, "codegraph-base"),
			`#!${process.execPath}\n${CODEGRAPH_BASE}`,
			{ mode: 0o700 },
		);
	return dir;
}

/** The stubs' calls so far, in order. */
function calls(dir: string): Call[] {
	let text = "";
	try {
		text = readFileSync(join(dir, "builds.jsonl"), "utf8").trim();
	} catch {}
	return text ? text.split("\n").map((line) => JSON.parse(line) as Call) : [];
}

/** A main clone with no index, and a subdirectory of it. */
function main_clone(dir: string) {
	const root = join(dir, "repo");
	mkdirSync(root, { recursive: true });
	fixture_git(root, "init", "--quiet");
	const sub = join(root, "src");
	mkdirSync(sub);
	return { root, sub };
}

/** A linked worktree with no index of its own, and the index name the tool gives it. */
function linked_worktree(dir: string) {
	mkdirSync(dir, { recursive: true });
	const linked = fixture_linked_checkout(dir);
	// The main clone's index is never the worktree's.
	mkdirSync(join(dir, ".codegraph"));
	fixture_db(join(dir, ".codegraph", "codegraph.db"));
	const real = realpathSync(linked);
	const name = `.codegraph-worktree-${createHash("sha256").update(real).digest("hex").slice(0, 24)}`;
	return { linked: real, name };
}

const query = (path?: string) =>
	path === undefined
		? ["query", "symbol"]
		: ["query", "symbol", "--path", path];

describe.skipIf(process.platform === "win32")(
	"run_with_base()",
	() => {
		test("given a listed main clone with no index: should install the base on the checkout root, then run the action", async () => {
			const dir = tools();
			const { root, sub } = main_clone(dir);
			const result = await run_with_base(query(), sub);
			expect({
				calls: calls(dir),
				exit_code: result.exit_code,
				answered: result.stdout_head.includes("query answered"),
				db: existsSync(join(root, ".codegraph", "codegraph.db")),
			}).toEqual({
				calls: [
					{ tool: "codegraph-base", args: ["classify", root], dir: null },
					{ tool: "codegraph", args: ["init", root], dir: null },
					{ tool: "codegraph", args: query(), dir: null },
				],
				exit_code: 0,
				answered: true,
				db: true,
			});
		});

		test("given a listed linked worktree with no index: should install the base into the worktree's own index directory", async () => {
			const dir = tools();
			const { linked, name } = linked_worktree(dir);
			const result = await run_with_base(query(linked), dir);
			expect({
				calls: calls(dir),
				exit_code: result.exit_code,
				db: existsSync(join(linked, name, "codegraph.db")),
			}).toEqual({
				calls: [
					{ tool: "codegraph-base", args: ["classify", linked], dir: name },
					{
						tool: "codegraph",
						args: ["init", linked, "--local-only"],
						dir: name,
					},
					{ tool: "codegraph", args: query(linked), dir: name },
				],
				exit_code: 0,
				db: true,
			});
		});

		test.each([
			[10, "unlisted"],
			[2, "a classify error"],
		])("given %s (%s) from classify in a main clone: should run the action as before, without init", async (code) => {
			const dir = tools();
			const { root } = main_clone(dir);
			process.env.STUB_CLASSIFY_EXIT = String(code);
			try {
				const result = await run_with_base(query(), root);
				expect({ calls: calls(dir), exit_code: result.exit_code }).toEqual({
					calls: [
						{ tool: "codegraph-base", args: ["classify", root], dir: null },
						{ tool: "codegraph", args: query(), dir: null },
					],
					exit_code: 0,
				});
			} finally {
				delete process.env.STUB_CLASSIFY_EXIT;
			}
		});

		test("given an unlisted linked worktree with no index: should answer as before, without init", async () => {
			const dir = tools();
			const { linked, name } = linked_worktree(dir);
			process.env.STUB_CLASSIFY_EXIT = "10";
			try {
				const result = await run_with_base(query(linked), dir);
				expect({
					calls: calls(dir),
					refused: /not initialized in linked worktree/i.test(
						result.stdout_head,
					),
				}).toEqual({
					calls: [
						{ tool: "codegraph-base", args: ["classify", linked], dir: name },
					],
					refused: true,
				});
			} finally {
				delete process.env.STUB_CLASSIFY_EXIT;
			}
		});

		test("given no codegraph-base on PATH: should run the action as before, without init", async () => {
			const dir = tools(false);
			const { root } = main_clone(dir);
			const { linked } = linked_worktree(join(dir, "other"));
			const main = await run_with_base(query(), root);
			const worktree = await run_with_base(query(linked), dir);
			expect({
				calls: calls(dir),
				main: main.exit_code,
				refused: /not initialized in linked worktree/i.test(
					worktree.stdout_head,
				),
			}).toEqual({
				calls: [{ tool: "codegraph", args: query(), dir: null }],
				main: 0,
				refused: true,
			});
		});

		test.each([
			[3, /base-missing/],
			[4, /disk-low/],
			[5, /check-failed/],
		])("given init exit %i: should return that state's guidance and run no action", async (code, state) => {
			const dir = tools();
			const { root } = main_clone(dir);
			process.env.STUB_INIT_EXIT = String(code);
			try {
				const result = await run_with_base(query(), root);
				expect({
					calls: calls(dir),
					exit_code: result.exit_code,
					guidance: state.test(result.stdout_head),
					no_full_build: result.stdout_head.includes(
						"no local full build runs",
					),
					db: existsSync(join(root, ".codegraph", "codegraph.db")),
				}).toEqual({
					calls: [
						{ tool: "codegraph-base", args: ["classify", root], dir: null },
						{ tool: "codegraph", args: ["init", root], dir: null },
					],
					exit_code: code,
					guidance: true,
					no_full_build: true,
					db: false,
				});
			} finally {
				delete process.env.STUB_INIT_EXIT;
			}
		});

		test("given checkouts that have an index: should never classify or init them", async () => {
			const dir = tools();
			const { root, sub } = main_clone(dir);
			mkdirSync(join(root, ".codegraph"));
			fixture_db(join(root, ".codegraph", "codegraph.db"));
			const { linked, name } = linked_worktree(join(dir, "other"));
			mkdirSync(join(linked, name));
			fixture_db(join(linked, name, "codegraph.db"));
			await run_with_base(query(), sub);
			await run_with_base(query(linked), dir);
			expect(calls(dir)).toEqual([
				{ tool: "codegraph", args: query(), dir: null },
				{ tool: "codegraph", args: query(linked), dir: name },
			]);
		});

		test("given init or unlock as the action: should run that action alone", async () => {
			const dir = tools();
			const { root } = main_clone(dir);
			const { root: other } = main_clone(join(dir, "other"));
			await run_with_base(["unlock", other], dir);
			await run_with_base(["init", root], dir);
			expect(calls(dir)).toEqual([
				{ tool: "codegraph", args: ["init", root], dir: null },
			]);
		});

		test("given a directory outside any checkout: should run the action as before, without classify", async () => {
			const dir = tools();
			const plain = join(dir, "plain");
			mkdirSync(plain);
			await run_with_base(query(), plain);
			expect(calls(dir)).toEqual([
				{ tool: "codegraph", args: query(), dir: null },
			]);
		});

		test("given no memory for a full build: should install the base without waiting for memory", async () => {
			const dir = tools();
			const { root } = main_clone(dir);
			BUILD_GATE.headroom_bytes = 5 * GIB;
			BUILD_GATE.poll_ms = 100;
			BUILD_GATE.wait_ms = 3000;
			cgroup_fixture(dir, { "": level(10 * GIB, 8 * GIB) });
			const result = await run_with_base(query(), root);
			expect({
				exit_code: result.exit_code,
				tools: calls(dir).map(({ tool, args }) => `${tool} ${args[0]}`),
			}).toEqual({
				exit_code: 0,
				tools: ["codegraph-base classify", "codegraph init", "codegraph query"],
			});
		});
	},
	ROW_LIMIT_MS,
);
