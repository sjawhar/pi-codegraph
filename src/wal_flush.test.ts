import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { guarded_extension } from "../test/guarded_cli_fixture";
import {
	find_flush_target,
	WAL_FLOOR_BYTES,
	WAL_FLUSH_SCRIPT,
} from "./wal_flush";

const ROWS = 2000;

/**
 * Commits about 8 MB with SQLite's automatic checkpoint off, then dies by
 * SIGKILL: the frames stay in the log, as a stopped CodeGraph write leaves them.
 */
const KILLED_WRITER = `
const { DatabaseSync } = require("node:sqlite");
const { randomBytes } = require("node:crypto");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
db.exec("CREATE TABLE IF NOT EXISTS t (x BLOB)");
const insert = db.prepare("INSERT INTO t VALUES (?)");
db.exec("BEGIN");
for (let i = 0; i < ${ROWS}; i++) insert.run(randomBytes(4096));
db.exec("COMMIT");
process.kill(process.pid, "SIGKILL");
`;

const make_workspace = (name = "codegraph.db") => {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-wal-"));
	const db = join(dir, ".codegraph", name);
	mkdirSync(join(dir, ".codegraph"));
	spawnSync(process.execPath, ["-e", KILLED_WRITER, db], { stdio: "ignore" });
	const st = statSync(db, { bigint: true });
	return {
		dir,
		db,
		dev: String(st.dev),
		ino: String(st.ino),
		log: join(dir, "state", "wal-flush.jsonl"),
	};
};

const wal_bytes = (db: string): number => {
	try {
		return statSync(`${db}-wal`).size;
	} catch {
		return 0;
	}
};

const rows = (db: string): number => {
	const out = spawnSync(
		process.execPath,
		[
			"-e",
			`const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
process.stdout.write(String(db.prepare("SELECT count(*) AS n FROM t").get().n));
db.close();`,
			db,
		],
		{ encoding: "utf8" },
	);
	return Number(out.stdout);
};

const records = (log: string): Record<string, unknown>[] =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>)
		: [];

const flush = (
	target: { db: string; dev: string; ino: string; log: string },
	floor = WAL_FLOOR_BYTES,
	hold_wait_ms = 0,
	options: { held_exclusively?: string } = {},
) =>
	spawnSync(
		options.held_exclusively ? "flock" : process.execPath,
		[
			...(options.held_exclusively
				? ["-xno", options.held_exclusively, process.execPath]
				: []),
			"-e",
			WAL_FLUSH_SCRIPT,
			target.db,
			target.dev,
			target.ino,
			String(floor),
			target.log,
			String(hold_wait_ms),
			guarded_extension(),
		],
		{ stdio: "ignore" },
	);

const start_holder = async (
	dir: string,
	db: string,
	action: string,
	options: { readonly_db?: string; via_launcher?: boolean } = {},
): Promise<ChildProcess> => {
	const dist = join(dir, "dist");
	const script = join(dist, "bin", "codegraph.js");
	mkdirSync(dirname(script), { recursive: true });
	const ready = join(dir, "holder-ready");
	// Holds the database open, listed as a CodeGraph run of `action`, until killed. Two
	// connections, as CodeGraph's worker threads each hold one.
	writeFileSync(
		script,
		`#!${process.execPath}
const { DatabaseSync } = require("node:sqlite");
const connections = [new DatabaseSync(process.argv[3]), new DatabaseSync(process.argv[3])];
if (process.argv[5]) connections.push(new DatabaseSync(process.argv[5], { readOnly: true }));
for (const db of connections) db.prepare("SELECT 1").get();
require("node:fs").writeFileSync(process.argv[4], "");
setInterval(() => {}, 60_000);
`,
		{ mode: 0o700 },
	);
	const argv = [action, db, ready];
	if (options.readonly_db) argv.push(options.readonly_db);
	const launch = `const { spawn } = require("node:child_process");
const [command, ...args] = process.argv.slice(1);
const child = spawn(command, args, { stdio: "ignore" });
process.on("SIGTERM", () => child.kill("SIGTERM"));
`;
	const child = options.via_launcher
		? spawn(
				process.execPath,
				["-e", launch, process.execPath, "-e", launch, script, ...argv],
				{ stdio: "ignore" },
			)
		: spawn(script, argv, { stdio: "ignore" });
	// The holder writes the file once it has the database open; this waits for that signal.
	const ready_by = Date.now() + 5000;
	while (!existsSync(ready) && Date.now() < ready_by) {
		await wait(10);
	}
	return child;
};

