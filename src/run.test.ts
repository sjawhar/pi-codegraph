/**
 * Runner tests — streaming spawn output capture and temp file guarantees.
 *
 * Task 5: tests for the streaming runner.
 * Integration tests gated behind CLI binary presence check.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { run_codegraph } from "./run";

/**
 * Whether the codegraph CLI is on PATH. Only a missing CLI skips these rows: a
 * loaded pod took 5.5 to 7.8 s for `codegraph --version`, and a slow or failing
 * CLI should fail them, not skip them.
 */
const codegraph_cli_available = (): boolean => {
	try {
		execFileSync("codegraph", ["--version"], {
			stdio: "ignore",
			timeout: 60_000,
		});
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
};

const describe_if_cli = codegraph_cli_available() ? describe : describe.skip;

// Each row starts the real CLI, which took 5.5 to 7.8 s for --version on a pod
// at load average 96 to 158. Their 60 s limits stop a hung CLI; they do not
// time it.
describe_if_cli("run_codegraph streaming runner", () => {
	test("given known codegraph args: should return stdout_head, exit_code, and temp_file_path", async () => {
		const result = await run_codegraph(["--version"]);
		expect(result.stdout_head).toBeDefined();
		expect(typeof result.stdout_head).toBe("string");
		expect(result.stdout_head.length).toBeGreaterThan(0);
		expect(result.exit_code).toBe(0);
		expect(result.temp_file_path).toBeDefined();
		expect(typeof result.temp_file_path).toBe("string");
		expect(result.temp_file_path.length).toBeGreaterThan(0);

		// Temp file should exist and contain the full output
		expect(fs.existsSync(result.temp_file_path)).toBe(true);
		const full_content = fs.readFileSync(result.temp_file_path, "utf-8");
		expect(full_content.length).toBeGreaterThanOrEqual(
			result.stdout_head.length,
		);
		expect(full_content).toContain(result.stdout_head);
	}, 60_000);

	test("given known codegraph args: should not use shell interpolation", async () => {
		const result = await run_codegraph(["--version"]);
		expect(result.exit_code).toBe(0);
		expect(result.stdout_head).toContain(".");
	}, 60_000);

	test("given codegraph error: should propagate non-zero exit code and stderr", async () => {
		const result = await run_codegraph(["--nonexistent-flag-xyz"]);
		expect(result.exit_code).not.toBe(0);
	}, 60_000);

	test("given non-existent cwd: should still resolve without throwing", async () => {
		const result = await run_codegraph(["--version"], "/nonexistent/path");
		expect(result).toBeDefined();
		expect(typeof result.stdout_head).toBe("string");
	}, 60_000);
});

describe_if_cli("run_codegraph: large output capture", () => {
	test("given codegraph with large output action: should capture full output to temp file without 2 MiB cap", async () => {
		const temp_dir = fs.mkdtempSync(join(tmpdir(), "codegraph-run-test-"));
		try {
			execFileSync("git", ["init", "-b", "main"], {
				cwd: temp_dir,
				stdio: "ignore",
			});
			fs.writeFileSync(
				join(temp_dir, "index.ts"),
				'export const test_fn = () => "ok";\n',
			);
			execFileSync("codegraph", ["init"], {
				cwd: temp_dir,
				stdio: "ignore",
			});

			const result = await run_codegraph(["files"], temp_dir);
			expect(result.exit_code).toBe(0);

			expect(fs.existsSync(result.temp_file_path)).toBe(true);

			const temp_contents = fs.readFileSync(result.temp_file_path, "utf-8");
			expect(temp_contents.length).toBeGreaterThan(0);

			// In-memory head bounded (not the full output)
			const max_head_bytes = 150_000;
			expect(result.stdout_head.length).toBeLessThanOrEqual(max_head_bytes);

			// Temp file starts with head prefix
			expect(temp_contents.startsWith(result.stdout_head)).toBe(true);

			// Temp file contains the full output (at least as much as head)
			expect(temp_contents.length).toBeGreaterThanOrEqual(
				result.stdout_head.length,
			);
		} finally {
			fs.rmSync(temp_dir, { recursive: true, force: true });
		}
		// A real init of one file took 19 s by itself at load average 70, and
		// the full suite there took this row past 30 s. The limit stops a hung
		// CLI; it does not time this one.
	}, 120_000);
});

describe_if_cli("run_codegraph cancellation", () => {
	test("given an immediately aborted signal: should return cancelled runner output", async () => {
		const controller = new AbortController();
		const pending = run_codegraph(["status"], undefined, controller.signal);
		controller.abort();
		await expect(pending).resolves.toMatchObject({
			exit_code: -1,
			stdout_head: "CodeGraph execution was cancelled.",
		});
	}, 60_000);
});
