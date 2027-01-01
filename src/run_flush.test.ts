/**
 * The write-ahead-log flush after a stopped write runs only the runtime and
 * loads only the extension the call pinned, each checked again just before
 * its spawn; otherwise it records why it did not start.
 */

import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
	guarded_extension,
	install_test_cli,
} from "../test/guarded_cli_fixture";
import { run_codegraph } from "./run";
import { WAL_FLOOR_BYTES } from "./wal_flush";

afterEach(() => {
	vi.unstubAllEnvs();
});

/**
 * A CLI that commits frames to `db`'s log with the automatic checkpoint off,
 * then waits. On SIGTERM it writes `term` and exits once `go` exists, so a row
 * can replace a file between the stop and the exit.
 */
const stopped_writer = (
	db: string,
	term: string,
	go: string,
	ready: string,
) => `
const { DatabaseSync } = require("node:sqlite");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const db = new DatabaseSync(${JSON.stringify(db)});
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
db.exec("CREATE TABLE t (x BLOB)");
const insert = db.prepare("INSERT INTO t VALUES (?)");
db.exec("BEGIN");
for (let i = 0; i < 2000; i++) insert.run(randomBytes(4096));
db.exec("COMMIT");
process.on("SIGTERM", () => {
  fs.writeFileSync(${JSON.stringify(term)}, "");
  setInterval(() => {
    if (fs.existsSync(${JSON.stringify(go)})) process.exit(0);
  }, 20);
});
fs.writeFileSync(${JSON.stringify(ready)}, "");
setInterval(() => {}, 60_000);
`;

/** Waits for a file that a child process writes. */
const written = (file: string) =>
	vi.waitFor(() => expect(existsSync(file), file).toBe(true), {
		timeout: 15_000,
		interval: 10,
	});

type Files = { node: string; extension: string; ran: string };

/**
 * An `index` stopped after it wrote its log. A bundle CLI's runtime is a copy
 * of Node, which the CLI's /proc/<pid>/exe names, or a wrapper that notes its
 * third argument (a flush's database) and runs Node, which /proc/<pid>/exe
 * does not name; its guarded extension is the bundle's own file. A plain CLI
 * is a Node script outside any bundle, with no runtime to pin. `replace` runs
 * after the stop has found the open database and before the CLI exits.
 */
async function stopped_index(
	runtime: "copy" | "wrapper" | "plain",
	replace: (files: Files) => void = () => undefined,
) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "codegraph-flush-")));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "checkout");
	mkdirSync(join(checkout, ".codegraph"), { recursive: true });
	const db = join(checkout, ".codegraph", "codegraph.db");
	const [term, go, ready, ran] = ["term", "go", "ready", "runtime-ran"].map(
		(name) => join(dir, name),
	) as [string, string, string, string];
	const script = stopped_writer(db, term, go, ready);
	const bundle = join(dir, "bundle");
	const node = join(bundle, "node");
	const extension = join(
		bundle,
		"lib",
		"dist",
		"db",
		"codegraph-fts-scorer.so",
	);
	let cli = join(dir, "plain", "codegraph");
	if (runtime === "plain") {
		mkdirSync(dirname(cli));
		writeFileSync(cli, `#!${process.execPath}\n${script}`, { mode: 0o755 });
	} else {
		cli = install_test_cli(bundle, script, false);
		unlinkSync(node);
		if (runtime === "copy") {
			copyFileSync(process.execPath, node);
			chmodSync(node, 0o755);
		} else
			writeFileSync(
				node,
				`#!/bin/sh\necho "$3" >> '${ran}'\nexec '${process.execPath}' "$@"\n`,
				{ mode: 0o755 },
			);
		copyFileSync(guarded_extension(), extension);
	}
	vi.stubEnv("PATH", `${dirname(cli)}${delimiter}${process.env.PATH}`);
	vi.stubEnv("TMPDIR", dir);
	vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
	const controller = new AbortController();
	const pending = run_codegraph(["index"], checkout, controller.signal);
	try {
		await written(ready);
		controller.abort();
		await written(term);
		replace({ node, extension, ran });
	} finally {
		writeFileSync(go, "");
		await pending;
	}
	const log = join(dir, "state", "pi-codegraph", "wal-flush.jsonl");
	await written(log);
	// The flush spawns detached; its runtime notes the run before the record.
	await vi.waitFor(
		() =>
			expect(readFileSync(log, "utf8")).toMatch(
				/"flush":"(?:checkpoint|skipped|failed)"/,
			),
		{ timeout: 15_000, interval: 50 },
	);
	const wal = `${db}-wal`;
	return {
		db,
		node,
		extension,
		records: readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line): unknown => JSON.parse(line)),
		runs: existsSync(ran) ? readFileSync(ran, "utf8").split("\n") : [],
		wal_left: (existsSync(wal) ? statSync(wal).size : 0) > WAL_FLOOR_BYTES,
	};
}

