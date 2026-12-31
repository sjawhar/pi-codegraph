import {
	type ChildProcess,
	execFile,
	spawn,
	spawnSync,
} from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BUILD_GATE, build_lock_path, enter_build_gate } from "./build_gate";
import { MEMORY_SOURCES } from "./memory_headroom";
import { run_codegraph } from "./run";
import { with_kill_refused } from "./test_fixtures";
import {
	BUILD_CLI,
	cgroup_fixture,
	checkouts,
	edges,
	fake_cli,
	GIB,
	hold_lock,
	level,
	lock_free,
	log_gate_flock,
	reset_gate,
	within,
} from "./test_gate";

const exec_file = promisify(execFile);

const spawned: ChildProcess[] = [];
const scratch: string[] = [];

afterEach(async () => {
	for (const child of spawned.splice(0))
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
			await once(child, "exit");
		}
	for (const dir of scratch.splice(0))
		rmSync(dir, { recursive: true, force: true });
	await reset_gate();
});

/** A flock(1) first on PATH that runs `body` instead of locking. */
const fake_flock = (dir: string, body: string) =>
	writeFileSync(join(dir, "flock"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });

/** Runs one init and returns its result and whether the fake CLI started. */
async function init_once(dir: string, root: string) {
	const reports: string[] = [];
	const result = await run_codegraph(["init", root], root, undefined, (text) =>
		reports.push(text),
	);
	return { result, reports, built: existsSync(join(dir, "builds.jsonl")) };
}

const userns = () =>
	spawnSync("unshare", ["-Urm", "sh", "-c", "mount -t tmpfs tmpfs /tmp"])
		.status === 0;

// Resolves the extension's relative imports, which name no extension, to its
// .ts files; node runs them with their types stripped.
const TS_HOOKS = `data:text/javascript,${encodeURIComponent(
	'import { registerHooks } from "node:module"; registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context); } catch (error) { if (/^\\.\\.?\\//.test(specifier)) return next(specifier + ".ts", context); throw error; } } });',
)}`;

// Enters the gate in a process of its own, prints whether kill(holder, 0) was
// refused there, the gate's reports and its refusal, and lets go of any lock.
const GATE_CHILD = `const [gate_url, memory_url, settings] = process.argv.slice(1);
const { BUILD_GATE, enter_build_gate } = await import(gate_url);
const { MEMORY_SOURCES } = await import(memory_url);
const { holder, root, gate, memory } = JSON.parse(settings);
Object.assign(BUILD_GATE, gate);
Object.assign(MEMORY_SOURCES, memory);
let kill = "allowed";
try { process.kill(holder, 0); } catch (error) { kill = error.code; }
const reports = [];
const result = await enter_build_gate({ action: "init", root }, new AbortController().signal, (text) => reports.push(text));
if (!("refused" in result)) result.release();
console.log(JSON.stringify({ kill, reports, refused: result.refused ?? null }));`;

describe("build_lock_path()", () => {
	test("given no CODEGRAPH_BUILD_LOCK: should name build.lock under XDG_STATE_HOME, else under the home's .local/state, never the cache", () => {
		expect(
			build_lock_path({ HOME: "/home/someone", XDG_STATE_HOME: "/state" }),
		).toBe("/state/codegraph/build.lock");
		expect(build_lock_path({ HOME: "/home/someone" })).toBe(
			"/home/someone/.local/state/codegraph/build.lock",
		);
		expect(
			build_lock_path({
				HOME: "/home/someone",
				XDG_STATE_HOME: "",
				CODEGRAPH_BUILD_LOCK: "",
			}),
		).toBe("/home/someone/.local/state/codegraph/build.lock");
		expect(build_lock_path({})).toBe(
			join(homedir(), ".local", "state", "codegraph", "build.lock"),
		);
	});

	test("given CODEGRAPH_BUILD_LOCK: should name that path", () => {
		expect(
			build_lock_path({
				HOME: "/home/someone",
				XDG_STATE_HOME: "/state",
				CODEGRAPH_BUILD_LOCK: "/x/l",
			}),
		).toBe("/x/l");
	});

	test("given an XDG_STATE_HOME through a link and '..': should keep the path as text, as the kernel follows the link", () => {
		expect(
			build_lock_path({
				HOME: "/home/someone",
				XDG_STATE_HOME: "/s/link/../state",
			}),
		).toBe("/s/link/../state/codegraph/build.lock");
	});
});

