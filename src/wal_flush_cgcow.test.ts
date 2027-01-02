import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	CONTAINER,
	clean_up,
	digest,
	fake_container,
	flush_records,
	hold,
	identity,
	killed_write,
	make_dir,
	records,
	run_flush_script,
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

/** A file named `cgcow.so` that is no shared object, so it cannot load. */
const broken_cgcow = (dir: string) => {
	const so = join(dir, "lib", "cgcow.so");
	mkdirSync(join(dir, "lib"));
	writeFileSync(so, Buffer.alloc(4096, "not a shared object\n"));
	return so;
};

/** The container's bytes and log size, and the flush's outcome. */
const state = (container: string, log: string) => ({
	container: digest(container),
	wal: wal_size(container),
	records: records(log).map(({ flush, why }) => ({ flush, why })),
});

describe.skipIf(process.platform !== "linux")(
	"find_flush_target() in cgcow's cow mode",
	() => {
		test("given a process with a container open and a cgcow.so mapped: should name the container and that cgcow.so", async () => {
			const dir = make_dir();
			const so = broken_cgcow(dir);
			const container = join(dir, ".codegraph", CONTAINER);
			for (const suffix of ["", "-wal", "-shm", ".base"])
				writeFileSync(`${container}${suffix}`, "");
			const holder = await hold({
				rw: [container, `${container}-wal`, `${container}-shm`],
				ro: [`${container}.base`],
				mapped: [so],
			});
			expect(await find_flush_target(holder.pid ?? -1)).toMatchObject({
				cgcow: so,
				databases: [{ path: container, ...identity(container) }],
			});
		});

		test("given the store's base, named codegraph.db, open read-only beside the container: should name only the container", async () => {
			const dir = make_dir();
			const container = join(dir, ".codegraph", CONTAINER);
			const store_base = join(dir, "store", "codegraph.db");
			mkdirSync(join(dir, "store"));
			writeFileSync(container, "");
			writeFileSync(store_base, "");
			const holder = await hold({ rw: [container], ro: [store_base] });
			expect(
				(await find_flush_target(holder.pid ?? -1))?.databases.map(
					(db) => db.path,
				),
			).toEqual([container]);
		});

		test("given a process with a container open and no cgcow.so mapped: should name no cgcow.so", async () => {
			const dir = make_dir();
			const container = join(dir, ".codegraph", CONTAINER);
			writeFileSync(container, "");
			const holder = await hold({ rw: [container] });
			const target = await find_flush_target(holder.pid ?? -1);
			expect({
				cgcow: target?.cgcow,
				databases: target?.databases.map((db) => db.path),
			}).toEqual({ cgcow: undefined, databases: [container] });
		});
	},
);

describe.skipIf(process.platform !== "linux")(
	"WAL_FLUSH_SCRIPT in cgcow's cow mode",
	() => {
		test("given a container and no cgcow.so: should record the skip and leave the container and its log", () => {
			const dir = make_dir();
			const container = fake_container(dir);
			const log = join(dir, "state", "wal-flush.jsonl");
			const before = state(container, log);
			expect(before.wal).toBeGreaterThan(WAL_FLOOR_BYTES);
			run_flush_script(container, log);
			expect(state(container, log)).toEqual({
				...before,
				records: [{ flush: "skipped", why: "cgcow not loaded" }],
			});
		});

		test("given a file by the container's name with a damaged header and no cgcow.so: should record the skip and leave it and its log", () => {
			const dir = make_dir();
			const container = fake_container(dir, false);
			const log = join(dir, "state", "wal-flush.jsonl");
			const before = state(container, log);
			expect(before.wal).toBeGreaterThan(WAL_FLOOR_BYTES);
			run_flush_script(container, log);
			expect(state(container, log)).toEqual({
				...before,
				records: [{ flush: "skipped", why: "cgcow not loaded" }],
			});
		});

		test("given a container and a cgcow.so that does not load: should record why and leave the container and its log", () => {
			const dir = make_dir();
			const container = fake_container(dir);
			const log = join(dir, "state", "wal-flush.jsonl");
			const before = state(container, log);
			run_flush_script(container, log, broken_cgcow(dir));
			expect({
				...state(container, log),
				error: records(log)[0]?.error,
			}).toEqual({
				...before,
				records: [{ flush: "skipped", why: "cgcow did not load" }],
				error: expect.stringContaining("cgcow.so"),
			});
		});

		test("given a plain database and a cgcow.so that does not load: should flush its log without cgcow", () => {
			const dir = make_dir();
			const db = killed_write(join(dir, ".codegraph", "codegraph.db"));
			const log = join(dir, "state", "wal-flush.jsonl");
			expect(wal_size(db)).toBeGreaterThan(WAL_FLOOR_BYTES);
			run_flush_script(db, log, broken_cgcow(dir));
			expect({
				wal: wal_size(db),
				flush: records(log).map((r) => r.flush),
			}).toEqual({ wal: 0, flush: ["checkpoint"] });
		});
	},
);

describe.skipIf(process.platform !== "linux")(
	"start_wal_flush() in cgcow's cow mode",
	() => {
		test("given a target with a cgcow.so: should hand that cgcow.so to the flush", async () => {
			const dir = make_dir();
			const container = fake_container(dir);
			vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
			await start_wal_flush({
				runtime: process.execPath,
				cgcow: broken_cgcow(dir),
				databases: [{ path: container, ...identity(container) }],
			});
			const found = await flush_records(
				join(dir, "state", "pi-codegraph", "wal-flush.jsonl"),
			);
			expect(found.map(({ flush, why }) => ({ flush, why }))).toEqual([
				{ flush: "skipped", why: "cgcow did not load" },
			]);
		}, 60_000);
	},
);
