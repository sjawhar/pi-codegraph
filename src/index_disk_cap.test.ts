import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { index_size, plan_index_cap } from "./index_disk_cap";
import { run_codegraph } from "./run";

const OVERLAY = `overlay-${"a".repeat(64)}.db`;

function scratch(name: string): string {
	return mkdtempSync(join(tmpdir(), `codegraph-disk-cap-${name}-`));
}

// These rows run a real child process that writes a real file, and the runner measures it on its own clock. Fake
// timers cannot move a subprocess's writes, so time here is real, and each row ends as soon as the runner answers.
// A CLI that makes the index directory under its working directory and writes its database
// 2 KiB every 20 ms until it is stopped or has written `limit` bytes, as a large build does.
function fake_cli(dir: string, limit: number): void {
	writeFileSync(
		join(dir, "codegraph"),
		`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const index = path.join(process.cwd(), ".codegraph");
fs.mkdirSync(index, { recursive: true });
fs.writeFileSync(path.join(${JSON.stringify(dir)}, "pid"), String(process.pid));
const db = path.join(index, "codegraph.db");
let written = 0;
const timer = setInterval(() => {
	fs.appendFileSync(db, Buffer.alloc(2048));
	written += 2048;
	if (written >= ${limit}) {
		clearInterval(timer);
		console.log("indexed");
	}
}, 20);
`,
		{ mode: 0o700 },
	);
	vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
	vi.stubEnv("TMPDIR", dir);
	vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
	vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
	vi.stubEnv("CODEGRAPH_SHARED_DIR", "");
}