describe.skipIf(process.platform !== "linux")("WAL_FLUSH_SCRIPT", () => {
	test("given a log left by a killed writer: should write it back and truncate it", () => {
		const ws = make_workspace();
		try {
			expect(wal_bytes(ws.db)).toBeGreaterThan(WAL_FLOOR_BYTES);
			flush(ws);
			expect({
				wal: wal_bytes(ws.db),
				rows: rows(ws.db),
				flush: records(ws.log).map((r) => r.flush),
				passive: records(ws.log)[0]?.passive,
			}).toMatchObject({
				wal: 0,
				rows: ROWS,
				flush: ["checkpoint"],
				passive: { busy: 0 },
			});
		} finally {
			rmSync(ws.dir, { recursive: true, force: true });
		}
	}, 15000);

	// Retirement holds each lock of the contract alone: any one of them must stop the flush.
	test.each([
		{ lock: "sidecar", held: (db: string) => `${db}.flock` },
		{ lock: "index directory", held: (db: string) => dirname(db) },
		{ lock: "database inode", held: (db: string) => db },
	])("given retirement holds only the $lock exclusively: should leave the WAL and say why until the lock is released", ({
		held,
	}) => {
		const ws = make_workspace();
		try {
			const before = wal_bytes(ws.db);
			expect(before).toBeGreaterThan(WAL_FLOOR_BYTES);
			expect(
				flush(ws, WAL_FLOOR_BYTES, 0, { held_exclusively: held(ws.db) }).status,
			).toBe(0);
			expect({
				wal: wal_bytes(ws.db),
				records: records(ws.log),
			}).toMatchObject({
				wal: before,
				records: [
					{ flush: "skipped", why: expect.stringMatching(/retirement lock/) },
				],
			});
			expect(flush(ws).status).toBe(0);
			expect(records(ws.log).map((r) => r.flush)).toEqual([
				"skipped",
				"checkpoint",
			]);
			expect(wal_bytes(ws.db)).toBe(0);
		} finally {
			rmSync(ws.dir, { recursive: true, force: true });
		}
	}, 15000);

	test("given another file now at the database path: should leave that file's log", () => {
		const ws = make_workspace();
		try {
			const before = wal_bytes(ws.db);
			renameSync(ws.db, `${ws.db}.moved`);
			writeFileSync(ws.db, readFileSync(`${ws.db}.moved`));
			flush(ws);
			expect({
				wal: wal_bytes(ws.db),
				flush: records(ws.log).map((r) => r.flush),
			}).toEqual({ wal: before, flush: ["skipped"] });
		} finally {
			rmSync(ws.dir, { recursive: true, force: true });
		}
	});

	test("given a log no larger than the floor: should leave it and record the skip", () => {
		const ws = make_workspace();
		try {
			const before = wal_bytes(ws.db);
			flush(ws, before);
			expect({ wal: wal_bytes(ws.db), records: records(ws.log) }).toMatchObject(
				{
					wal: before,
					records: [{ flush: "skipped", why: "log is at or below the floor" }],
				},
			);
		} finally {
			rmSync(ws.dir, { recursive: true, force: true });
		}
	});

	test("given a write run that still holds the database: should leave the log and say why", async () => {
		const ws = make_workspace();
		const holder = await start_holder(ws.dir, ws.db, "sync");
		try {
			const before = wal_bytes(ws.db);
			flush(ws, WAL_FLOOR_BYTES, 300);
			expect({
				wal: wal_bytes(ws.db),
				why: records(ws.log).map((r) => r.why),
			}).toEqual({
				wal: before,
				why: ["another write run holds the database"],
			});
		} finally {
			holder.kill("SIGKILL");
			rmSync(ws.dir, { recursive: true, force: true });
		}
	});

	test("given a reader holding a snapshot: should bound the truncate wait below the writer timeout", async () => {
		const ws = make_workspace();
		const ready = join(ws.dir, "snapshot-ready");
		const reader = spawn(
			process.execPath,
			[
				"-e",
				`
const { DatabaseSync } = require("node:sqlite");
const c = new DatabaseSync(process.argv[1]);
c.exec("BEGIN");
c.prepare("SELECT count(*) FROM t").get();
require("node:fs").writeFileSync(process.argv[2], "");
setInterval(() => {}, 60000);
`,
				ws.db,
				ready,
			],
			{ stdio: "ignore" },
		);
		try {
			const deadline = Date.now() + 5000;
			while (!existsSync(ready) && Date.now() < deadline) await wait(10);
			expect(existsSync(ready)).toBe(true);
			const writer = spawnSync(
				process.execPath,
				[
					"-e",
					`
const { DatabaseSync } = require("node:sqlite");
const c = new DatabaseSync(process.argv[1]);
c.exec("PRAGMA wal_autocheckpoint=0");
c.exec("INSERT INTO t VALUES (zeroblob(4096))");
process.kill(process.pid, "SIGKILL");
`,
					ws.db,
				],
				{ stdio: "ignore" },
			);
			expect(writer.signal).toBe("SIGKILL");
			const started = performance.now();
			flush(ws, 0);
			const wall = Math.round(performance.now() - started);
			const record = records(ws.log)[0];
			expect(record).toMatchObject({ flush: "checkpoint", busy: 1 });
			// The product's promise: the checkpoint, timed by the script from its
			// open of the database, ends before a writer's 5 s busy timeout. The
			// start of the script's process is not part of it; a loaded pod can
			// stretch that by seconds.
			expect(
				record?.ms,
				`the checkpoint took ${record?.ms} ms, and the flush process ${wall} ms, at a 1-minute load average of ${loadavg()[0]?.toFixed(1)}`,
			).toBeLessThan(4500);
		} finally {
			reader.kill("SIGKILL");
			rmSync(ws.dir, { recursive: true, force: true });
		}
	}, 15000);

	test("given a read run that holds the database: should flush the log beside it", async () => {
		const ws = make_workspace();
		const holder = await start_holder(ws.dir, ws.db, "explore");
		try {
			flush(ws, WAL_FLOOR_BYTES, 300);
			expect(wal_bytes(ws.db)).toBe(0);
		} finally {
			holder.kill("SIGKILL");
			rmSync(ws.dir, { recursive: true, force: true });
		}
	}, 15000);
});

