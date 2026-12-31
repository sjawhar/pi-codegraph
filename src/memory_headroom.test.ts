import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { MEMORY_SOURCES, memory_headroom, own_use } from "./memory_headroom";
import { cgroup_fixture, GIB, level, reset_gate } from "./test_gate";

let scratch: string | undefined;

afterEach(async () => {
	await reset_gate();
	if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	scratch = undefined;
});

function fixture_dir() {
	scratch = mkdtempSync(join(tmpdir(), "codegraph-memory-test-"));
	return scratch;
}

// Two levels: the mount's root has 14 GiB free, the session below it 6 GiB.
const nested = {
	"": level(32 * GIB, 20 * GIB),
	session: level(16 * GIB, 12 * GIB),
};

describe("own_use()", () => {
	const MIB = 1024 ** 2;
	// 16 MiB of shared memory mapped twice: status counts it once per mapping,
	// smaps_rollup's proportional count once.
	const status = `RssAnon:\t${100 * 1024} kB\nRssFile:\t${50 * 1024} kB\nRssShmem:\t${32 * 1024} kB\n`;
	const rollup = `Rss:\t${182 * 1024} kB\nPss_Anon:\t${100 * 1024} kB\nPss_File:\t${50 * 1024} kB\nPss_Shmem:\t${16 * 1024} kB\n`;
	for (const [label, files, held] of [
		["both files", { status, smaps_rollup: rollup }, 116 * MIB],
		["status alone", { status }, 132 * MIB],
		[
			"a smaps_rollup without proportional counts",
			{ status, smaps_rollup: `Rss:\t${182 * 1024} kB\n` },
			132 * MIB,
		],
	] as const)
		test(`given ${label}: should count anonymous and shared memory, each page once where it can`, async () => {
			const proc = join(fixture_dir(), "proc");
			mkdirSync(join(proc, "self"), { recursive: true });
			for (const [name, text] of Object.entries(files))
				writeFileSync(join(proc, "self", name), text);
			MEMORY_SOURCES.proc_root = proc;
			expect(await own_use()).toBe(held);
		});

	test("given neither file: should fall back to Node's resident size", async () => {
		MEMORY_SOURCES.proc_root = join(fixture_dir(), "proc");
		expect(await own_use()).toBeGreaterThan(0);
	});
});

