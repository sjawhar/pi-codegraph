import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GENERATION, PREVIOUS, setup } from "../test/shared_index_fixture";
import { run_codegraph } from "./run";

afterEach(() => {
	vi.unstubAllEnvs();
});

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
	},
);
