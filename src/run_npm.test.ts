import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test, vi } from "vitest";
import { run_codegraph } from "./run";

test.skipIf(process.platform === "win32")(
	"given the npm CLI on an early Node 20: should prevent its relaunch without unsupported flags",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "codegraph-npm-"));
		try {
			const bin = join(
				root,
				"node_modules",
				"@colbymchenry",
				"codegraph",
				"dist",
				"bin",
			);
			mkdirSync(bin, { recursive: true });
			const entry = join(bin, "codegraph.js");
			writeFileSync(
				entry,
				`#!/usr/bin/env node
+if (!process.execArgv.includes('--liftoff-only')) {
+  console.log('would relaunch');
+} else {
+  console.log(JSON.stringify(process.execArgv));
+}
+`.replaceAll("\n+", "\n"),
				{ mode: 0o700 },
			);
			symlinkSync(entry, join(root, "codegraph"));
			writeFileSync(
				join(root, "node"),
				`#!/bin/sh
if [ "$1" = "--version" ]; then printf '%s\\n' 'v20.10.0'; exit 0; fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
				{ mode: 0o700 },
			);
			vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH ?? ""}`);
			vi.stubEnv("TMPDIR", root);
			const result = await run_codegraph(["--version"], root);
			expect(result.stdout_head.trim()).toBe('["--liftoff-only"]');
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	},
	8000,
);
