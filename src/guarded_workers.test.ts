import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { install_test_cli } from "../test/guarded_cli_fixture";
import {
	retirement_overlay_cli,
	run_overlay_fixture,
} from "../test/retirement_overlay_fixture";
import { setup } from "../test/shared_index_fixture";
import { call_context } from "./call_context";
import { prepare_index_target } from "./index_target";
import { WAL_FLOOR_BYTES, WAL_FLUSH_SCRIPT } from "./wal_flush";

let scratch: string | undefined;
afterEach(() => {
	vi.unstubAllEnvs();
	if (scratch) rmSync(scratch, { recursive: true, force: true });
});

type Worker = "flush" | "probe";
const WORKERS = ["flush", "probe"] as const;

function make_db(
	path: string,
	worker: Worker,
	schema = "other",
	wal = worker === "flush",
) {
	mkdirSync(dirname(path), { recursive: true });
	if (wal) {
		const writer = spawnSync(
			process.execPath,
			[
				"-e",
				`
const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
db.exec("CREATE TABLE " + process.argv[2] + " (data BLOB); INSERT INTO " + process.argv[2] + " VALUES (zeroblob(5000000))");
process.kill(process.pid, "SIGKILL");
`,
				path,
				schema,
			],
			{ encoding: "utf8" },
		);
		expect(writer.signal, writer.stderr).toBe("SIGKILL");
	} else {
		const db = new DatabaseSync(path);
		db.exec(`CREATE TABLE ${schema}(n INTEGER)`);
		db.close();
	}
}

function fixture(worker: Worker, guarded = true, checkout?: string, cli = "") {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi codegraph-vfs-")));
	scratch = dir;
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	const launcher = install_test_cli(join(dir, "bundle"), cli, guarded);
	vi.stubEnv("PATH", `${dirname(launcher)}:${process.env.PATH ?? ""}`);
	const nested = checkout ?? join(dir, "nested");
	const index = join(nested, ".codegraph");
	const outer = join(dir, ".codegraph");
	const db = join(index, "codegraph.db");
	const log = join(dir, "flush.jsonl");
	make_db(db, worker, "other", checkout !== undefined || worker === "flush");
	const parent = checkout ? join(dirname(checkout), ".codegraph") : outer;
	if (worker === "probe")
		make_db(join(parent, "codegraph.db"), worker, "nodes");
	const { dev, ino } = statSync(db, { bigint: true });
	const abort = new AbortController();
	const start = async (prelude = ""): Promise<unknown> => {
		if (worker === "probe") {
			const args = ["unlock", nested];
			// A call without the shared configuration, as another session's: a
			// shared unlock takes a ready overlay's directory and opens no legacy
			// database.
			const env = { ...process.env, CODEGRAPH_SHARED_CONFIG: undefined };
			const context = await call_context(args, dir, env, abort.signal);
			return (await prepare_index_target(args, context, abort.signal))
				.directory;
		}
		const extension = join(
			dir,
			"bundle",
			"lib",
			"dist",
			"db",
			"codegraph-fts-scorer.so",
		);
		const child = spawn(
			process.execPath,
			[
				"-e",
				prelude + WAL_FLUSH_SCRIPT,
				db,
				String(dev),
				String(ino),
				String(WAL_FLOOR_BYTES),
				log,
				"0",
				extension,
			],
			{ stdio: "ignore" },
		);
		const [code] = await once(child, "exit");
		expect(code).toBe(0);
		return JSON.parse(readFileSync(log, "utf8").trim());
	};
	const barrier = (
		phase:
			| "BEFORE_OPEN"
			| "CONSTRUCTED"
			| "AFTER_OPEN"
			| "BEFORE_PROVENANCE"
			| "AFTER_WAL_OPEN",
	) => {
		const path = join(dir, phase);
		vi.stubEnv(`PI_CODEGRAPH_TEST_${phase}`, path);
		return {
			async reached(done: Promise<unknown>) {
				const deadline = performance.now() + 15000;
				let finished = false;
				void done.then(
					() => {
						finished = true;
					},
					() => {
						finished = true;
					},
				);
				while (!existsSync(path) && !finished && performance.now() < deadline)
					await wait(5);
				return existsSync(path)
					? Number(readFileSync(path, "utf8"))
					: undefined;
			},
			release: () => writeFileSync(`${path}.release`, ""),
		};
	};
	return {
		dir,
		index,
		outer: parent,
		db,
		abort,
		start,
		barrier,
		dev,
		ino,
		launcher,
	};
}

function take_exclusive(path: string) {
	const fd = openSync(path, "r");
	try {
		const result = spawnSync("flock", ["-xn", "-E", "75", "3"], {
			stdio: ["ignore", "ignore", "pipe", fd],
			encoding: "utf8",
		});
		expect([0, 75], result.stderr).toContain(result.status);
		return result.status === 0;
	} finally {
		closeSync(fd);
	}
}

