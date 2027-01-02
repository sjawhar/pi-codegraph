import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	clean_up,
	digest,
	flush_records,
	hold,
	make_dir,
	ROWS,
	track,
	until_ready,
	wal_size,
} from "./test_cgcow";
import {
	find_flush_target,
	start_wal_flush,
	WAL_FLOOR_BYTES,
} from "./wal_flush";

afterEach(() => {
	vi.unstubAllEnvs();
	clean_up();
});

/**
 * The installed cgcow layer, or a build of it (`sh build.sh <dir>` in
 * cybermonklabs/legion `packages/daemon/docker/codegraph/cgcow`) named by
 * CGCOW_DIR. CI has neither, so these rows skip there.
 */
const CGCOW_DIR = process.env.CGCOW_DIR ?? "/opt/codegraph/libexec/cgcow";
const CGCOW_ABSENT = !existsSync(join(CGCOW_DIR, "cgcow.so"));
const CGCOW_SKIP = `no cgcow.so in ${CGCOW_DIR}; set CGCOW_DIR to a cgcow build`;

/**
 * NODE_OPTIONS as CodeGraph's launcher writes it in the worker image
 * (cybermonklabs/legion `packages/daemon/docker/codegraph/codegraph-launcher.sh`:
 * `--require="$libexec/cgcow/preload.cjs"`), quotes included.
 */
const LAUNCHER_NODE_OPTIONS = `--require="${join(CGCOW_DIR, "preload.cjs")}"`;

/**
 * A cow index over a base with an empty table `t`, then a write under the
 * launcher's NODE_OPTIONS that commits {@link ROWS} rows through cgcow with
 * the automatic checkpoint off and stays alive, holding the container open.
 */
const cow_write = async (dir: string) => {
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
	const writer = track(
		spawn(
			process.execPath,
			[
				"-e",
				`const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
const insert = db.prepare("INSERT INTO t VALUES (?)");
db.exec("BEGIN");
for (let i = 0; i < ${ROWS}; i++) insert.run(require("node:crypto").randomBytes(4096));
db.exec("COMMIT");
console.log("ready");
setInterval(() => {}, 60_000);`,
				pointer,
			],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, NODE_OPTIONS: LAUNCHER_NODE_OPTIONS },
			},
		),
	);
	await until_ready(writer, "the cow write");
	return { base, pointer, container, writer };
};

/** Rows in `t` and the integrity check, read through cgcow. */
const read_through_cgcow = (pointer: string) =>
	JSON.parse(
		spawnSync(
			process.execPath,
			[
				"-e",
				`const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true });
process.stdout.write(JSON.stringify({
	rows: db.prepare("SELECT count(*) AS n FROM t").get().n,
	integrity: db.prepare("PRAGMA integrity_check").get().integrity_check,
}));`,
				pointer,
			],
			{
				encoding: "utf8",
				env: { ...process.env, NODE_OPTIONS: LAUNCHER_NODE_OPTIONS },
			},
		).stdout,
	) as { rows: number; integrity: string };

/** Stops `writer` by SIGKILL, as the runner's stop leaves a write. */
const kill_write = async (writer: ChildProcess) => {
	const exited = once(writer, "exit");
	writer.kill("SIGKILL");
	await exited;
};

describe.skipIf(process.platform !== "linux")(
	"start_wal_flush() with the cgcow layer",
	() => {
		test("given a write killed in cow mode under the launcher's NODE_OPTIONS: should flush the container's log through cgcow", async (ctx) => {
			ctx.skip(CGCOW_ABSENT, CGCOW_SKIP);
			const dir = make_dir();
			const write = await cow_write(dir);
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
				cgcow: target?.cgcow,
				databases: target?.databases.map((db) => db.path),
				records: found.map(({ flush, wal_before, wal_after }) => ({
					flush,
					wal_before,
					wal_after,
				})),
				wal: wal_size(write.container),
				base: digest(write.base),
				read: read_through_cgcow(write.pointer),
			}).toEqual({
				cgcow: realpathSync(join(CGCOW_DIR, "cgcow.so")),
				databases: [write.container],
				records: [
					{ flush: "checkpoint", wal_before: before.wal, wal_after: 0 },
				],
				wal: 0,
				base: before.base,
				read: { rows: ROWS, integrity: "ok" },
			});
		}, 120_000);

		test("given a killed cow write's container held by a process without cgcow: should record the skip and leave the container and its log", async (ctx) => {
			ctx.skip(CGCOW_ABSENT, CGCOW_SKIP);
			const dir = make_dir();
			const write = await cow_write(dir);
			await kill_write(write.writer);
			const holder = await hold({ rw: [write.container] });
			const target = await find_flush_target(holder.pid ?? -1);
			const before = {
				wal: wal_size(write.container),
				container: digest(write.container),
			};
			expect(before.wal).toBeGreaterThan(WAL_FLOOR_BYTES);
			vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
			if (target) await start_wal_flush(target);
			const found = await flush_records(
				join(dir, "state", "pi-codegraph", "wal-flush.jsonl"),
			);
			expect({
				cgcow: target?.cgcow,
				databases: target?.databases.map((db) => db.path),
				records: found.map(({ flush, why }) => ({ flush, why })),
				wal: wal_size(write.container),
				container: digest(write.container),
			}).toEqual({
				cgcow: undefined,
				databases: [write.container],
				records: [{ flush: "skipped", why: "cgcow not loaded" }],
				...before,
			});
		}, 120_000);
	},
);
