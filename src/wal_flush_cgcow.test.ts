import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	find_flush_target,
	start_wal_flush,
	WAL_FLOOR_BYTES,
	WAL_FLUSH_SCRIPT,
} from "./wal_flush";

const CONTAINER = "codegraph.db.cgcow-0123456789abcdef0123456789abcdef";

let fixture: string | undefined;
const holders: ChildProcess[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const holder of holders.splice(0)) holder.kill("SIGKILL");
	if (fixture !== undefined) {
		rmSync(fixture, { recursive: true, force: true });
		fixture = undefined;
	}
});

const make_dir = () => {
	fixture = realpathSync(mkdtempSync(join(tmpdir(), "codegraph-cgcow-")));
	mkdirSync(join(fixture, ".codegraph"));
	return fixture;
};

const records = (log: string): Record<string, unknown>[] =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>)
		: [];

const digest = (path: string) =>
	createHash("sha256").update(readFileSync(path)).digest("hex");

/** The size of `db`'s log; 0 when SQLite has removed it. */
const wal_size = (db: string) =>
	existsSync(`${db}-wal`) ? statSync(`${db}-wal`).size : 0;

const identity = (path: string) => {
	const st = statSync(path, { bigint: true });
	return { dev: String(st.dev), ino: String(st.ino) };
};

/**
 * A container stand-in with a log above the floor: a database whose killed
 * writer left about 8 MB of frames, page 1 among them, with the container
 * magic over its header. A SQLite without cgcow that checkpoints this log
 * writes page 1 over the magic.
 */
const fake_container = (dir: string) => {
	const db = join(dir, ".codegraph", "killed.db");
	spawnSync(
		process.execPath,
		[
			"-e",
			`const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
db.exec("CREATE TABLE t (x BLOB)");
const insert = db.prepare("INSERT INTO t VALUES (?)");
db.exec("BEGIN");
for (let i = 0; i < 2000; i++) insert.run(require("node:crypto").randomBytes(4096));
db.exec("COMMIT");
process.kill(process.pid, "SIGKILL");`,
			db,
		],
		{ stdio: "ignore" },
	);
	const container = join(dir, ".codegraph", CONTAINER);
	for (const suffix of ["", "-wal", "-shm"])
		renameSync(`${db}${suffix}`, `${container}${suffix}`);
	const fd = openSync(container, "r+");
	writeSync(fd, "CGCOW-CONTAINER1", 0);
	closeSync(fd);
	return container;
};

/** Holds `paths` open, with `node_options` as its NODE_OPTIONS, until killed. */
const hold = async (
	dir: string,
	node_options: string,
	paths: readonly string[],
) => {
	const ready = join(dir, "holder-ready");
	const holder = spawn(
		process.execPath,
		[
			"-e",
			`const fs = require("node:fs");
const [ready, ...paths] = process.argv.slice(1);
for (const path of paths) fs.openSync(path, "r");
fs.writeFileSync(ready, "");
setInterval(() => {}, 60_000);`,
			ready,
			...paths,
		],
		{ stdio: "ignore", env: { ...process.env, NODE_OPTIONS: node_options } },
	);
	holders.push(holder);
	const until = Date.now() + 10_000;
	while (!existsSync(ready) && Date.now() < until) await wait(10);
	return holder;
};

/** A preload that only notes that it ran, beside itself. */
const stub_preload = (dir: string) => {
	const preload = join(dir, "cgcow", "preload.cjs");
	mkdirSync(join(dir, "cgcow"));
	writeFileSync(
		preload,
		'require("node:fs").writeFileSync(__filename + ".ran", "");\n',
	);
	return preload;
};

/**
 * The flush's records once it has written one. The flush runs detached in
 * another process, so this polls the log on the real clock.
 */
const flush_records = async (log: string) => {
	const until = Date.now() + 20_000;
	while (records(log).length === 0 && Date.now() < until) await wait(50);
	return records(log);
};

