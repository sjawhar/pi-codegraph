/**
 * Router tests — route_action execution, missing fields, the force guard, and
 * flags every supported action emits.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, test, vi } from "vitest";
import { DESCRIPTORS } from "./descriptors";
import { route_action } from "./router";
import { run_codegraph } from "./run";

/** Extracts the first text item from a route_action result (for test assertions). */
const text_from = (result: AgentToolResult<unknown>): string => {
	const items = result.content as
		| Array<{ type: string; text: string }>
		| undefined;
	return items?.[0]?.text ?? "";
};

// Mock run_codegraph so tests don't execute real CLI.
vi.mock("./run", () => ({
	run_codegraph: vi.fn().mockResolvedValue({
		stdout_head: "mocked output",
		stderr: "",
		exit_code: 0,
		temp_file_path: "/tmp/mocked-codegraph.txt",
	}),
}));

// Mock format_output to pass through the runner result as text.
vi.mock("./output", () => ({
	format_output: vi.fn(
		(runner: {
			stdout_head: string;
			stderr: string;
			exit_code: number;
			temp_file_path: string;
		}) => ({
			content: [
				{ type: "text", text: runner.stdout_head || runner.stderr || "" },
			],
			details: { truncated: false, exit_code: runner.exit_code },
		}),
	),
	strip_ansi: vi.fn((s: string) => s),
}));

describe("route_action: execution", () => {
	test("given wired action: should execute via run_codegraph and return text content", async () => {
		const result = await route_action({
			action: "status",
			project_path: "/proj",
		});
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
		expect(result.details).toBeDefined();
	});

	test("given wired search action with optional params: should execute normally", async () => {
		const result = await route_action({
			action: "search",
			query: "login",
			limit: 5,
		});
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
	});

	test("given action help: should return help text", async () => {
		expect(text_from(await route_action({ action: "help" }))).toContain("help");
	});

	test("given unknown action: should return boundary text", async () => {
		expect(text_from(await route_action({ action: "nonexistent" }))).toContain(
			"help",
		);
	});

	test("given action init with non-home project_path: should execute via run_codegraph (now wired in Task 3)", async () => {
		const result = await route_action({
			action: "init",
			project_path: os.tmpdir(),
		});
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
		expect(result.details).toBeDefined();
	});
});