describe.skipIf(process.platform !== "linux")("the pod's build lock", () => {
	test("given a regular lock file in a directory that does not exist yet: should create both and lock the file close-on-exec (control)", async () => {
		const dir = fake_cli(BUILD_CLI);
		BUILD_GATE.lock_path = join(dir, "new", "dir", "build.lock");
		const gate = await enter_build_gate(
			{ action: "init", root: dir },
			new AbortController().signal,
			() => undefined,
		);
		if ("refused" in gate) throw new Error(gate.refused);
		try {
			expect(gate.fd).toBeTypeOf("number");
			expect(lock_free()).toBe(false);
			const flags = /^flags:\s+([0-7]+)$/m.exec(
				readFileSync(`/proc/self/fdinfo/${gate.fd}`, "utf8"),
			)?.[1];
			// O_CLOEXEC is 02000000 on Linux.
			expect(Number.parseInt(flags ?? "0", 8) & 0o2000000).not.toBe(0);
		} finally {
			gate.release();
		}
		expect(lock_free()).toBe(true);
	}, 20_000);

	test("given no flock(1) on PATH: should refuse the build, naming the lock and the error", async () => {
		const dir = fake_cli(BUILD_CLI);
		// Only the fake CLI is on PATH, so flock(1) cannot run.
		vi.stubEnv("PATH", dir);
		const [a] = checkouts(dir, "a");
		const { result, built } = await init_once(dir, a as string);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`CodeGraph did not start the init: it could not take the pod's build lock ${BUILD_GATE.lock_path}: flock(1) is not on PATH.`,
		);
		expect(result.stdout_head).not.toMatch(/without it/);
		expect(built).toBe(false);
	}, 20_000);

	test("given a flock(1) that exits 1: should refuse the build", async () => {
		const dir = fake_cli(BUILD_CLI);
		fake_flock(dir, "exit 1");
		const [a] = checkouts(dir, "a");
		const { result, built } = await init_once(dir, a as string);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toMatch(
			/could not take the pod's build lock .*: flock\(1\) exited 1\./,
		);
		expect(built).toBe(false);
	}, 20_000);

	test.skipIf(process.getuid?.() === 0)(
		"given a lock file of mode 0000 that another process holds: should refuse with EACCES, not build beside it",
		async () => {
			const dir = fake_cli(BUILD_CLI);
			const [a] = checkouts(dir, "a");
			await hold_lock(30, join(dir, "warmed"));
			chmodSync(BUILD_GATE.lock_path, 0);
			const { result, built } = await init_once(dir, a as string);
			expect(result.exit_code).toBe(-1);
			expect(result.stdout_head).toMatch(
				new RegExp(
					`could not take the pod's build lock ${BUILD_GATE.lock_path}: EACCES`,
				),
			);
			expect(built).toBe(false);
		},
		20_000,
	);

	test("given a FIFO at the lock path: should refuse at once, naming a FIFO", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		expect(spawnSync("mkfifo", [BUILD_GATE.lock_path]).status).toBe(0);
		const gate_flock = log_gate_flock(dir);
		// With the default 15 min wait, a gate that opened the FIFO and queued on
		// it would not answer inside the row's 20 s.
		const { result, built } = await init_once(dir, a as string);
		expect(gate_flock()).toEqual([]);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`could not take the pod's build lock ${BUILD_GATE.lock_path}: it is a FIFO.`,
		);
		expect(built).toBe(false);
	}, 20_000);

	test("given a flock(1) that never answers: should refuse at the end of its wait and grace", async () => {
		const dir = fake_cli(BUILD_CLI);
		fake_flock(dir, "exec sleep 60");
		BUILD_GATE.wait_ms = 1500;
		BUILD_GATE.flock_grace_ms = 1000;
		const [a] = checkouts(dir, "a");
		// Fails a gate that waits on flock(1) past its grace: the fake runs 60 s.
		// A pod at load average 96 to 158 took 5.6 s for a 2 s wait elsewhere. The
		// row's own limit, 60 s, leaves room for a slow start, so this guard ends a hung row.
		const { result, built } = await within(
			15_000,
			"the gate, after a 1.5 s wait and 1 s grace on a flock(1) that sleeps 60 s,",
			init_once(dir, a as string),
		);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`flock(1) did not answer on the pod's build lock ${BUILD_GATE.lock_path} within 1 s of the end of its 2 s wait.`,
		);
		expect(built).toBe(false);
	}, 60_000);

	test("given a flock(1) that answers busy only after the wait ends: should report the held lock, not a stuck flock(1)", async () => {
		const dir = fake_cli(BUILD_CLI);
		// A slow start on a loaded pod: each call answers after 1.5 s.
		fake_flock(dir, "sleep 1.5; exit 75");
		BUILD_GATE.wait_ms = 1000;
		BUILD_GATE.flock_grace_ms = 15_000;
		const [a] = checkouts(dir, "a");
		const { result, built } = await init_once(dir, a as string);
		expect(result.exit_code).toBe(-1);
		expect(result.stdout_head).toContain(
			`another full build held the pod's build lock ${BUILD_GATE.lock_path} for the whole 1 s wait`,
		);
		expect(built).toBe(false);
	}, 30_000);

	test("given a holder that writes its record only after the waiter first reads it: should name that holder", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		const warm = join(dir, "warmed");
		const go = join(dir, "go");
		BUILD_GATE.record_grace_ms = 60_000;
		const gate_flock = log_gate_flock(dir);
		// Takes the lock at once and writes its record once the file go exists,
		// as a build writes its record only after its own flock(1) has exited.
		const holder = spawn(
			"flock",
			[
				"--no-fork",
				BUILD_GATE.lock_path,
				"sh",
				"-c",
				`while [ ! -e "$1" ]; do sleep 0.05; done; printf '%s\\n' "$$" index ${Date.now()} "$2" > "$0"; exec sleep 60`,
				BUILD_GATE.lock_path,
				go,
				warm,
			],
			{ stdio: "ignore" },
		);
		spawned.push(holder);
		await vi.waitFor(() => expect(lock_free()).toBe(false), {
			timeout: 15_000,
			interval: 50,
		});
		const reports: string[] = [];
		const pending = run_codegraph(["init", a as string], a, undefined, (text) =>
			reports.push(text),
		);
		await vi.waitFor(
			() =>
				expect(gate_flock().some((line) => line.startsWith("-n "))).toBe(true),
			{ timeout: 15_000, interval: 20 },
		);
		// A gate that reads the record once reports within these 5 s, while the
		// record is still empty; one that reads it again has not reported yet.
		const until = performance.now() + 5000;
		await vi.waitFor(
			() => {
				if (!reports.length && performance.now() < until)
					throw new Error("no report yet");
			},
			{ timeout: 15_000, interval: 50 },
		);
		writeFileSync(go, "");
		await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0), {
			timeout: 15_000,
			interval: 20,
		});
		expect(reports[0]).toMatch(
			new RegExp(`: PID ${holder.pid} has run codegraph index of ${warm} for `),
		);
		holder.kill("SIGKILL");
		await once(holder, "exit");
		const result = await within(
			15_000,
			"the init, once its holder ended,",
			pending,
		);
		expect(result.exit_code).toBe(0);
	}, 90_000);

	test("given a lock file replaced while a build waits on it: should wait for the holder of the new file", async () => {
		const dir = fake_cli(BUILD_CLI);
		const [a] = checkouts(dir, "a");
		const first = await hold_lock(60, join(dir, "first"));
		const reports: string[] = [];
		const pending = run_codegraph(["init", a as string], a, undefined, (text) =>
			reports.push(text),
		);
		await vi.waitFor(() => expect(reports).toHaveLength(1), {
			timeout: 10_000,
			interval: 20,
		});
		// The path now names a new file, which another build holds. The old
		// file stays open here, so its record can be read after the build.
		const old = openSync(BUILD_GATE.lock_path, "r");
		unlinkSync(BUILD_GATE.lock_path);
		const second = await hold_lock(60, join(dir, "second"));
		first.kill("SIGKILL");
		await once(first, "exit");
		await vi.waitFor(
			() => expect(reports.join("\n")).toContain(join(dir, "second")),
			{ timeout: 10_000, interval: 20 },
		);
		expect(edges(dir)).toEqual([]);
		second.kill("SIGKILL");
		await once(second, "exit");
		const result = await pending;
		expect(result.exit_code).toBe(0);
		expect(edges(dir).map((edge) => edge.edge)).toEqual(["start", "end"]);
		// A build never writes its record into a file the path no longer names.
		expect(readFileSync(old, "utf8")).toContain(join(dir, "first"));
		closeSync(old);
	}, 30_000);

	test("given a non-Linux platform: should build without the lock and say so once", async () => {
		for (const platform of ["win32", "darwin"]) {
			const dir = fake_cli(BUILD_CLI);
			BUILD_GATE.platform = platform;
			const [a] = checkouts(dir, "a");
			const { result, built } = await init_once(dir, a as string);
			expect(result.exit_code).toBe(0);
			expect(built).toBe(true);
			const notice = `CodeGraph's one-build-per-pod gate runs only on Linux, so this init on ${platform} ran without its build lock and without a memory check.`;
			expect(result.stdout_head.split(notice)).toHaveLength(2);
			expect(existsSync(BUILD_GATE.lock_path)).toBe(false);
		}
	}, 20_000);

	test.skipIf(!userns())(
		"given a holder in another mount namespace with a /tmp of its own: should wait for it at the default lock path",
		async () => {
			const dir = fake_cli(BUILD_CLI);
			const [a] = checkouts(dir, "a");
			// A home outside /tmp, which the holder's namespace replaces.
			const cache = join(process.cwd(), "node_modules", ".cache");
			mkdirSync(cache, { recursive: true });
			const home = mkdtempSync(join(cache, "gate-home-"));
			scratch.push(home);
			BUILD_GATE.lock_path = build_lock_path({ HOME: home });
			mkdirSync(dirname(BUILD_GATE.lock_path), { recursive: true });
			const holder = spawn(
				"unshare",
				[
					"-Urm",
					"sh",
					"-c",
					'mount -t tmpfs tmpfs /tmp && exec flock --no-fork "$0" sleep 60',
					BUILD_GATE.lock_path,
				],
				{ stdio: "ignore" },
			);
			spawned.push(holder);
			await vi.waitFor(() => expect(lock_free()).toBe(false), {
				timeout: 10_000,
				interval: 20,
			});
			BUILD_GATE.wait_ms = 1500;
			const { result, built } = await init_once(dir, a as string);
			expect(result.stdout_head).toMatch(
				/another full build held the pod's build lock .* for the whole 2 s wait/,
			);
			expect(built).toBe(false);
		},
		20_000,
	);

	test("given a holder that this process may not signal, as another user's: should name it as live", async () => {
		const dir = fake_cli(BUILD_CLI);
		cgroup_fixture(dir, { "": level(32 * GIB, 4 * GIB) });
		const warm = join(dir, "warmed");
		const holder = (await hold_lock(30, warm)).pid as number;
		const settings = {
			holder,
			root: join(dir, "a"),
			gate: {
				lock_path: BUILD_GATE.lock_path,
				wait_ms: 1500,
				poll_ms: 100,
				headroom_bytes: 5 * GIB,
			},
			memory: { ...MEMORY_SOURCES },
		};
		const [command, ...args] = with_kill_refused(holder, [
			process.execPath,
			"--import",
			TS_HOOKS,
			"--input-type=module",
			"-e",
			GATE_CHILD,
			new URL("./build_gate.ts", import.meta.url).href,
			new URL("./memory_headroom.ts", import.meta.url).href,
			JSON.stringify(settings),
		]);
		const { stdout } = await exec_file(command as string, args, {
			encoding: "utf8",
			timeout: 60_000,
		});
		const answer = JSON.parse(stdout) as {
			kill: string;
			reports: string[];
			refused: string | null;
		};
		// Control: there, kill(holder, 0) fails as it does for another user's.
		expect(answer.kill).toBe("EPERM");
		const named = `PID ${holder} has run codegraph index of ${warm}`;
		expect(answer.reports.join("\n")).toContain(named);
		expect(answer.refused).toContain(`for the whole 2 s wait (${named}`);
	}, 60_000);
});