describe.skipIf(process.platform !== "linux")("find_flush_target()", () => {
	test.each([
		"codegraph.db",
		`overlay-${"a".repeat(64)}.db`,
	])("given a process with %s open: should name the database, its identity and the process's runtime", async (name) => {
		const ws = make_workspace(name);
		const holder = await start_holder(ws.dir, ws.db, "sync");
		try {
			expect(await find_flush_target(holder.pid ?? -1)).toEqual({
				runtime: realpathSync(process.execPath),
				databases: [{ path: ws.db, dev: ws.dev, ino: ws.ino }],
				...(name === "codegraph.db" && {
					extension: join(ws.dir, "dist", "db", "codegraph-fts-scorer.so"),
				}),
			});
		} finally {
			holder.kill("SIGKILL");
			rmSync(ws.dir, { recursive: true, force: true });
		}
	});

	test("given a write with an immutable base attached: should target only the overlay log", async () => {
		const overlay = make_workspace(`overlay-${"b".repeat(64)}.db`);
		const base = make_workspace();
		const holder = await start_holder(overlay.dir, overlay.db, "sync", {
			readonly_db: base.db,
		});
		try {
			const target = await find_flush_target(holder.pid ?? -1);
			expect(target?.databases.map(({ path }) => path)).toEqual([overlay.db]);
		} finally {
			holder.kill("SIGKILL");
			rmSync(overlay.dir, { recursive: true, force: true });
			rmSync(base.dir, { recursive: true, force: true });
		}
	});

	test("given a launcher whose grandchild writes an overlay: should find the writable overlay", async () => {
		const ws = make_workspace(`overlay-${"c".repeat(64)}.db`);
		const launcher = await start_holder(ws.dir, ws.db, "sync", {
			via_launcher: true,
		});
		try {
			expect(await find_flush_target(launcher.pid ?? -1)).toEqual({
				runtime: realpathSync(process.execPath),
				databases: [{ path: ws.db, dev: ws.dev, ino: ws.ino }],
			});
		} finally {
			if (launcher.exitCode === null && launcher.signalCode === null) {
				const exited = once(launcher, "exit");
				launcher.kill();
				await exited;
			}
			rmSync(ws.dir, { recursive: true, force: true });
		}
	});

	test("given a process with no CodeGraph database open: should return undefined", async () => {
		const child = spawn(
			process.execPath,
			["-e", "setTimeout(() => {}, 60_000)"],
			{
				stdio: "ignore",
			},
		);
		try {
			expect(await find_flush_target(child.pid ?? -1)).toBeUndefined();
		} finally {
			child.kill("SIGKILL");
		}
	});
});
