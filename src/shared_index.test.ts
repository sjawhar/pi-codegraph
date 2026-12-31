import { execFileSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	ANSWER,
	CLI,
	GENERATION,
	linked_checkout,
	OVERLAY,
	PREVIOUS,
	SHARED_STATUS,
	STOCK_READ_REFUSAL,
	setup,
} from "../test/shared_index_fixture";
import { call_context } from "./call_context";
import type { RunCli } from "./run";
import { run_with_shared_index } from "./shared_index";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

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
				text: expect.stringContaining(STOCK_READ_REFUSAL),
			});
			expect(ws.calls()).toEqual([
				["status", nested, "--json"],
				["query", "symbol"],
			]);
		});

		test.each([
			{ state: "not-initialized", code: 3, refusal: "base-missing" },
			{ state: "not-initialized", code: 4, refusal: "disk-low" },
			{ state: "base-withdrawn", code: 3, refusal: "base-withdrawn" },
		])("given $state and prepare exit $code: should report $refusal before any build", async ({
			state,
			code,
			refusal,
		}) => {
			const ws = setup();
			ws.shared(state, state === "base-withdrawn" ? PREVIOUS : undefined);
			ws.prepare_result(code, "", "fixture preparation refused");
			const result = await ws.run({ action: "index", force: true });
			expect([result.exit, result.text.startsWith(`${refusal}:`)]).toEqual([
				0,
				true,
			]);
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
			expect(result.exit).toBe(exit === 0 ? -1 : exit);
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

		test("given a cli symlink repointed to a new executable: should reread readiness with the new executable", async () => {
			const ws = setup();
			ws.shared("ready", PREVIOUS);
			await ws.run();
			const replacement = join(ws.dir, "codegraph-new");
			writeFileSync(replacement, `#!${process.execPath}\n${CLI}`, {
				mode: 0o700,
			});
			unlinkSync(ws.cli);
			symlinkSync(replacement, ws.cli);
			await ws.run();
			const runs = readFileSync(join(ws.dir, "calls.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => (JSON.parse(line) as string[]).slice(0, 2))
				.map(([program, action]) => `${basename(program ?? "")} ${action}`);
			expect(runs.join(", ")).toBe(
				"codegraph-fork status, codegraph-fork query, codegraph-new status, codegraph-new query",
			);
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
			{ outcome: "fails", probe: { probeExit: 71 } },
			{
				outcome: "reports stock readiness",
				probe: { probeStatus: { initialized: true } },
			},
			{
				outcome: "reports incomplete shared readiness",
				probe: { probeStatus: { mode: "shared", initialized: null } },
			},
		])("given a recognized withdrawal and a readiness recheck that $outcome: should keep the withdrawal guidance", async ({
			probe,
		}) => {
			const ws = setup();
			ws.shared("ready", PREVIOUS);
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			ws.set_state({ mode: "shared", state: "base-withdrawn", ...probe });
			const result = await ws.run();
			expect([result.exit, result.text.startsWith("base-withdrawn:")]).toEqual([
				0,
				true,
			]);
			expect(ws.calls().map(([action]) => action)).toEqual([
				"status",
				"query",
				"query",
				"status",
			]);
		});

		test.each([
			{ stage: "initial", actions: ["status"] },
			{ stage: "second", actions: ["status", "query", "status"] },
		])("given cancellation during the $stage readiness probe: should stop without running another action", async ({
			stage,
			actions,
		}) => {
			const ws = setup();
			const controller = new AbortController();
			const run = vi.fn<RunCli>();
			if (stage === "second") {
				run
					.mockResolvedValueOnce({
						stdout_head: JSON.stringify({
							initialized: true,
							mode: "shared",
							state: "ready",
							projectPath: ws.root,
						}),
						exit_code: 0,
						stderr: "",
						temp_file_path: "",
					})
					.mockResolvedValueOnce({
						stdout_head: "",
						exit_code: 1,
						stderr: "base-withdrawn: fixture withdrew the base",
						temp_file_path: "",
					});
			}
			run.mockImplementationOnce(async () => {
				controller.abort();
				return {
					stdout_head: "",
					exit_code: 71,
					stderr: "fixture readiness probe failed",
					temp_file_path: "",
				};
			});
			const args = ["query", "symbol", "--path", ws.root];
			const { signal } = controller;
			const context = await call_context(args, ws.root, process.env, signal);
			const result = await run_with_shared_index(run, args, context, signal);
			expect(result.exit_code).toBe(-1);
			expect(result.stdout_head).toMatch(/cancelled/i);
			expect(run.mock.calls.map(([args]) => args[0])).toEqual(actions);
		});

		test.each([
			{ location: "checkout root", relative: "." },
			{ location: "subdirectory", relative: "src" },
		])("given a failed probe at the $location of a linked worktree with an overlay: should preserve its error without starting init", async ({
			relative,
		}) => {
			const ws = setup();
			linked_checkout(ws.dir, ws.root);
			const target = join(ws.root, relative);
			mkdirSync(target, { recursive: true });
			const index = join(ws.root, ".codegraph");
			mkdirSync(index);
			writeFileSync(join(index, OVERLAY), "corrupt overlay");
			ws.set_state({ mode: "shared", state: "ready", probeExit: 71 });
			expect((await ws.run({ action: "init" }, target)).exit).toBe(71);
			expect(ws.calls()).toEqual([["status", target, "--json"]]);
		});

		test("given a failed probe in a nested Git checkout: should ignore the enclosing checkout's overlay", async () => {
			const ws = setup();
			execFileSync("git", ["init", "--quiet", ws.root]);
			const index = join(ws.root, ".codegraph");
			mkdirSync(index);
			writeFileSync(join(index, OVERLAY), "enclosing overlay");
			const nested = join(ws.root, "vendor");
			execFileSync("git", ["init", "--quiet", nested]);
			ws.set_state({ initialized: true, probeExit: 71 }, nested);
			expect(await ws.run({}, nested)).toEqual({ text: ANSWER, exit: 0 });
			expect(ws.calls()).toEqual([
				["status", nested, "--json"],
				["query", "symbol", "--path", nested],
			]);
		});

		test("given incomplete shared status: should refuse before executing the action", async () => {
			const ws = setup();
			ws.set_state({ mode: "shared", state: "ready", initialized: null });
			expect((await ws.run()).exit).toBe(-1);
			expect(ws.calls()).toEqual([["status", ws.root, "--json"]]);
		});

		test.each([
			"⚠",
			"[!]",
		])("given cached readiness and a %s status warning: should prepare and initialize again", async (warning) => {
			const ws = setup();
			ws.shared("ready", PREVIOUS);
			await ws.run();
			ws.set_state({
				mode: "shared",
				state: "base-missing",
				statusText: `${warning} base-missing: overlay unavailable`,
			});
			expect(await ws.run({ action: "status" })).toEqual({
				text: SHARED_STATUS,
				exit: 0,
			});
			expect(ws.calls().map(([action]) => action)).toEqual([
				"status",
				"query",
				"status",
				"status",
				"prepare",
				"init",
				"status",
			]);
		});

		test("given a completed shared status with a refusal-like path: should keep the original status", async () => {
			const ws = setup();
			const status_text = "CodeGraph Status\n\nℹ Project: /checkout/disk-low:";
			ws.set_state({ mode: "shared", state: "ready", statusText: status_text });
			expect(await ws.run({ action: "status" })).toEqual({
				text: status_text,
				exit: 0,
			});
			expect(ws.calls()).toEqual([
				["status", ws.root, "--json"],
				["status", ws.root],
			]);
		});

		test.each([
			{ readiness: "is available", probe_exit: 0 },
			{ readiness: "is unavailable", probe_exit: 1 },
		])("given a stock checkout whose readiness $readiness: should preserve stock status, query and init", async ({
			probe_exit,
		}) => {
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
				text: expect.stringContaining(STOCK_READ_REFUSAL),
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
			// Stock 1.6.4 reports the index as initialized through the symlink.
			ws.set_state({ initialized: true });
			const lock = join(index, "codegraph.lock");
			writeFileSync(lock, "999999999");
			expect((await ws.run({ action: "unlock" })).exit).toBe(0);
			expect(existsSync(lock)).toBe(false);
		});

		test.each([
			{ location: "checkout root", relative: "." },
			{ location: "subdirectory", relative: "src" },
		])("given unlock from the $location of a linked worktree: should clear the overlay lock without preparing a base", async ({
			relative,
		}) => {
			const ws = setup();
			linked_checkout(ws.dir, ws.root);
			const target = join(ws.root, relative);
			mkdirSync(target, { recursive: true });
			ws.shared("ready", GENERATION);
			const index = join(ws.root, ".codegraph");
			mkdirSync(index);
			const db = new DatabaseSync(join(index, OVERLAY));
			db.exec("CREATE TABLE nodes (id INTEGER)");
			db.close();
			const lock = join(index, "codegraph.lock");
			writeFileSync(lock, "999999999");
			expect((await ws.run({ action: "unlock" }, target)).exit).toBe(0);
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
