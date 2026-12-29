import { execFileSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	ExtensionAPI,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import register_codegraph_extension from "./index";

const GENERATION = "590bf9d6-e729-4c16-bdab-2a07b16922c6";
const PREVIOUS = "24ede697-388a-40c3-b815-2ba046de9520";
const ENGINE = "a".repeat(64);
const OVERLAY = `overlay-${ENGINE}.db`;
const ANSWER = "query result from the requested checkout";

const CLI = `
const fs = require('node:fs');
const path = require('node:path');
const [action, ...args] = process.argv.slice(2);
if (process.env.FIXTURE_REQUIRE_SHIM && path.basename(process.argv[1]) !== 'codegraph') process.exit(47);
const positional = ['status', 'init', 'index', 'sync', 'unlock'].includes(action);
const flag = args.indexOf('--path');
const requested = path.resolve((positional && !args[0]?.startsWith('-') ? args[0] : flag < 0 ? undefined : args[flag+1]) ?? '.');
let checkout = requested;
while (!fs.existsSync(path.join(checkout, '.git')) && path.dirname(checkout) !== checkout) {
  checkout = path.dirname(checkout);
}
const state_at = (dir) => {
  const file = path.join(dir, 'status.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
};
const checkout_state = state_at(checkout);
const root = checkout_state.mode === 'shared' ? checkout : requested;
const state_file = path.join(root, 'status.json');
const indexPath = path.join(root, process.env.CODEGRAPH_DIR ?? '.codegraph');
const state = state_at(root);
const mode = state.mode;
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([process.argv[1], action, ...args]) + '\\n');
if (action === 'status') {
  if (args.includes('--json') && state.probeExit) process.exit(state.probeExit);
  const status = { initialized: state.initialized ?? (mode === 'shared' && state.state === 'ready'), version: '1.6.4', projectPath: root, indexPath, lastIndexed: null };
  if (mode === 'shared') Object.assign(status, state);
  console.log(args.includes('--json') ? JSON.stringify(status) : (state.statusText ?? (mode ? 'Shared status: ' + state.state : 'Stock status')));
} else if (action === 'init' && mode === 'shared') {
  if (args[args.indexOf('--base') + 1] !== ${JSON.stringify(GENERATION)} || !args.includes('--base')) {
    console.error('base-missing: pick a generation with prepare');
    process.exit(1);
  }
  fs.writeFileSync(state_file, JSON.stringify({ ...state, state: 'ready', generation: ${JSON.stringify(GENERATION)} }));
  console.log('Overlay initialized');
} else if (mode === 'shared' && state.state !== 'ready') {
  console.error('✗ ' + state.state + ': overlay unavailable');
  process.exit(1);
} else if (action === 'init' || action === 'index' || action === 'sync') {
  console.log(mode ? 'Updated overlay' : 'Stock ' + action);
} else if (!mode && state.initialized === false) {
  console.error('✗ CodeGraph not initialized in ' + root + '. Run "codegraph init" first.');
  process.exit(1);
} else {
  console.log(${JSON.stringify(ANSWER)});
}
`;

let fixture: string | undefined;
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	if (fixture) rmSync(fixture, { recursive: true, force: true });
	fixture = undefined;
});

