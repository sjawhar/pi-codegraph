import { spawnSync } from "node:child_process";
import { expect } from "vitest";
import { GENERATION, OVERLAY } from "./shared_index_fixture";

// Fork init takes the index-directory lock exclusively to verify ownership and
// needs the whole fork build, so a unit test cannot run it. This fixture makes
// a ready SQLite overlay without taking that lock, before a legacy worker opens
// the database, and answers queries from it while that worker is paused.
export function retirement_overlay_cli(answer: string, store: string) {
	return `
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const [action, ...args] = process.argv.slice(2);
const root = action === "query" ? args[args.indexOf("--path") + 1] : args[0];
const indexPath = path.join(root, ".codegraph");
const overlay = path.join(indexPath, ${JSON.stringify(OVERLAY)});
const initialized = fs.existsSync(overlay);
if (action === "status") {
	console.log(JSON.stringify({
		initialized, version: "1.6.7", projectPath: root, indexPath, lastIndexed: null,
		mode: "shared", state: initialized ? "ready" : "not-initialized",
		engine: ${JSON.stringify(OVERLAY.slice(8, -3))},
		generation: ${JSON.stringify(GENERATION)},
		repo: "github.com/example/pi-codegraph-lock-fixture",
		store: ${JSON.stringify(store)}, differences: initialized ? 1 : null,
	}));
} else if (action === "init") {
	const db = new DatabaseSync(overlay);
	db.exec("CREATE TABLE symbols (name TEXT PRIMARY KEY, answer TEXT)");
	db.prepare("INSERT INTO symbols VALUES (?, ?)").run("symbol", ${JSON.stringify(answer)});
	db.close();
} else if (action === "query" && initialized) {
	const db = new DatabaseSync(overlay, { readOnly: true });
	try {
		const found = db.prepare("SELECT answer FROM symbols WHERE name = ?").get(args[0]);
		if (!found) process.exitCode = 1;
		else console.log(found.answer);
	} finally {
		db.close();
	}
} else process.exitCode = 1;
`;
}

export function run_overlay_fixture(
	launcher: string,
	action: string,
	checkout: string,
) {
	const result = spawnSync(
		launcher,
		[action, checkout, ...(action === "status" ? ["--json"] : [])],
		{
			cwd: checkout,
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	expect(result.status, result.stderr || result.error?.message).toBe(0);
	return result.stdout;
}