describe.skipIf(process.platform !== "linux")(
	"find_flush_target() in cgcow's cow mode",
	() => {
		test("given a process with a container open and the preload required in NODE_OPTIONS: should name the container and the preload", async () => {
			const dir = make_dir();
			const preload = stub_preload(dir);
			const container = join(dir, ".codegraph", CONTAINER);
			for (const suffix of ["", "-wal", "-shm", ".base"])
				writeFileSync(`${container}${suffix}`, "");
			const holder = await hold(dir, `--require=${preload}`, [
				container,
				`${container}-wal`,
				`${container}-shm`,
				`${container}.base`,
			]);
			expect(await find_flush_target(holder.pid ?? -1)).toEqual({
				runtime: realpathSync(process.execPath),
				preload,
				databases: [{ path: container, ...identity(container) }],
			});
		});

		test("given the preload required as a separate option among others: should name the preload", async () => {
			const dir = make_dir();
			const preload = stub_preload(dir);
			const container = join(dir, ".codegraph", CONTAINER);
			writeFileSync(container, "");
			const holder = await hold(
				dir,
				`--max-old-space-size=256 --require ${preload}`,
				[container],
			);
			expect((await find_flush_target(holder.pid ?? -1))?.preload).toBe(
				preload,
			);
		});

		test("given a process without the preload: should name the container and no preload", async () => {
			const dir = make_dir();
			const container = join(dir, ".codegraph", CONTAINER);
			writeFileSync(container, "");
			const holder = await hold(dir, "", [container]);
			expect(await find_flush_target(holder.pid ?? -1)).toEqual({
				runtime: realpathSync(process.execPath),
				databases: [{ path: container, ...identity(container) }],
			});
		});
	},
);