function register_tool() {
	let tool: ToolDefinition | undefined;
	register_codegraph_extension({
		on: () => undefined,
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
	} as unknown as ExtensionAPI);
	if (!tool) throw new Error("CodeGraph tool was not registered");
	return tool;
}

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-shared-test-"));
	fixture = dir;
	const root = join(dir, "nested checkout");
	const store = join(dir, "base store");
	const log = join(dir, "calls.jsonl");
	const cli = join(dir, "codegraph");
	const installed = join(dir, "codegraph-fork");
	mkdirSync(root);
	mkdirSync(store);
	writeFileSync(log, "");
	writeFileSync(installed, `#!${process.execPath}\n${CLI}`, { mode: 0o700 });
	symlinkSync(installed, cli);
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("CODEGRAPH_SHARED_CONFIG", join(store, "shared.json"));
	vi.stubEnv("FIXTURE_LOG", log);
	vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
	vi.stubEnv("TMPDIR", dir);
	const prepare_result = (exit: number, output: string, stderr = "") => {
		writeFileSync(
			join(dir, "codegraph-bases"),
			`#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(process.argv.slice(1)) + '\\n');
console.log(${JSON.stringify(output)});
console.error(${JSON.stringify(stderr)});
process.exit(${exit});\n`,
			{ mode: 0o700 },
		);
	};
	prepare_result(
		0,
		JSON.stringify({
			generation: GENERATION,
			store: join(store, ENGINE),
			downloadedBytes: 12,
			seconds: 0.1,
		}),
	);
	const set_state = (state: object, checkout = root) => {
		writeFileSync(join(checkout, "status.json"), JSON.stringify(state));
	};
	const shared = (state: string, generation?: string, checkout = root) =>
		set_state(
			{
				mode: "shared",
				state,
				engine: ENGINE,
				generation: generation ?? null,
				repo: "github.com/example/project",
				store: join(store, ENGINE),
				differences: state === "ready" ? 0 : null,
			},
			checkout,
		);
	const tool = register_tool();
	const run = async (params: Record<string, unknown> = {}, checkout = root) => {
		const result = await tool.execute(
			"test",
			{ action: "search", query: "symbol", project_path: checkout, ...params },
			undefined,
			undefined,
			{} as Parameters<ToolDefinition["execute"]>[4],
		);
		const details = result.details;
		const item = result.content[0];
		return {
			text: item?.type === "text" ? item.text : "",
			exit:
				details && typeof details === "object" && "exit_code" in details
					? details.exit_code
					: undefined,
		};
	};
	const calls = () =>
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => (JSON.parse(line) as string[]).slice(1));
	return {
		calls,
		cli,
		dir,
		prepare_result,
		root,
		run,
		set_state,
		shared,
		store,
	};
}

function linked_checkout(dir: string, root: string) {
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: dir, stdio: "ignore" });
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
	git("worktree", "add", "--detach", root);
}

