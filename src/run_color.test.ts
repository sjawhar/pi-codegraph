import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run_codegraph } from "./run";
import { fixture_db } from "./test_fixtures";

let fixture: string | undefined;
afterEach(() => {
	vi.unstubAllEnvs();
	if (fixture !== undefined) {
		rmSync(fixture, { recursive: true, force: true });
		fixture = undefined;
	}
});

// The pinned CLI's own rule (lib/dist/ui/color.js in CodeGraph 1.6.4):
// NO_COLOR turns colour off, then FORCE_COLOR or CI turns it on.
const COLOR_CLI = `const env = process.env;
const on = !env.NO_COLOR && (!!env.FORCE_COLOR || !!env.CI);
console.log(on ? '\\x1b[36mfunction    \\x1b[0m\\x1b[37mbeta\\x1b[0m' : 'function    beta');`;

describe.skipIf(process.platform === "win32")("run_codegraph() colour", () => {
	test("given CI and FORCE_COLOR set and NO_COLOR unset: should run the CLI with its colour off", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codegraph-color-"));
		fixture = dir;
		vi.stubEnv("CODEGRAPH_DIR", undefined);
		vi.stubEnv("NO_COLOR", undefined);
		vi.stubEnv("FORCE_COLOR", "1");
		vi.stubEnv("CI", "true");
		vi.stubEnv("TMPDIR", dir);
		vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
		writeFileSync(
			join(dir, "codegraph"),
			`#!${process.execPath}\n${COLOR_CLI}`,
			{
				mode: 0o700,
			},
		);
		mkdirSync(join(dir, ".codegraph"));
		fixture_db(join(dir, ".codegraph", "codegraph.db"));
		const result = await run_codegraph(["query", "beta", "--path", dir], dir);
		expect(result.stdout_head.trim()).toBe("function    beta");
	});
});
