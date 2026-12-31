import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";
import { install_test_cli } from "../test/guarded_cli_fixture";
import { run_codegraph } from "./run";
import { WAL_FLOOR_BYTES } from "./wal_flush";

/**
 * A CLI that commits frames to `db`'s log with the automatic checkpoint off,
 * then hangs with no SIGTERM handler, as CodeGraph's `index` does.
 */
const wal_writer = (db: string, ready: string) => `
const { DatabaseSync } = require("node:sqlite");
const { randomBytes } = require("node:crypto");
const db = new DatabaseSync(${JSON.stringify(db)});
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
db.exec("CREATE TABLE t (x BLOB)");
const insert = db.prepare("INSERT INTO t VALUES (?)");
db.exec("BEGIN");
for (let i = 0; i < 2000; i++) insert.run(randomBytes(4096));
db.exec("COMMIT");
require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");
setInterval(() => {}, 60_000);
`;

describe.skipIf(process.platform === "win32")("run_codegraph", () => {
	test("given a CLI that ignores termination: should return a deadline error and stop the CLI", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codegraph-deadline-"));
		const ready = join(dir, "ready");
		const normal_exit = join(dir, "normal-exit");
		writeFileSync(
			join(dir, "codegraph"),
			`#!${process.execPath}
const fs = require("node:fs");
process.on("SIGTERM", () => {});
process.on("exit", () => fs.writeFileSync(${JSON.stringify(normal_exit)}, ""));
fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
// The child uses a real clock only to exit safely under an unbounded runner.
setTimeout(() => process.exit(0), 3000);
`,
			{ mode: 0o700 },
		);
		vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
		vi.stubEnv("TMPDIR", dir);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const pending = run_codegraph(["explore", "example"], dir);
		try {
			// A setup wait, not what the row tests: a loaded pod can take seconds to
			// start the fake CLI. The row keeps the config's 30 s limit, which only
			// stops a hang; its deadline runs on fake timers.
			const ready_by = Date.now() + 15_000;
			while (!existsSync(ready) && Date.now() < ready_by) {
				await wait(10);
			}
			expect(existsSync(ready)).toBe(true);
			await vi.advanceTimersByTimeAsync(10 * 60_000 + 15_000);
			const result = await pending;
			expect(result).toMatchObject({
				stdout_head: expect.stringMatching(/explore.*timed out/i),
				exit_code: -1,
			});
			const child_pid = Number(readFileSync(ready, "utf8"));
			await vi.waitFor(() =>
				expect(() => process.kill(child_pid, 0)).toThrow(/ESRCH/),
			);
			expect(existsSync(normal_exit)).toBe(false);
		} finally {
			await pending;
			vi.useRealTimers();
			vi.unstubAllEnvs();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform !== "linux")(
		"given an index the deadline stops with its log unflushed: should flush the log once the CLI has exited",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "codegraph-deadline-wal-"));
			const ready = join(dir, "ready");
			const db = join(dir, ".codegraph", "codegraph.db");
			mkdirSync(join(dir, ".codegraph"));
			const launcher = install_test_cli(
				join(dir, "bundle"),
				wal_writer(db, ready),
			);
			vi.stubEnv(
				"PATH",
				`${dirname(launcher)}${delimiter}${process.env.PATH ?? ""}`,
			);
			vi.stubEnv("TMPDIR", dir);
			vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const pending = run_codegraph(["index"], dir);
			try {
				const ready_by = Date.now() + 5000;
				while (!existsSync(ready) && Date.now() < ready_by) {
					await wait(10);
				}
				expect(statSync(`${db}-wal`).size).toBeGreaterThan(WAL_FLOOR_BYTES);
				await vi.advanceTimersByTimeAsync(30 * 60_000);
				expect((await pending).stdout_head).toMatch(/index.*timed out/i);
				const log = join(dir, "state", "pi-codegraph", "wal-flush.jsonl");
				await vi.waitFor(
					() =>
						expect(existsSync(log) && readFileSync(log, "utf8")).toMatch(
							/"flush":"checkpoint"/,
						),
					{ timeout: 15_000, interval: 100 },
				);
				const rows = spawnSync(
					process.execPath,
					[
						"-e",
						`const { DatabaseSync } = require("node:sqlite");
process.stdout.write(String(new DatabaseSync(process.argv[1]).prepare("SELECT count(*) AS n FROM t").get().n));`,
						db,
					],
					{ encoding: "utf8" },
				).stdout;
				expect({
					wal: existsSync(`${db}-wal`) ? statSync(`${db}-wal`).size : 0,
					rows,
				}).toEqual({
					wal: 0,
					rows: "2000",
				});
			} finally {
				await pending;
				vi.useRealTimers();
				vi.unstubAllEnvs();
				rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);

	// Watches the identity recheck before the flush's spawn. Mutation: start
	// the flush without it; the log then records a checkpoint instead.
	test.skipIf(process.platform !== "linux")(
		"given an index the deadline stops after its checkout was moved away: should record the flush as skipped and leave the log",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "codegraph-deadline-moved-"));
			const checkout = join(dir, "checkout");
			const ready = join(dir, "ready");
			mkdirSync(join(checkout, ".codegraph"), { recursive: true });
			const launcher = install_test_cli(
				join(dir, "bundle"),
				wal_writer(join(checkout, ".codegraph", "codegraph.db"), ready),
			);
			vi.stubEnv(
				"PATH",
				`${dirname(launcher)}${delimiter}${process.env.PATH ?? ""}`,
			);
			vi.stubEnv("TMPDIR", dir);
			vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const pending = run_codegraph(["index"], checkout);
			try {
				const ready_by = Date.now() + 5000;
				while (!existsSync(ready) && Date.now() < ready_by) {
					await wait(10);
				}
				const moved = `${checkout}.original`;
				renameSync(checkout, moved);
				mkdirSync(checkout);
				await vi.advanceTimersByTimeAsync(30 * 60_000);
				expect((await pending).stdout_head).toMatch(/index.*timed out/i);
				const log = join(dir, "state", "pi-codegraph", "wal-flush.jsonl");
				await vi.waitFor(
					() =>
						expect(existsSync(log) && readFileSync(log, "utf8")).toBeTruthy(),
					{ timeout: 15_000, interval: 100 },
				);
				const records = readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line): unknown => JSON.parse(line));
				const moved_db = join(
					realpathSync(moved),
					".codegraph",
					"codegraph.db",
				);
				const wal = `${moved_db}-wal`;
				expect({
					records,
					wal_left:
						(existsSync(wal) ? statSync(wal).size : 0) > WAL_FLOOR_BYTES,
				}).toEqual({
					records: [
						expect.objectContaining({
							db: moved_db,
							flush: "skipped",
							why: expect.stringContaining(
								`${checkout} is no longer the checkout this call began with`,
							),
						}),
					],
					wal_left: true,
				});
			} finally {
				await pending;
				vi.useRealTimers();
				vi.unstubAllEnvs();
				rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);
});
