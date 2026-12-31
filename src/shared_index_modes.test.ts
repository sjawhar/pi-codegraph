import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import { install_test_cli } from "../test/guarded_cli_fixture";
import {
	ANSWER,
	CLI,
	GENERATION,
	linked_checkout,
	PREVIOUS,
	retirement_marker,
	setup,
} from "../test/shared_index_fixture";
import { run_codegraph } from "./run";

afterEach(() => {
	vi.unstubAllEnvs();
});

// The worktree index's isolated root: a temporary link to the checkout.
const ALIAS = expect.stringMatching(
	/pi-codegraph-root-[^/]+\/nested checkout$/,
);

describe.skipIf(process.platform === "win32")(
	"CodeGraph tool execution",
	() => {
		test.each([
			{
				state: "not-initialized",
				previous: undefined,
				options: { action: "sync", quiet: true },
				flags: [],
			},
			{
				state: "base-withdrawn",
				previous: PREVIOUS,
				options: { action: "index", force: true, quiet: true, verbose: true },
				flags: ["-f", "-v"],
			},
		])("given shared status $state and a quiet $options.action: should initialize quietly with only the options init defines", async ({
			state,
			previous,
			options,
			flags,
		}) => {
			const ws = setup();
			ws.shared(state, previous);
			expect(await ws.run(options)).toEqual({ text: "", exit: 0 });
			expect(ws.calls()).toEqual([
				["status", ws.root, "--json"],
				["prepare", "--checkout", ws.root, "--store", ws.store],
				["init", ws.root, "--base", GENERATION, ...flags],
			]);
		});

		test.each([
			{ kind: "read", args: ["query", "symbol"], failure: "Search failed" },
			{ kind: "write", args: ["sync"], failure: "Failed to sync" },
		])("given local status for an unknown legacy state and a $kind action: should return the CLI result for the original arguments", async ({
			args,
			failure,
		}) => {
			const ws = setup();
			const index = join(ws.root, ".codegraph");
			mkdirSync(index);
			writeFileSync(join(index, "codegraph.db.retirement"), "");
			const result = await run_codegraph(args, ws.root, ws.signal);
			expect({ result, calls: ws.calls() }).toEqual({
				result: {
					stdout_head: "",
					stderr: `✗ ${failure}: Legacy CodeGraph database state is unknown at ${join(index, "codegraph.db")}: retirement rollback is incomplete\n`,
					exit_code: 1,
					temp_file_path: expect.any(String),
				},
				calls: [["status", ws.root, "--json"], args],
			});
		});

		test("given status in an unrecognized mode: should refuse before executing the action", async () => {
			const ws = setup();
			ws.set_state({
				probeStatus: {
					initialized: false,
					version: "1.6.4",
					projectPath: ws.root,
					indexPath: join(ws.root, ".codegraph"),
					lastIndexed: null,
					mode: "other",
					state: "unknown",
				},
			});
			expect(await ws.run()).toEqual({
				text: "CodeGraph status --json did not report index readiness.",
				exit: -1,
			});
			expect(ws.calls()).toEqual([["status", ws.root, "--json"]]);
		});

		test.each([
			{
				cached: "local",
				refusal: "base-missing",
				prepare_exit: 0,
				result: { text: ANSWER, exit: 0 },
				actions: ["query", "status", "prepare", "init", "query"],
			},
			{
				cached: "stock",
				refusal: "not-initialized",
				prepare_exit: 0,
				result: { text: ANSWER, exit: 0 },
				actions: ["query", "status", "prepare", "init", "query"],
			},
			{
				cached: "local",
				refusal: "disk-low",
				prepare_exit: 4,
				result: { text: expect.stringMatching(/^disk-low:/), exit: 0 },
				actions: ["query", "status", "prepare"],
			},
		])("given status cached as $cached and a checkout listed since then that refuses with $refusal: should recheck once and take the shared path", async ({
			cached,
			refusal,
			prepare_exit,
			result,
			actions,
		}) => {
			const ws = setup();
			if (cached === "local") retirement_marker(ws.root);
			else ws.set_state({ initialized: true });
			await ws.run();
			const cached_calls = ws.calls().length;
			ws.shared(refusal);
			if (prepare_exit !== 0)
				ws.prepare_result(prepare_exit, "", "fixture preparation refused");
			expect(await ws.run()).toEqual(result);
			expect(
				ws
					.calls()
					.slice(cached_calls)
					.map(([action]) => action),
			).toEqual(actions);
		});

		// CodeGraph's status reports a source list without bucket provenance as
		// unlisted while its commands refuse with base-missing.
		test("given a stock refusal naming a shared state and a recheck that still reports stock: should give the refusal's guidance after one recheck", async () => {
			const ws = setup();
			ws.set_state({
				mode: "shared",
				state: "base-missing",
				probeStatus: { initialized: true },
			});
			const result = await ws.run();
			expect([result.exit, result.text.startsWith("base-missing:")]).toEqual([
				0,
				true,
			]);
			expect(ws.calls().map(([action]) => action)).toEqual([
				"status",
				"query",
				"status",
			]);
		});

		test("given cached stock status and a recheck that reports ready while the action still refuses: should give guidance without another recheck", async () => {
			const ws = setup();
			ws.set_state({ initialized: true });
			await ws.run();
			ws.set_state({
				mode: "shared",
				state: "base-withdrawn",
				probeStatus: {
					initialized: true,
					mode: "shared",
					state: "ready",
					projectPath: ws.root,
				},
			});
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
				"query",
			]);
		});

		// The fork honours the retirement marker only on Linux.
		test.skipIf(process.platform !== "linux").each([
			{
				checkout: "linked",
				config: "set",
				action: "query",
				args: ["query", "symbol"],
				cli: ["query", "symbol", "--path", ALIAS],
				failure: "Search failed",
			},
			{
				checkout: "linked",
				config: "unset",
				action: "query",
				args: ["query", "symbol"],
				cli: ["query", "symbol", "--path", ALIAS],
				failure: "Search failed",
			},
			{
				checkout: "linked",
				config: "set",
				action: "sync",
				args: ["sync"],
				cli: ["sync", ALIAS],
				failure: "Failed to sync",
			},
			{
				checkout: "ordinary",
				config: "unset",
				action: "query",
				args: ["query", "symbol"],
				cli: ["query", "symbol"],
				failure: "Search failed",
			},
		])(
			"given a retirement marker without a database in a $checkout checkout, the shared config $config and a $action action: should return the CLI's retirement diagnostic",
			async ({ checkout, config, args, cli, failure }) => {
				const ws = setup();
				if (checkout === "linked") linked_checkout(ws.dir, ws.root);
				if (config === "unset")
					vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
				const index = retirement_marker(realpathSync(ws.root));
				const result = await run_codegraph(args, ws.root, ws.signal);
				expect({ result, calls: ws.calls() }).toEqual({
					result: {
						stdout_head: "",
						stderr: `✗ ${failure}: Legacy CodeGraph database state is unknown at ${join(index, "codegraph.db")}: retirement rollback is incomplete\n`,
						exit_code: 1,
						temp_file_path: expect.any(String),
					},
					calls:
						config === "set" ? [["status", ws.root, "--json"], cli] : [cli],
				});
			},
		);

		test.skipIf(process.platform !== "linux")(
			"given a linked worktree subdirectory with a retirement marker, a worktree database above it and CodeGraph's bundled runtime: should return the nearer retirement diagnostic",
			async () => {
				const ws = setup();
				linked_checkout(ws.dir, ws.root);
				vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
				// The bundle's runtime and guarded SQLite extension run the schema probe.
				const launcher = install_test_cli(join(ws.dir, "bundle"), CLI);
				vi.stubEnv(
					"PATH",
					`${dirname(launcher)}${delimiter}${process.env.PATH ?? ""}`,
				);
				const root = realpathSync(ws.root);
				mkdirSync(join(root, ".codegraph"));
				const db = new DatabaseSync(join(root, ".codegraph", "codegraph.db"));
				db.exec("CREATE TABLE nodes (id INTEGER)");
				db.close();
				const subdir = join(root, "src");
				mkdirSync(subdir);
				const index = retirement_marker(subdir);
				const result = await run_codegraph(
					["query", "symbol"],
					subdir,
					ws.signal,
				);
				expect({ result, calls: ws.calls() }).toEqual({
					result: {
						stdout_head: "",
						stderr: `✗ Search failed: Legacy CodeGraph database state is unknown at ${join(index, "codegraph.db")}: retirement rollback is incomplete\n`,
						exit_code: 1,
						temp_file_path: expect.any(String),
					},
					calls: [
						[
							"query",
							"symbol",
							"--path",
							expect.stringMatching(/pi-codegraph-root-[^/]+\/src$/),
						],
					],
				});
			},
		);

		test.each([
			"set",
			"unset",
		])("given a linked worktree with neither database nor retirement marker and the shared config %s: should report that CodeGraph is not initialized", async (config) => {
			const ws = setup();
			linked_checkout(ws.dir, ws.root);
			if (config === "unset") vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
			const result = await run_codegraph(
				["query", "symbol"],
				ws.root,
				ws.signal,
			);
			expect({ result, calls: ws.calls() }).toEqual({
				result: {
					stdout_head: `Error: CodeGraph is not initialized in linked worktree ${realpathSync(ws.root)}. Run the CodeGraph tool's init action for this worktree.`,
					stderr: "",
					exit_code: -1,
					temp_file_path: "",
				},
				calls: config === "set" ? [["status", ws.root, "--json"]] : [],
			});
		});
	},
);