/** Puts a new file at `path`, as an upgrade's rename does. */
function replace_file(path: string, content: string) {
	writeFileSync(`${path}.next`, content, { mode: 0o755 });
	renameSync(`${path}.next`, path);
}

describe.skipIf(process.platform !== "linux")(
	"the flush after a stopped write",
	() => {
		// Mutation: flush with the runtime the stopped CLI ran on (/proc/<pid>/exe).
		test("given the runtime the call pinned: should run the flush with it", async () => {
			const flushed = await stopped_index("wrapper");
			expect({
				records: flushed.records,
				flush_ran_pinned: flushed.runs.includes(flushed.db),
				wal_left: flushed.wal_left,
			}).toEqual({
				records: [
					expect.objectContaining({ db: flushed.db, flush: "checkpoint" }),
				],
				flush_ran_pinned: true,
				wal_left: false,
			});
		}, 60_000);

		// Mutation: drop the runtime from the check before the flush's spawn.
		test("given the pinned runtime replaced while the stopped CLI exits: should record the flush as skipped and run no replacement", async () => {
			const flushed = await stopped_index("copy", ({ node, ran }) =>
				replace_file(
					node,
					`#!/bin/sh\necho replacement >> '${ran}'\nexec '${process.execPath}' "$@"\n`,
				),
			);
			expect({
				records: flushed.records,
				runs: flushed.runs,
				wal_left: flushed.wal_left,
			}).toEqual({
				records: [
					expect.objectContaining({
						db: flushed.db,
						flush: "skipped",
						why: expect.stringContaining(
							`${flushed.node} is no longer the executable this call began with`,
						),
					}),
				],
				runs: [],
				wal_left: true,
			});
		}, 60_000);

		// Mutation: skip the extension in the check before the flush's spawn.
		test("given the pinned extension replaced while the stopped CLI exits: should record the flush as skipped and load nothing", async () => {
			const flushed = await stopped_index("wrapper", ({ extension }) =>
				replace_file(extension, "not an extension"),
			);
			expect({
				records: flushed.records,
				flush_ran: flushed.runs.includes(flushed.db),
				wal_left: flushed.wal_left,
			}).toEqual({
				records: [
					expect.objectContaining({
						db: flushed.db,
						flush: "skipped",
						why: expect.stringContaining(
							`${flushed.extension} is no longer the extension this call began with`,
						),
					}),
				],
				flush_ran: false,
				wal_left: true,
			});
		}, 60_000);

		// Mutation: record the skip without its reason.
		test("given a CLI with no runtime to pin: should record the flush as skipped, with why, and start none", async () => {
			const flushed = await stopped_index("plain");
			expect({
				records: flushed.records,
				wal_left: flushed.wal_left,
			}).toEqual({
				records: [
					expect.objectContaining({
						db: flushed.db,
						flush: "skipped",
						why: expect.stringContaining("pinned no SQLite runtime"),
					}),
				],
				wal_left: true,
			});
		}, 60_000);
	},
);
