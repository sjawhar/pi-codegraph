import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	guarded_extension,
	install_test_cli,
} from "../test/guarded_cli_fixture";
import { prepare_index_target } from "./index_target";
import { WAL_FLUSH_SCRIPT } from "./wal_flush";

// The tests call flock(1) by its path, so a wrapper on PATH sees only the code under test.
const REAL_FLOCK = spawnSync("sh", ["-c", "command -v flock"], {
	encoding: "utf8",
}).stdout.trim();
const MARKER = "codegraph.db.retirement";

/** Commits one frame with the automatic checkpoint off, then dies: the log and -shm stay. */
const KILLED_WRITER = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
db.exec("CREATE TABLE IF NOT EXISTS t (x BLOB)");
db.exec("INSERT INTO t VALUES (zeroblob(4096))");
process.kill(process.pid, "SIGKILL");
`;

let fixture: string | undefined;
afterEach(() => {
	vi.unstubAllEnvs();
	if (fixture !== undefined) {
		rmSync(fixture, { recursive: true, force: true });
		fixture = undefined;
	}
});

const make_fixture = () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "codegraph-lock-")));
	fixture = dir;
	return dir;
};

type Workspace = {
	readonly dir: string;
	readonly index: string;
	readonly db: string;
	readonly dev: string;
	readonly ino: string;
	readonly log: string;
};

const make_workspace = (): Workspace => {
	const dir = make_fixture();
	const index = join(dir, ".codegraph");
	mkdirSync(index);
	const db = join(index, "codegraph.db");
	spawnSync(process.execPath, ["-e", KILLED_WRITER, db], { stdio: "ignore" });
	const st = statSync(db, { bigint: true });
	return {
		dir,
		index,
		db,
		dev: String(st.dev),
		ino: String(st.ino),
		log: join(dir, "wal-flush.jsonl"),
	};
};

const flush_argv = (ws: Workspace) => [
	"-e",
	WAL_FLUSH_SCRIPT,
	ws.db,
	ws.dev,
	ws.ino,
	"0",
	ws.log,
	"0",
	guarded_extension(),
];

// SQLite removes the log when the last connection closes after a checkpoint.
const wal_bytes = (db: string) =>
	existsSync(`${db}-wal`) ? statSync(`${db}-wal`).size : 0;

const records = (log: string): Record<string, unknown>[] =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>)
		: [];

/** One exclusive nonblocking lock as `retire-index` takes it, released at once. */
const retirement_lock = (path: string) => {
	const result = spawnSync(REAL_FLOCK, ["-xn", "-E", "99", path, "true"], {
		encoding: "utf8",
	});
	if (result.status === 0) return "taken";
	if (result.status === 99) return "refused";
	throw new Error(`flock ${path} exited ${result.status}: ${result.stderr}`);
};

const identity = (path: string) => {
	const st = statSync(path, { bigint: true });
	return `${st.dev}:${st.ino}`;
};

const opens = (pid: number, path: string) => {
	try {
		return readdirSync(`/proc/${pid}/fd`).some((fd) => {
			try {
				return readlinkSync(`/proc/${pid}/fd/${fd}`) === path;
			} catch {
				return false;
			}
		});
	} catch {
		return false;
	}
};

// Another process's descriptors and files raise no event here, so poll them.
const until = async (what: string, ready: () => boolean, ms = 5000) => {
	const deadline = performance.now() + ms;
	while (!ready()) {
		if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
		await wait(5);
	}
};

/**
 * Puts a `flock` on PATH that runs the real one, then, the first time it has
 * locked `trigger` on descriptor 3, runs `replace`: an entry changes after its
 * lock is taken and before the final identity check.
 */
const replace_after_lock = (dir: string, trigger: string, replace: string) => {
	const bin = join(dir, "bin");
	const fired = join(bin, "fired");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "flock"),
		`#!/bin/sh
held=$(readlink /proc/$$/fd/3 2>/dev/null)
'${REAL_FLOCK}' "$@"
status=$?
if [ "$status" -eq 0 ] && [ "$held" = '${trigger}' ] && [ ! -e '${fired}' ]; then
	: > '${fired}'
	${replace}