describe("route_action: project_path refusals", () => {
	const scratch = mkdtempSync(join(os.tmpdir(), "codegraph-route-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));
	const runs = () => vi.mocked(run_codegraph).mock.calls.length;

	test.each([
		"init",
		"index",
		"sync",
		"unlock",
		"status",
	])("given %s with a project_path that starts with -: should refuse it as an option and not run the CLI", async (action) => {
		const before = runs();
		const text = text_from(
			await route_action({ action, project_path: "--help" }),
		);
		expect(text).toBe(
			`CodeGraph did not run ${action}: project_path "--help" starts with "-", so this tool does not take it for a directory. Pass "./--help" if it names one.`,
		);
		expect(runs()).toBe(before);
	});

	test.each([
		"init",
		"index",
	])("given %s of a path that does not exist: should refuse, run no CLI and create nothing", async (action) => {
		const missing = join(scratch, `missing-${action}`);
		const before = runs();
		const text = text_from(
			await route_action({ action, project_path: missing }),
		);
		expect(text).toBe(
			`CodeGraph did not run ${action}: ${missing} is not an existing directory.`,
		);
		expect(runs()).toBe(before);
		expect(existsSync(missing)).toBe(false);
	});

	test("given init of a regular file: should refuse it as no directory", async () => {
		const file = join(scratch, "a-file");
		writeFileSync(file, "");
		const before = runs();
		expect(
			text_from(await route_action({ action: "init", project_path: file })),
		).toBe(`CodeGraph did not run init: ${file} is not an existing directory.`);
		expect(runs()).toBe(before);
	});

	test("given init of an existing directory (control): should run the CLI on it", async () => {
		const before = runs();
		await route_action({ action: "init", project_path: scratch });
		expect(runs()).toBe(before + 1);
		expect(vi.mocked(run_codegraph).mock.calls.at(-1)?.[0]).toEqual([
			"init",
			scratch,
		]);
	});
});

// --- missing required field tests ---

describe("route_action: missing required fields", () => {
	test("given search missing query: should return friendly text naming query", async () => {
		const result = await route_action({ action: "search" });
		expect(text_from(result)).toContain("query");
		expect(text_from(result)).toContain("Example");
		expect(text_from(result)).toContain("search");
	});

	test("given explore missing query: should return friendly text naming query", async () => {
		const result = await route_action({ action: "explore", max_files: 8 });
		expect(text_from(result)).toContain("query");
		expect(text_from(result)).toContain("Example");
	});

	test("given callers missing symbol: should return friendly text naming symbol", async () => {
		const result = await route_action({ action: "callers", limit: 10 });
		expect(text_from(result)).toContain("symbol");
		expect(text_from(result)).toContain("Example");
	});

	test("given callees missing symbol: should return friendly text naming symbol", async () => {
		const result = await route_action({ action: "callees" });
		expect(text_from(result)).toContain("symbol");
		expect(text_from(result)).toContain("Example");
	});

	test("given impact missing symbol: should return friendly text naming symbol", async () => {
		const result = await route_action({ action: "impact", depth: 3 });
		expect(text_from(result)).toContain("symbol");
		expect(text_from(result)).toContain("Example");
	});

	test("given affected missing files: should return friendly text naming files", async () => {
		const result = await route_action({ action: "affected", depth: 3 });
		expect(text_from(result)).toContain("files");
		expect(text_from(result)).toContain("Example");
	});

	test("given node with no file or symbol: should return friendly text naming both", async () => {
		const result = await route_action({ action: "node", limit: 30 });
		expect(text_from(result)).toContain("file");
		expect(text_from(result)).toContain("symbol");
		expect(text_from(result)).toContain("node");
	});

	test("given status with no required fields: should run normally", async () => {
		const result = await route_action({ action: "status" });
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
	});

	test("given files with no required fields: should run normally", async () => {
		const result = await route_action({ action: "files" });
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
	});
});

// --- force guard tests ---

describe("route_action: force guard", () => {
	test("given init with force and home dir: should return guard text, not execute", async () => {
		const home = os.homedir();
		const result = await route_action({
			action: "init",
			project_path: home,
			force: true,
		});
		expect(text_from(result)).toContain("force");
		expect(text_from(result)).toContain("home");
		// Must not be mocked output (did not execute)
		expect(text_from(result)).not.toBe("mocked output");
	});

	test("given init with force and root: should return guard text", async () => {
		const result = await route_action({
			action: "init",
			project_path: "/",
			force: true,
		});
		expect(text_from(result)).toContain("force");
		expect(text_from(result)).not.toBe("mocked output");
	});

	test("given init with force and missing project_path: should return guard text", async () => {
		const result = await route_action({ action: "init", force: true });
		expect(text_from(result)).toContain("force");
		expect(text_from(result)).not.toBe("mocked output");
	});

	test("given index with force and no project_path: should return guard text", async () => {
		const result = await route_action({ action: "index", force: true });
		expect(text_from(result)).toContain("force");
		expect(text_from(result)).not.toBe("mocked output");
	});

	test("given index with force and home dir: should return guard text", async () => {
		const home = os.homedir();
		const result = await route_action({
			action: "index",
			project_path: home,
			force: true,
		});
		expect(text_from(result)).toContain("force");
		expect(text_from(result)).not.toBe("mocked output");
	});

	test("given index with force and explicit non-home path: should execute", async () => {
		const result = await route_action({
			action: "index",
			project_path: os.tmpdir(),
			force: true,
		});
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
	});

	test('given index with force and relative path ".": should execute (dot is not home)', async () => {
		const result = await route_action({
			action: "index",
			project_path: ".",
			force: true,
		});
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
	});

	test("given sync with force param: should execute normally (ignoring force)", async () => {
		const result = await route_action({
			action: "sync",
			project_path: ".",
			force: true,
		});
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
	});

	test("given unlock with force param: should execute normally (ignoring force)", async () => {
		const result = await route_action({
			action: "unlock",
			project_path: ".",
			force: true,
		});
		expect(result.content).toEqual([{ type: "text", text: "mocked output" }]);
	});
});

// --- no --json across all supported actions ---

describe("no --json emitted by any supported action", () => {
	const all_actions = [
		"search",
		"explore",
		"node",
		"callers",
		"callees",
		"files",
		"status",
		"impact",
		"affected",
		"init",
		"index",
		"sync",
		"unlock",
	] as const;

	for (const action of all_actions) {
		test(`given comprehensive params for ${action}: should not emit --json or -j`, () => {
			const d = DESCRIPTORS[action];
			expect(d!.build_args).not.toBeNull();
			const args = d!.build_args!({
				query: "x",
				symbol: "x",
				file: "x.ts",
				limit: 10,
				kind: "function",
				max_files: 8,
				offset: 1,
				depth: 3,
				filter: "*.ts",
				format: "tree",
				max_depth: 2,
				project_path: ".",
				files: ["a.ts"],
				symbols_only: true,
				quiet: true,
				force: true,
				verbose: true,
			});
			expect(args).not.toContain("--json");
			expect(args).not.toContain("-j");
		});
	}
});

describe("files descriptor flags", () => {
	test("given pattern and no_metadata: should emit supported files flags", () => {
		expect(
			DESCRIPTORS.files!.build_args!({ pattern: "*.ts", no_metadata: true }),
		).toEqual(["files", "--pattern", "*.ts", "--no-metadata"]);
	});
});