describe.skipIf(process.platform !== "linux")(
	"WAL_FLUSH_SCRIPT in cgcow's cow mode",
	() => {
		test("given a container and a runtime without cgcow: should record the skip and leave the container and its log", () => {
			const dir = make_dir();
			const container = fake_container(dir);
			const log = join(dir, "state", "wal-flush.jsonl");
			const before = {
				container: digest(container),
				wal: wal_size(container),
			};
			expect(before.wal).toBeGreaterThan(WAL_FLOOR_BYTES);
			const { dev, ino } = identity(container);
			spawnSync(
				process.execPath,
				[
					"-e",
					WAL_FLUSH_SCRIPT,
					container,
					dev,
					ino,
					String(WAL_FLOOR_BYTES),
					log,
					"0",
				],
				{ stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" } },
			);
			expect({
				container: digest(container),
				wal: wal_size(container),
				records: records(log).map(({ flush, why }) => ({ flush, why })),
			}).toEqual({
				...before,
				records: [{ flush: "skipped", why: "cgcow not loaded" }],
			});
		});
	},
);

describe.skipIf(process.platform !== "linux")(
	"start_wal_flush() in cgcow's cow mode",
	() => {
		test("given a target with a preload: should start the flush with the preload required", async () => {
			const dir = make_dir();
			const preload = stub_preload(dir);
			const container = fake_container(dir);
			vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
			const log = join(dir, "state", "pi-codegraph", "wal-flush.jsonl");
			await start_wal_flush({
				runtime: process.execPath,
				preload,
				databases: [{ path: container, ...identity(container) }],
			});
			const found = await flush_records(log);
			expect({
				preload_ran: existsSync(`${preload}.ran`),
				records: found.map(({ flush, why }) => ({ flush, why })),
			}).toEqual({
				preload_ran: true,
				records: [{ flush: "skipped", why: "cgcow not loaded" }],
			});
		}, 30_000);
	},
);

/**
 * The installed cgcow layer, or a build of it (`sh build.sh <dir>` in
 * cybermonklabs/legion `packages/daemon/docker/codegraph/cgcow`) named by
 * CGCOW_DIR. CI has neither, so these rows skip there.
 */
const CGCOW_DIR = process.env.CGCOW_DIR ?? "/opt/codegraph/libexec/cgcow";
const CGCOW_ABSENT = !existsSync(join(CGCOW_DIR, "cgcow.so"));
const CGCOW_SKIP = `no cgcow.so in ${CGCOW_DIR}; set CGCOW_DIR to a cgcow build`;

/**
 * A cow index over a base with an empty table `t`, then a write that commits
 * about 8 MB through cgcow with the automatic checkpoint off and stays alive,
 * holding the container open. With `preload_in_env`, the write loads cgcow
 * through NODE_OPTIONS, as CodeGraph's launcher does; without, it requires
 * the preload itself, so its environment names no preload.
 */
const cow_write = async (dir: string, preload_in_env: boolean) => {
	const preload = join(CGCOW_DIR, "preload.cjs");
	const base = join(dir, "base.db");
	const pointer = join(dir, ".codegraph", "codegraph.db");
	const attach = spawnSync(
		process.execPath,
		[
			"-e",
			`const { DatabaseSync } = require("node:sqlite");
const [base, pointer, so] = process.argv.slice(1);
const db = new DatabaseSync(base);
db.exec("CREATE TABLE t (x BLOB)");
db.close();
const loader = new DatabaseSync(":memory:", { allowExtension: true });
loader.loadExtension(so);
loader.prepare("SELECT cgcow_attach(?, ?)").get(pointer, base);
process.stdout.write(JSON.parse(loader.prepare("SELECT cgcow_info(?) AS i").get(pointer).i).container);`,
			base,
			pointer,
			join(CGCOW_DIR, "cgcow.so"),
		],
		{ encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
	);
	const container = join(dir, ".codegraph", attach.stdout);
	const ready = join(dir, "writer-ready");
	const writer = spawn(
		process.execPath,
		[
			"-e",
			`const [pointer, ready, preload] = process.argv.slice(1);
if (preload) require(preload);
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(pointer);
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
const insert = db.prepare("INSERT INTO t VALUES (?)");
db.exec("BEGIN");
for (let i = 0; i < 2000; i++) insert.run(require("node:crypto").randomBytes(4096));
db.exec("COMMIT");
require("node:fs").writeFileSync(ready, "");
setInterval(() => {}, 60_000);`,
			pointer,
			ready,
			preload_in_env ? "" : preload,
		],
		{
			stdio: "ignore",
			env: {
				...process.env,
				NODE_OPTIONS: preload_in_env ? `--require=${preload}` : "",
			},
		},
	);
	holders.push(writer);
	const until = Date.now() + 20_000;
	while (!existsSync(ready) && Date.now() < until) await wait(10);
	return { base, pointer, container, preload, writer };
};

/** Rows in `t` and the integrity check, read through cgcow. */
const read_through_cgcow = (pointer: string, preload: string) =>
	JSON.parse(
		spawnSync(
			process.execPath,
			[
				"--require",
				preload,
				"-e",
				`const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true });
process.stdout.write(JSON.stringify({
	rows: db.prepare("SELECT count(*) AS n FROM t").get().n,
	integrity: db.prepare("PRAGMA integrity_check").get().integrity_check,
}));`,
				pointer,
			],
			{ encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
		).stdout,
	) as { rows: number; integrity: string };

/** Stops `writer` by SIGKILL, as the runner's stop leaves a write. */
const kill_write = async (writer: ChildProcess) => {
	writer.kill("SIGKILL");
	while (writer.exitCode === null && writer.signalCode === null) await wait(10);
};

describe.skipIf(process.platform !== "linux")(
	"start_wal_flush() with the cgcow layer",
	() => {
		test("given a write killed in cow mode under the launcher's preload: should flush the container's log through cgcow", async (ctx) => {
			ctx.skip(CGCOW_ABSENT, CGCOW_SKIP);
			const dir = make_dir();
			const write = await cow_write(dir, true);
			const target = await find_flush_target(write.writer.pid ?? -1);
			await kill_write(write.writer);
			const before = {
				wal: wal_size(write.container),
				base: digest(write.base),
			};
			expect(before.wal).toBeGreaterThan(WAL_FLOOR_BYTES);
			vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
			if (target) await start_wal_flush(target);
			const found = await flush_records(
				join(dir, "state", "pi-codegraph", "wal-flush.jsonl"),
			);
			expect({
				preload: target?.preload,
				databases: target?.databases.map((db) => db.path),
				records: found.map(({ flush, wal_before, wal_after }) => ({
					flush,
					wal_before,
					wal_after,
				})),
				wal: wal_size(write.container),
				base: digest(write.base),
				read: read_through_cgcow(write.pointer, write.preload),
			}).toEqual({
				preload: write.preload,
				databases: [write.container],
				records: [
					{ flush: "checkpoint", wal_before: before.wal, wal_after: 0 },
				],
				wal: 0,
				base: before.base,
				read: { rows: 2000, integrity: "ok" },
			});
		}, 60_000);

		test("given a write killed in cow mode with no preload in its environment: should record the skip and leave the container and its log", async (ctx) => {
			ctx.skip(CGCOW_ABSENT, CGCOW_SKIP);
			const dir = make_dir();
			const write = await cow_write(dir, false);
			const target = await find_flush_target(write.writer.pid ?? -1);
			await kill_write(write.writer);
			const before = {
				wal: wal_size(write.container),
				container: digest(write.container),
			};
			vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
			if (target) await start_wal_flush(target);
			const found = await flush_records(
				join(dir, "state", "pi-codegraph", "wal-flush.jsonl"),
			);
			expect({
				preload: target?.preload,
				databases: target?.databases.map((db) => db.path),
				records: found.map(({ flush, why }) => ({ flush, why })),
				wal: wal_size(write.container),
				container: digest(write.container),
			}).toEqual({
				preload: undefined,
				databases: [write.container],
				records: [{ flush: "skipped", why: "cgcow not loaded" }],
				...before,
			});
		}, 60_000);
	},
);