function database_descriptors(pid: number, dev: bigint, ino: bigint) {
	return readdirSync(`/proc/${pid}/fd`).filter((fd) => {
		const st = statSync(`/proc/${pid}/fd/${fd}`, {
			bigint: true,
			throwIfNoEntry: false,
		});
		return st?.dev === dev && st.ino === ino;
	}).length;
}

function wal_size(db: string) {
	return statSync(`${db}-wal`, { throwIfNoEntry: false })?.size ?? 0;
}

function unknown_result(worker: Worker, index: string) {
	return worker === "flush"
		? expect.objectContaining({ flush: "skipped" })
		: index;
}

describe.skipIf(process.platform !== "linux")("legacy SQLite workers", () => {
	test.each(
		WORKERS,
	)("given the %s is paused after open: should hold the retirement locks until SQLite closes", async (worker) => {
		const shared = setup();
		mkdirSync(join(shared.root, ".git"));
		const answer = randomUUID();
		const ws = fixture(
			worker,
			true,
			shared.root,
			retirement_overlay_cli(answer, shared.store),
		);
		const sidecar = `${ws.db}.flock`;
		writeFileSync(sidecar, "");
		const paths = [ws.index, sidecar, ws.db];
		if (worker === "flush") {
			const mutation = `${ws.db}.mutation`;
			writeFileSync(mutation, "");
			paths.push(mutation);
		}
		expect(paths.map(take_exclusive)).toEqual(paths.map(() => true));
		expect(wal_size(ws.db)).toBeGreaterThan(WAL_FLOOR_BYTES);
		const files = [ws.db, `${ws.db}-wal`, `${ws.db}-shm`];
		const identities = () =>
			files.map((file) => {
				const { dev, ino } = statSync(file, { bigint: true });
				return { dev, ino };
			});
		const original = identities();
		const status = () =>
			JSON.parse(run_overlay_fixture(ws.launcher, "status", shared.root));
		expect(status()).toMatchObject({ initialized: false });
		// The overlay is ready before the worker opens the legacy database.
		run_overlay_fixture(ws.launcher, "init", shared.root);
		expect(status()).toMatchObject({
			mode: "shared",
			state: "ready",
			initialized: true,
		});
		expect(await shared.run()).toEqual({ exit: 0, text: answer });
		expect(identities()).toEqual(original);
		const after_open = ws.barrier("AFTER_OPEN");
		const after_wal = ws.barrier("AFTER_WAL_OPEN");
		const done = ws.start();
		let result: unknown;
		try {
			const pid = await after_open.reached(done);
			if (!pid)
				throw new Error(
					`Exited before opening SQLite: ${JSON.stringify(await done)}`,
				);
			// The ready overlay answers while the worker holds the legacy database.
			expect(await shared.run()).toEqual({ exit: 0, text: answer });
			expect(identities()).toEqual(original);
			expect(database_descriptors(pid, ws.dev, ws.ino)).toBe(1);
			expect(paths.map(take_exclusive)).toEqual(paths.map(() => false));
			after_open.release();

			expect(await after_wal.reached(done)).toBe(pid);
			expect(paths.map(take_exclusive)).toEqual(paths.map(() => false));
			expect(identities()).toEqual(original);
			expect(
				original.map(({ dev, ino }) => database_descriptors(pid, dev, ino)),
			).toEqual([1, 1, 1]);
		} finally {
			after_open.release();
			after_wal.release();
			result = await done;
		}
		expect(paths.map(take_exclusive)).toEqual(paths.map(() => true));
		if (worker === "flush") {
			expect(result).toMatchObject({
				flush: "checkpoint",
				busy: 0,
				wal_after: 0,
			});
			expect(wal_size(ws.db)).toBe(0);
		} else {
			expect(result).toBe(ws.outer);
		}
	}, 45000);

	test.each(
		WORKERS,
	)("given a replacement is renamed onto the database after %s opens: should refuse before using the replacement", async (worker) => {
		const ws = fixture(worker);
		const replacement = join(ws.dir, "replacement.db");
		make_db(replacement, "probe");
		const contents = readFileSync(replacement);
		const barrier = ws.barrier("AFTER_OPEN");
		const done = ws.start();
		try {
			expect(await barrier.reached(done)).toBeGreaterThan(0);
			renameSync(replacement, ws.db);
		} finally {
			barrier.release();
		}
		expect(await done).toEqual(unknown_result(worker, ws.index));
		expect(readFileSync(ws.db)).toEqual(contents);
	}, 45000);

	test.each(
		WORKERS.flatMap((worker) => [
			{ worker, swap: "directory" },
			{ worker, swap: "inode" },
		]),
	)("given a database $swap swap before the $worker constructor: should never open the replacement", async ({
		worker,
		swap,
	}) => {
		const ws = fixture(worker);
		const slot = swap === "directory" ? ws.index : ws.db;
		const replacement = join(ws.dir, "replacement");
		const parked = join(ws.dir, "parked");
		const replacement_db =
			swap === "directory" ? join(replacement, "codegraph.db") : replacement;
		make_db(replacement_db, "probe");
		const { dev, ino } = statSync(replacement_db, { bigint: true });
		const before = ws.barrier("BEFORE_OPEN");
		const constructed = ws.barrier("CONSTRUCTED");
		const done = ws.start();
		try {
			expect(await before.reached(done)).toBeGreaterThan(0);
			renameSync(slot, parked);
			renameSync(replacement, slot);
			try {
				before.release();
				const pid = await constructed.reached(done);
				if (!pid) throw new Error("SQLite constructor was not observed");
				expect(database_descriptors(pid, ws.dev, ws.ino)).toBe(
					swap === "directory" ? 1 : 0,
				);
				expect(database_descriptors(pid, dev, ino)).toBe(0);
			} finally {
				constructed.release();
				await done;
				renameSync(slot, replacement);
				renameSync(parked, slot);
			}
		} finally {
			before.release();
			constructed.release();
		}
		expect(await done).toEqual(unknown_result(worker, ws.index));
	}, 45000);

	test("given the path changes after the JavaScript checks: should refuse the moved SQLite connection", async () => {
		const ws = fixture("probe");
		const replacement = join(ws.dir, "replacement.db");
		make_db(replacement, "probe", "nodes");
		const provenance = ws.barrier("BEFORE_PROVENANCE");
		const done = ws.start();
		try {
			expect(await provenance.reached(done)).toBeGreaterThan(0);
			renameSync(replacement, ws.db);
		} finally {
			provenance.release();
		}
		expect(await done).toBe(ws.index);
	}, 45000);

	test("given an uninit-style detach before the flush opens SQLite: should leave the recreated slot empty", async () => {
		const ws = fixture("flush");
		const parked = join(ws.dir, "parked");
		const before = ws.barrier("BEFORE_OPEN");
		const done = ws.start();
		try {
			expect(await before.reached(done)).toBeGreaterThan(0);
			renameSync(ws.index, parked);
			unlinkSync(join(parked, "codegraph.db"));
			mkdirSync(ws.index);
		} finally {
			before.release();
		}
		expect({ result: await done, files: readdirSync(ws.index) }).toEqual({
			result: unknown_result("flush", ws.index),
			files: [],
		});
		expect(existsSync(join(parked, "codegraph.db"))).toBe(false);
	}, 45000);

	test.each(
		WORKERS,
	)("given the database itself is a mount point: should refuse the %s", async (worker) => {
		const ws = fixture(worker);
		const mountinfo = join(ws.dir, "mountinfo");
		const mountpoint = ws.db.replaceAll(" ", "\\040");
		writeFileSync(
			mountinfo,
			`162 39 259:1 /example ${mountpoint} rw - ext4 /dev/example rw\n`,
		);
		vi.stubEnv("PI_CODEGRAPH_TEST_MOUNTINFO", mountinfo);
		const wal_before = wal_size(ws.db);
		expect(await ws.start()).toEqual(unknown_result(worker, ws.index));
		expect(wal_size(ws.db)).toBe(wal_before);
	}, 15000);

	test("given the CLI extension is missing: should skip the legacy checkpoint", async () => {
		const ws = fixture("flush", false);
		const wal_before = wal_size(ws.db);
		expect(await ws.start()).toMatchObject({
			flush: "skipped",
			why: expect.stringMatching(/verify.*lock/i),
		});
		expect(wal_size(ws.db)).toBe(wal_before);
		expect(existsSync(`${ws.db}.flock`)).toBe(false);
	}, 15000);

	test("given a non-Linux runtime without procfs: should skip the legacy flush", async () => {
		const ws = fixture("flush");
		const wal_before = wal_size(ws.db);
		const result = await ws.start(`
Object.defineProperty(process, "platform", { value: "darwin" });
const read_dir = require("node:fs").readdirSync;
require("node:fs").readdirSync = (path, ...args) => {
	if (path === "/proc") throw new Error("procfs is unavailable");
	return read_dir(path, ...args);
};
`);
		expect(result).toMatchObject({
			flush: "skipped",
			why: expect.stringMatching(/verify.*lock/i),
		});
		expect(wal_size(ws.db)).toBe(wal_before);
	}, 15000);

	test("given an abort after the probe opens SQLite: should kill the probe and release its locks", async () => {
		const ws = fixture("probe");
		const barrier = ws.barrier("AFTER_OPEN");
		const done = ws.start();
		try {
			const pid = await barrier.reached(done);
			expect(pid).toBeGreaterThan(0);
			const rejected = expect(done).rejects.toMatchObject({
				name: "AbortError",
			});
			ws.abort.abort();
			await rejected;
			await expect
				.poll(() => existsSync(`/proc/${pid}`), { timeout: 5000 })
				.toBe(false);
			expect([ws.index, `${ws.db}.flock`, ws.db].map(take_exclusive)).toEqual([
				true,
				true,
				true,
			]);
		} finally {
			barrier.release();
		}
	}, 45000);
});