fi
exit "$status"
`,
		{ mode: 0o700 },
	);
	return { path: `${bin}${delimiter}${process.env.PATH ?? ""}`, fired };
};

/** Renames the directory away and moves every entry into a new one: only the directory inode changes. */
const replace_directory = (index: string) =>
	`mv '${index}' '${index}.old' && mkdir '${index}' && for f in '${index}.old'/*; do mv "$f" '${index}/'; done`;

const replace_file = (path: string) =>
	`mv '${path}' '${path}.old' && : > '${path}'`;

describe.skipIf(process.platform !== "linux")("WAL_FLUSH_SCRIPT", () => {
	test("given the flush holds the database: should refuse each retirement lock until it exits", async () => {
		const ws = make_workspace();
		const ready = join(ws.dir, "snapshot-ready");
		// A read snapshot keeps TRUNCATE in its one-second busy wait with the database open.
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
		let flusher: ChildProcess | undefined;
		try {
			await until("the reader holds a snapshot", () => existsSync(ready));
			// A frame after the snapshot, which TRUNCATE must wait for.
			spawnSync(process.execPath, ["-e", KILLED_WRITER, ws.db], {
				stdio: "ignore",
			});
			const files = [ws.db, `${ws.db}-wal`, `${ws.db}-shm`];
			const before = files.map(identity);
			flusher = spawn(process.execPath, flush_argv(ws), { stdio: "ignore" });
			const exited = once(flusher, "exit");
			const pid = flusher.pid ?? 0;
			// SQLite opens the log only after the locks and the identity check.
			await until("the flush opens the WAL", () => opens(pid, `${ws.db}-wal`));
			flusher.kill("SIGSTOP");
			const locks = {
				"index directory": ws.index,
				sidecar: `${ws.db}.flock`,
				"database inode": ws.db,
			};
			const held = Object.fromEntries(
				Object.entries(locks).map(([name, path]) => [
					name,
					retirement_lock(path),
				]),
			);
			const held_files = files.map(identity);
			flusher.kill("SIGCONT");
			await exited;
			expect({ held, held_files }).toEqual({
				held: {
					"index directory": "refused",
					sidecar: "refused",
					"database inode": "refused",
				},
				held_files: before,
			});
			expect(
				Object.fromEntries(
					Object.entries(locks).map(([name, path]) => [
						name,
						retirement_lock(path),
					]),
				),
			).toEqual({
				"index directory": "taken",
				sidecar: "taken",
				"database inode": "taken",
			});
		} finally {
			flusher?.kill("SIGKILL");
			reader.kill("SIGKILL");
		}
	}, 15000);

	test.each([
		{
			entry: "index directory",
			replace: (ws: Workspace) => replace_directory(ws.index),
		},
		{
			entry: "sidecar",
			replace: (ws: Workspace) => replace_file(`${ws.db}.flock`),
		},
		{
			entry: "database, by a FIFO",
			replace: (ws: Workspace) =>
				`mv '${ws.db}' '${ws.db}.old' && mkfifo '${ws.db}'`,
		},
	])("given the $entry is replaced after the sidecar lock: should leave the WAL and say why", ({
		replace,
	}) => {
		const ws = make_workspace();
		const before = wal_bytes(ws.db);
		const wrapper = replace_after_lock(ws.dir, `${ws.db}.flock`, replace(ws));
		const result = spawnSync(process.execPath, flush_argv(ws), {
			stdio: "ignore",
			env: { ...process.env, PATH: wrapper.path },
			timeout: 5000,
		});
		expect({
			status: result.status,
			fired: existsSync(wrapper.fired),
			wal: wal_bytes(ws.db),
			records: records(ws.log),
		}).toMatchObject({
			status: 0,
			fired: true,
			wal: before,
			records: [{ flush: "skipped", why: expect.any(String) }],
		});
	}, 15000);

	test.each([
		{
			state: "a retirement marker",
			make: (ws: Workspace) => writeFileSync(join(ws.index, MARKER), ""),
			clear: (ws: Workspace) => unlinkSync(join(ws.index, MARKER)),
		},
		{
			state: "a recovery link",
			make: (ws: Workspace) => linkSync(ws.db, join(ws.index, "recovery.db")),
			clear: (ws: Workspace) => unlinkSync(join(ws.index, "recovery.db")),
		},
	])("given $state: should leave the WAL and say why until it is gone", ({
		make,
		clear,
	}) => {
		const ws = make_workspace();
		const before = wal_bytes(ws.db);
		make(ws);
		expect(
			spawnSync(process.execPath, flush_argv(ws), { stdio: "ignore" }).status,
		).toBe(0);
		expect({ wal: wal_bytes(ws.db), records: records(ws.log) }).toMatchObject({
			wal: before,
			records: [{ flush: "skipped", why: expect.any(String) }],
		});
		clear(ws);
		expect(
			spawnSync(process.execPath, flush_argv(ws), { stdio: "ignore" }).status,
		).toBe(0);
		expect({
			wal: wal_bytes(ws.db),
			flush: records(ws.log).map((r) => r.flush),
		}).toEqual({ wal: 0, flush: ["skipped", "checkpoint"] });
	}, 15000);
});

describe.skipIf(process.platform !== "linux")("prepare_index_target()", () => {
	// A nested index without CodeGraph's schema, under an initialized one: a
	// readable nested schema selects the outer index, an unknown one the nested.
	const make_checkouts = (symlink = false) => {
		const dir = make_fixture();
		vi.stubEnv("CODEGRAPH_DIR", undefined);
		const launcher = install_test_cli(join(dir, "bundle"), "");
		vi.stubEnv(
			"PATH",
			`${dirname(launcher)}${delimiter}${process.env.PATH ?? ""}`,
		);
		const nested = join(dir, "nested");
		const inner_index = join(nested, ".codegraph");
		const outer_index = join(dir, ".codegraph");
		mkdirSync(inner_index, { recursive: true });
		mkdirSync(outer_index);
		const inner_db = join(inner_index, "codegraph.db");
		const physical_db = symlink
			? join(dir, "other-checkout", ".codegraph", "codegraph.db")
			: inner_db;
		for (const [path, table] of [
			[physical_db, "other"],
			[join(outer_index, "codegraph.db"), "nodes"],
		] as const) {
			mkdirSync(dirname(path), { recursive: true });
			const db = new DatabaseSync(path);
			db.exec(`CREATE TABLE ${table}(n INTEGER)`);
			db.close();
		}
		if (symlink) symlinkSync(physical_db, inner_db);
		const select = async () =>
			(
				await prepare_index_target(
					["unlock", nested],
					dir,
					new AbortController().signal,
				)
			).directory;
		return { dir, inner_index, outer_index, inner_db, physical_db, select };
	};

	test.each([
		{
			entry: "index directory",
			symlink: false,
			replace: (c: { physical_db: string }) =>
				replace_directory(dirname(c.physical_db)),
		},
		{
			entry: "sidecar",
			symlink: false,
			replace: (c: { physical_db: string }) =>
				replace_file(`${c.physical_db}.flock`),
		},
		{
			entry: "original spelling",
			symlink: true,
			replace: (c: { dir: string; inner_db: string }) => {
				const retarget = join(c.dir, "third-checkout", "codegraph.db");
				mkdirSync(dirname(retarget));
				const db = new DatabaseSync(retarget);
				db.exec("CREATE TABLE other(n INTEGER)");
				db.close();
				return `ln -sfn '${retarget}' '${c.inner_db}'`;
			},
		},
	])("given the $entry is replaced after the sidecar lock: should leave the schema unknown", async ({
		symlink,
		replace,
	}) => {
		const checkouts = make_checkouts(symlink);
		const wrapper = replace_after_lock(
			checkouts.dir,
			`${checkouts.physical_db}.flock`,
			replace(checkouts),
		);
		vi.stubEnv("PATH", wrapper.path);
		const replaced = await checkouts.select();
		expect(existsSync(wrapper.fired)).toBe(true);
		expect([replaced, await checkouts.select()]).toEqual([
			checkouts.inner_index,
			checkouts.outer_index,
		]);
	}, 10000);

	test.each([
		{
			state: "a retirement marker",
			symlink: false,
			make: (db: string) => writeFileSync(join(dirname(db), MARKER), ""),
			clear: (db: string) => unlinkSync(join(dirname(db), MARKER)),
		},
		{
			state: "a marker at a symlink target",
			symlink: true,
			make: (db: string) => writeFileSync(join(dirname(db), MARKER), ""),
			clear: (db: string) => unlinkSync(join(dirname(db), MARKER)),
		},
		{
			state: "a recovery link",
			symlink: false,
			make: (db: string) => linkSync(db, join(dirname(db), "recovery.db")),
			clear: (db: string) => unlinkSync(join(dirname(db), "recovery.db")),
		},
	])("given $state: should leave the schema unknown until it is gone", async ({
		symlink,
		make,
		clear,
	}) => {
		const checkouts = make_checkouts(symlink);
		make(checkouts.physical_db);
		const pending = await checkouts.select();
		clear(checkouts.physical_db);
		expect([pending, await checkouts.select()]).toEqual([
			checkouts.inner_index,
			checkouts.outer_index,
		]);
	}, 10000);
});