describe.skipIf(process.platform === "win32")(
	"CodeGraph tool execution",
	() => {
		test.each([
			{ state: "not-initialized", previous: undefined },
			{ state: "base-missing", previous: undefined },
			{ state: "base-missing", previous: PREVIOUS },
			{ state: "base-withdrawn", previous: PREVIOUS },
		])("given shared status $state on generation $previous: should initialize on the selected generation and answer", async ({
			state,
			previous,
		}) => {
			const ws = setup();
			const index = join(ws.dir, ".codegraph");
			mkdirSync(index);
			new DatabaseSync(join(index, "codegraph.db")).close();
			ws.shared(state, previous);
			const result = await ws.run();
			expect({ result, calls: ws.calls() }).toEqual({
				result: { text: ANSWER, exit: 0 },
				calls: [
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
					["init", ws.root, "--base", GENERATION],
					["query", "symbol", "--path", ws.root],
				],
			});
		});

		test("given a new linked checkout: should prepare and initialize its exact root", async () => {
			const ws = setup();
			linked_checkout(ws.dir, ws.root);
			ws.shared("not-initialized");
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			const init = ["init", ws.root, "--base", GENERATION];
			expect(ws.calls()).toContainEqual(init);
		});

		test("given a query from a subdirectory without a project path: should prepare the enclosing shared checkout", async () => {
			const ws = setup();
			execFileSync("git", ["init", "--quiet", ws.root]);
			const subdir = join(ws.root, "src");
			mkdirSync(subdir);
			ws.shared("not-initialized");
			vi.spyOn(process, "cwd").mockReturnValue(subdir);
			expect(await ws.run({ project_path: undefined })).toEqual({
				text: ANSWER,
				exit: 0,
			});
			expect(ws.calls()).toEqual([
				["status", ws.root, "--json"],
				["prepare", "--checkout", ws.root, "--store", ws.store],
				["init", ws.root, "--base", GENERATION],
				["query", "symbol", "--path", ws.root],
			]);
		});

		test("given a query from a nested unlisted git checkout: should keep it separate from the enclosing shared checkout", async () => {
			const ws = setup();
			ws.shared("not-initialized");
			execFileSync("git", ["init", "--quiet", ws.root]);
			const nested = join(ws.root, "vendor");
			execFileSync("git", ["init", "--quiet", nested]);
			ws.set_state({ initialized: false }, nested);
			vi.spyOn(process, "cwd").mockReturnValue(nested);
			expect(await ws.run({ project_path: undefined })).toMatchObject({
				exit: 1,
				text: expect.stringContaining("not initialized"),
			});
			expect(ws.calls()).toEqual([
				["status", nested, "--json"],
				["query", "symbol"],
			]);
		});

		test.each([
			{ state: "base-missing", code: 3 },
			{ state: "disk-low", code: 4 },
			{ state: "base-withdrawn", code: 3 },
		])("given $state and a prepare refusal: should return guidance before any build", async ({
			state,
			code,
		}) => {
			const ws = setup();
			ws.shared(state, state === "base-withdrawn" ? PREVIOUS : undefined);
			ws.prepare_result(code, "", "fixture preparation refused");
			const result = await ws.run({ action: "index", force: true });
			expect([result.exit, result.text.split(":", 1)[0]]).toEqual([0, state]);
			expect(ws.calls()).toEqual([
				["status", ws.root, "--json"],
				["prepare", "--checkout", ws.root, "--store", ws.store],
			]);
		});

		test.each([
			0, 1,
		])("given prepare exit $0 without usable generation JSON: should refuse without invoking init or sync", async (exit) => {
			const ws = setup();
			ws.shared("base-missing");
			ws.prepare_result(
				exit,
				exit === 0 ? "{}" : "",
				"unlisted: the checkout left the source list",
			);
			const result = await ws.run({ action: "sync" });
			expect(result.exit).not.toBe(0);
			expect(ws.calls().map(([action]) => action)).toEqual([
				"status",
				"prepare",
			]);
		});

		test("given a query argument matching a write flag: should initialize without that flag", async () => {
			const ws = setup();
			ws.shared("not-initialized");
			await ws.run({ query: "--force" });
			expect(ws.calls().find(([action]) => action === "init")).toEqual([
				"init",
				ws.root,
				"--base",
				GENERATION,
			]);
		});

		test.each([
			"init",
			"index",
			"sync",
		])("given shared action %s with no overlay: should pass the selected generation to init", async (action) => {
			const ws = setup();
			ws.shared("not-initialized");
			expect((await ws.run({ action })).exit).toBe(0);
			const init = ["init", ws.root, "--base", GENERATION];
			expect(ws.calls().slice(2)).toEqual([init]);
		});

		test("given ready checkouts: should cache each root for 60 seconds", async () => {
			const ws = setup();
			const other = join(ws.dir, "other");
			mkdirSync(other);
			ws.shared("ready", GENERATION);
			ws.shared("ready", GENERATION, other);
			vi.useFakeTimers({ toFake: ["Date", "performance"] });
			try {
				await ws.run();
				await ws.run({}, other);
				vi.advanceTimersByTime(59_999);
				await ws.run();
				vi.advanceTimersByTime(1);
				await ws.run();
			} finally {
				vi.useRealTimers();
			}
			expect(ws.calls().filter(([action]) => action !== "query")).toEqual([
				["status", ws.root, "--json"],
				["status", other, "--json"],
				["status", ws.root, "--json"],
			]);
		});

		test("given a cli symlink repointed to a new executable: should reread readiness", async () => {
			const ws = setup();
			vi.stubEnv("FIXTURE_REQUIRE_SHIM", "1");
			ws.shared("ready", PREVIOUS);
			await ws.run();
			const replacement = join(ws.dir, "codegraph-new");
			writeFileSync(replacement, `#!${process.execPath}\n${CLI}`, {
				mode: 0o700,
			});
			unlinkSync(ws.cli);
			symlinkSync(replacement, ws.cli);
			await ws.run();
			expect(ws.calls().map(([action]) => action)).toEqual([
				"status",
				"query",
				"status",
				"query",
			]);
		});

		test.each([
			"base-missing",
			"base-withdrawn",
		])("given cached ready status and a %s refusal: should recheck and recover before answering", async (state) => {
			const ws = setup();
			ws.shared("ready", PREVIOUS);
			await ws.run();
			ws.shared(state, PREVIOUS);
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			expect(ws.calls().map(([action]) => action)).toEqual([
				"status",
				"query",
				"query",
				"status",
				"prepare",
				"init",
				"query",
			]);
		});

		test.each([
			0, 1,
		])("given stock status probe exit %i: should preserve legacy status, query and init", async (probe_exit) => {
			const ws = setup();
			const status_text =
				"CodeGraph Status\n\nℹ Project: /checkout/disk-low:\n⚠ Not initialized";
			ws.set_state({
				initialized: false,
				statusText: status_text,
				probeExit: probe_exit,
			});
			expect(await ws.run({ action: "status" })).toEqual({
				text: status_text,
				exit: 0,
			});
			expect(await ws.run()).toMatchObject({
				exit: 1,
				text: expect.stringContaining("not initialized"),
			});
			expect(await ws.run({ action: "init" })).toEqual({
				text: "Stock init",
				exit: 0,
			});
			expect(ws.calls().filter((args) => !args.includes("--json"))).toEqual([
				["status", ws.root],
				["query", "symbol", "--path", ws.root],
				["init", ws.root],
			]);
		});

		test("given a stock index in a symlinked data directory: should clear its stale lock", async () => {
			const ws = setup();
			const index = join(ws.dir, "stock-index");
			mkdirSync(index);
			symlinkSync(index, join(ws.root, ".codegraph"), "dir");
			const db = new DatabaseSync(join(index, "codegraph.db"));
			db.exec("CREATE TABLE nodes (id INTEGER)");
			db.close();
			const lock = join(index, "codegraph.lock");
			writeFileSync(lock, "999999999");
			expect((await ws.run({ action: "unlock" })).exit).toBe(0);
			expect(existsSync(lock)).toBe(false);
		});

		test("given a ready linked checkout: should unlock its local overlay without preparing a base", async () => {
			const ws = setup();
			linked_checkout(ws.dir, ws.root);
			ws.shared("ready", GENERATION);
			const index = join(ws.root, ".codegraph");
			mkdirSync(index);
			const db = new DatabaseSync(join(index, OVERLAY));
			db.exec("CREATE TABLE nodes (id INTEGER)");
			db.close();
			const lock = join(index, "codegraph.lock");
			writeFileSync(lock, "999999999");
			expect((await ws.run({ action: "unlock" })).exit).toBe(0);
			expect({
				remains: existsSync(lock),
				prepare_started: ws.calls().some(([action]) => action === "prepare"),
			}).toEqual({ remains: false, prepare_started: false });
		});

		test.each([
			{ file: OVERLAY, kind: "hard link" },
			{ file: `${OVERLAY}-wal`, kind: "symlink" },
			{ file: `${OVERLAY}-shm`, kind: "symlink" },
		])("given a shared linked checkout with a $kind at $file: should refuse before touching the index", async ({
			file,
			kind,
		}) => {
			const ws = setup();
			linked_checkout(ws.dir, ws.root);
			ws.shared("ready", GENERATION);
			const index = join(ws.root, ".codegraph");
			mkdirSync(index);
			const ancestor = join(ws.dir, file);
			writeFileSync(ancestor, "outside the checkout");
			(kind === "hard link" ? linkSync : symlinkSync)(
				ancestor,
				join(index, file),
			);
			expect(await ws.run()).toMatchObject({
				exit: -1,
				text: expect.stringContaining(file),
			});
			expect(ws.calls()).toEqual([]);
		});
	},
);