function expect_stopped(dir: string): void {
	const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
	expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("plan_index_cap", () => {
	test("given no cap in the environment: should cap the index at a quarter of the free bytes of its disk", async () => {
		const dir = scratch("quarter");
		try {
			vi.stubEnv("CODEGRAPH_INDEX_CAP_BYTES", "");
			vi.stubEnv("CODEGRAPH_SHARED_DIR", "");
			vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
			const plan = await plan_index_cap(join(dir, ".codegraph"));
			const data = statfsSync(dir);
			const free = Number(data.bsize) * Number(data.bavail);
			expect(plan.kind).toBe("watch");
			if (plan.kind !== "watch") return;
			expect(plan.cap_bytes).toBe(Math.floor(plan.free_bytes / 4));
			expect(Math.abs(plan.free_bytes - free)).toBeLessThan(free / 100);
			expect(plan.configured).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("given CODEGRAPH_INDEX_CAP_BYTES: should take that cap", async () => {
		const dir = scratch("configured");
		try {
			vi.stubEnv("CODEGRAPH_INDEX_CAP_BYTES", "12345");
			vi.stubEnv("CODEGRAPH_SHARED_DIR", "");
			vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
			const plan = await plan_index_cap(join(dir, ".codegraph"));
			expect(plan).toMatchObject({
				kind: "watch",
				cap_bytes: 12345,
				configured: true,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("given a directory that is there and one that is not: should say which one the call makes", async () => {
		const dir = scratch("created");
		try {
			vi.stubEnv("CODEGRAPH_SHARED_DIR", "");
			vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
			mkdirSync(join(dir, "kept"));
			expect(await plan_index_cap(join(dir, "kept"))).toMatchObject({
				created: false,
			});
			expect(await plan_index_cap(join(dir, "made"))).toMatchObject({
				created: true,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("given a directory in the store CODEGRAPH_SHARED_DIR names: should decline, naming the store", async () => {
		const dir = scratch("store-env");
		try {
			const store = join(dir, "store");
			mkdirSync(join(store, "bases"), { recursive: true });
			vi.stubEnv("CODEGRAPH_SHARED_DIR", store);
			const plan = await plan_index_cap(join(store, "bases", "1"));
			expect(plan.kind).toBe("declined");
			expect(plan.kind === "declined" && plan.reason).toContain(store);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("given a directory in the store of the shared configuration: should decline", async () => {
		const dir = scratch("store-config");
		try {
			const store = join(dir, "store");
			mkdirSync(store);
			mkdirSync(join(dir, "config", "codegraph"), { recursive: true });
			writeFileSync(
				join(dir, "config", "codegraph", "shared.json"),
				JSON.stringify({ store, repositories: [] }),
			);
			vi.stubEnv("CODEGRAPH_SHARED_DIR", "");
			vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
			expect(await plan_index_cap(join(store, "x"))).toMatchObject({
				kind: "declined",
			});
			expect(await plan_index_cap(join(dir, "elsewhere"))).toMatchObject({
				kind: "watch",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("given a checkout whose repository the shared list names: should decline; given one it does not: should watch", async () => {
		const dir = scratch("listed");
		try {
			mkdirSync(join(dir, "config", "codegraph"), { recursive: true });
			writeFileSync(
				join(dir, "config", "codegraph", "shared.json"),
				JSON.stringify({
					store: join(dir, "store"),
					repositories: [{ repo: "github.com/example/listed" }],
				}),
			);
			vi.stubEnv("CODEGRAPH_SHARED_DIR", "");
			vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
			const checkouts: ReadonlyArray<readonly [string, string]> = [
				["listed", "git@github.com:example/listed.git"],
				["unlisted", "https://github.com/example/unlisted"],
			];
			for (const [name, origin] of checkouts) {
				mkdirSync(join(dir, name));
				execFileSync("git", ["init", "-q", join(dir, name)]);
				execFileSync("git", [
					"-C",
					join(dir, name),
					"remote",
					"add",
					"origin",
					origin,
				]);
			}
			const listed = await plan_index_cap(join(dir, "listed", ".codegraph"));
			expect(listed.kind).toBe("declined");
			expect(listed.kind === "declined" && listed.reason).toContain(
				"github.com/example/listed is in this consumer's list",
			);
			expect(
				await plan_index_cap(join(dir, "unlisted", ".codegraph")),
			).toMatchObject({ kind: "watch", note: undefined });
			mkdirSync(join(dir, "no-origin"));
			expect(
				await plan_index_cap(join(dir, "no-origin", ".codegraph")),
			).toMatchObject({
				kind: "watch",
				note: expect.stringMatching(
					/could not tell whether the shared list names it/,
				),
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("given a directory that holds a checkout's overlay: should decline", async () => {
		const dir = scratch("overlay");
		try {
			vi.stubEnv("CODEGRAPH_SHARED_DIR", "");
			vi.stubEnv("XDG_CONFIG_HOME", join(dir, "config"));
			mkdirSync(join(dir, ".codegraph"));
			writeFileSync(join(dir, ".codegraph", OVERLAY), "");
			const plan = await plan_index_cap(join(dir, ".codegraph"));
			expect(plan.kind).toBe("declined");
			expect(plan.kind === "declined" && plan.reason).toMatch(/overlay/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("index_size", () => {
	test("given a database, its log, its shared memory and other files: should add only the first three", async () => {
		const dir = scratch("size");
		try {
			for (const [file, bytes] of [
				["codegraph.db", 1000],
				["codegraph.db-wal", 200],
				["codegraph.db-shm", 30],
				["daemon.log", 4000],
			] as const) {
				writeFileSync(join(dir, file), Buffer.alloc(bytes));
			}
			expect(await index_size(dir)).toBe(1230);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform !== "linux")(
	"run_codegraph and the disk cap",
	() => {
		test("given an init whose index passes its cap: should stop the CLI, say how far it got, and remove the index it made", async () => {
			const dir = scratch("run-made");
			try {
				fake_cli(dir, 10_000_000);
				vi.stubEnv("CODEGRAPH_INDEX_CAP_BYTES", "8192");
				const result = await run_codegraph(["init"], dir);
				expect(result.exit_code).toBe(-1);
				expect(result.stdout_head).toMatch(
					/stopped its build: the index in .*\.codegraph reached .* past its cap of .*CODEGRAPH_INDEX_CAP_BYTES/s,
				);
				expect(result.stdout_head).toMatch(
					/This call made .*, and it is removed\./,
				);
				expect(existsSync(join(dir, ".codegraph"))).toBe(false);
				expect_stopped(dir);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 30_000);

		test("given an index rebuild of a directory that was there: should stop the CLI and keep the directory", async () => {
			const dir = scratch("run-kept");
			try {
				fake_cli(dir, 10_000_000);
				mkdirSync(join(dir, ".codegraph"));
				writeFileSync(
					join(dir, ".codegraph", "codegraph.db"),
					Buffer.alloc(4096),
				);
				vi.stubEnv("CODEGRAPH_INDEX_CAP_BYTES", "16384");
				const result = await run_codegraph(["index"], dir);
				expect(result.exit_code).toBe(-1);
				expect(result.stdout_head).toMatch(/stopped its build/);
				expect(result.stdout_head).toMatch(/before this call is kept\./);
				expect(readdirSync(join(dir, ".codegraph"))).toContain("codegraph.db");
				expect_stopped(dir);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 30_000);

		test("given a build that stays under its cap: should finish as it would without one", async () => {
			const dir = scratch("run-under");
			try {
				fake_cli(dir, 8192);
				vi.stubEnv("CODEGRAPH_INDEX_CAP_BYTES", String(1024 * 1024));
				const result = await run_codegraph(["init"], dir);
				expect(result.exit_code).toBe(0);
				expect(result.stdout_head).toMatch(/^indexed/);
				expect(result.stdout_head).not.toMatch(
					/stopped its build|did not bound/,
				);
				expect(existsSync(join(dir, ".codegraph", "codegraph.db"))).toBe(true);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 30_000);

		test("given a build in the store of shared bases: should not stop it, and should say it did not bound it and why", async () => {
			const dir = scratch("run-store");
			try {
				fake_cli(dir, 32768);
				vi.stubEnv("CODEGRAPH_SHARED_DIR", dir);
				vi.stubEnv("CODEGRAPH_INDEX_CAP_BYTES", "4096");
				const result = await run_codegraph(["init"], dir);
				expect(result.exit_code).toBe(0);
				expect(result.stdout_head).toMatch(
					/^CodeGraph did not bound the disk of this build: .* is in the store of shared CodeGraph bases/,
				);
				expect(result.stdout_head).not.toMatch(/stopped its build/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 30_000);
	},
);