describe("memory headroom", () => {
	test("given page cache in the cgroup: should count only the rest as in use", async () => {
		const root = cgroup_fixture(fixture_dir(), {
			"": level(10 * GIB, 8 * GIB),
		});
		expect(await memory_headroom()).toMatchObject({
			available: 4 * GIB,
			limit: 10 * GIB,
			used: 6 * GIB,
			source: root,
		});
	});

	test("given dirty page cache: should count it as in use", async () => {
		cgroup_fixture(fixture_dir(), {
			"": level(10 * GIB, 8 * GIB, 1.5 * GIB),
		});
		expect(await memory_headroom()).toMatchObject({
			available: 2.5 * GIB,
			used: 7.5 * GIB,
		});
	});

	test("given a memory.stat without dirty and writeback counts: should count no page cache as free", async () => {
		cgroup_fixture(fixture_dir(), {
			"": {
				max: 10 * GIB,
				current: 8 * GIB,
				stat: `active_file ${GIB}\ninactive_file ${GIB}\n`,
			},
		});
		expect(await memory_headroom()).toMatchObject({
			available: 2 * GIB,
			used: 8 * GIB,
		});
	});

	test("given a child cgroup whose memory.min protects memory: should not count that much page cache as free", async () => {
		const root = cgroup_fixture(fixture_dir(), {
			"": level(10 * GIB, 8 * GIB),
		});
		mkdirSync(join(root, "protected"));
		writeFileSync(join(root, "protected", "memory.min"), `${1.5 * GIB}\n`);
		writeFileSync(join(root, "protected", "memory.low"), "0\n");
		writeFileSync(join(root, "protected", "memory.current"), `${2 * GIB}\n`);
		expect(await memory_headroom()).toMatchObject({
			available: 2.5 * GIB,
			used: 7.5 * GIB,
		});
	});

	test("given a child cgroup that uses less than its memory.low: should count only what it uses as protected", async () => {
		const root = cgroup_fixture(fixture_dir(), {
			"": level(10 * GIB, 8 * GIB),
		});
		mkdirSync(join(root, "protected"));
		writeFileSync(join(root, "protected", "memory.min"), "0\n");
		writeFileSync(join(root, "protected", "memory.low"), `${1.5 * GIB}\n`);
		writeFileSync(join(root, "protected", "memory.current"), `${0.5 * GIB}\n`);
		expect(await memory_headroom()).toMatchObject({
			available: 3.5 * GIB,
			used: 6.5 * GIB,
		});
		// Control: a child whose use cannot be read keeps its whole protection.
		writeFileSync(join(root, "protected", "memory.current"), "unreadable\n");
		expect(await memory_headroom()).toMatchObject({ available: 2.5 * GIB });
	});

	test("given a cgroup mount rooted below the namespace's root: should read the member's own level", async () => {
		const root = cgroup_fixture(fixture_dir(), nested, {
			mount_root: "/tenant",
			membership: "/tenant/session",
		});
		expect(await memory_headroom()).toMatchObject({
			available: 6 * GIB,
			source: join(root, "session"),
		});
	});

	test("given the same levels with the mount at the namespace's root: should read the member's own level (control)", async () => {
		const root = cgroup_fixture(fixture_dir(), nested, {
			membership: "/session",
		});
		expect(await memory_headroom()).toMatchObject({
			available: 6 * GIB,
			source: join(root, "session"),
		});
	});

	test("given a membership outside the mount's root: should say it could not place the cgroup, not read the machine's memory", async () => {
		const dir = fixture_dir();
		const root = cgroup_fixture(dir, nested, {
			mount_root: "/tenant",
			membership: "/other/session",
		});
		// Where the mount point plus "../other/session" would land.
		const beside = join(dir, "other", "session");
		mkdirSync(beside, { recursive: true });
		writeFileSync(join(beside, "memory.max"), `${2 * GIB}\n`);
		writeFileSync(join(beside, "memory.current"), `${GIB}\n`);
		expect(await memory_headroom()).toEqual({
			unmeasured: `it could not place this process's memory cgroup: its cgroup /other/session is outside the cgroup2 mount at ${root}, whose root is /tenant`,
		});
	});

	test("given a /proc/self/cgroup with no cgroup2 line: should say it could not place the cgroup", async () => {
		const dir = fixture_dir();
		cgroup_fixture(dir, nested, { membership: "/session" });
		writeFileSync(join(dir, "proc", "self", "cgroup"), "1:memory:/session\n");
		expect(await memory_headroom()).toEqual({
			unmeasured: `it could not place this process's memory cgroup: ${join(dir, "proc", "self", "cgroup")} names no cgroup2 membership`,
		});
	});

	test("given no cgroup2 mount at the cgroup root: should say it could not place the cgroup", async () => {
		const dir = fixture_dir();
		const root = cgroup_fixture(dir, nested, { membership: "/session" });
		writeFileSync(
			join(dir, "proc", "self", "mountinfo"),
			"25 1 8:1 / / rw - ext4 /dev/root rw\n",
		);
		expect(await memory_headroom()).toEqual({
			unmeasured: `it could not place this process's memory cgroup: ${join(dir, "proc", "self", "mountinfo")} shows no cgroup2 mount at ${root}`,
		});
	});

	test("given a level with a limit whose memory.current cannot be read: should say it could not measure, not trust the level below", async () => {
		const root = cgroup_fixture(
			fixture_dir(),
			{ "": { max: 10 * GIB }, session: level(32 * GIB, 4 * GIB) },
			{ membership: "/session" },
		);
		const current = join(root, "memory.current");
		mkdirSync(current);
		expect(await memory_headroom()).toEqual({
			unmeasured: expect.stringContaining(current),
		});
		for (const text of ["unreadable", ""]) {
			rmSync(current, { recursive: true });
			writeFileSync(current, `${text}\n`);
			expect(await memory_headroom()).toEqual({
				unmeasured: expect.stringContaining(current),
			});
		}
	});

	test("given a memory.max that cannot be read: should say it could not measure", async () => {
		const root = cgroup_fixture(
			fixture_dir(),
			{ "": { current: 2 * GIB }, session: level(32 * GIB, 4 * GIB) },
			{ membership: "/session" },
		);
		mkdirSync(join(root, "memory.max"));
		expect(await memory_headroom()).toEqual({
			unmeasured: expect.stringContaining(join(root, "memory.max")),
		});
		// Control: a level with no memory.max at all has no limit of its own.
		rmSync(join(root, "memory.max"), { recursive: true });
		expect(await memory_headroom()).toMatchObject({
			available: 30 * GIB,
			source: join(root, "session"),
		});
	});

	test("given a small limit below a level with less free: should name the small limit as the ceiling", async () => {
		const root = cgroup_fixture(
			fixture_dir(),
			{ "": level(32 * GIB, 30 * GIB), session: level(8 * GIB, 3 * GIB) },
			{ membership: "/session" },
		);
		expect(await memory_headroom()).toEqual({
			available: 4 * GIB,
			limit: 32 * GIB,
			used: 28 * GIB,
			source: root,
			ceiling: { limit: 8 * GIB, source: join(root, "session") },
		});
	});

	test("given a small limit above a level with less free: should name the small limit as the ceiling", async () => {
		const root = cgroup_fixture(
			fixture_dir(),
			{ "": level(8 * GIB, 3 * GIB), session: level(32 * GIB, 30 * GIB) },
			{ membership: "/session" },
		);
		expect(await memory_headroom()).toEqual({
			available: 4 * GIB,
			limit: 32 * GIB,
			used: 28 * GIB,
			source: join(root, "session"),
			ceiling: { limit: 8 * GIB, source: root },
		});
	});

	test("given no cgroup limit: should use MemAvailable, under a ceiling of MemTotal", async () => {
		const dir = fixture_dir();
		cgroup_fixture(dir, { "": { current: GIB } });
		const source = join(dir, "proc", "meminfo");
		expect(await memory_headroom()).toEqual({
			available: 48 * GIB,
			limit: 64 * GIB,
			used: 16 * GIB,
			source,
			ceiling: { limit: 64 * GIB, source },
		});
	});
});
