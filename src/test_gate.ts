/**
 * Fixtures the build gate's test files share: a fake CodeGraph CLI on PATH, a
 * private lock path, checkouts, build traces, and memory cgroups.
 */

import { type ChildProcess, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { vi } from "vitest";
import { BUILD_GATE } from "./build_gate";
import { MEMORY_SOURCES } from "./memory_headroom";
import { hold_lock as hold, release_holders } from "./test_fixtures";

export const GIB = 1024 ** 3;
const gate_defaults = { ...BUILD_GATE };
const memory_defaults = { ...MEMORY_SOURCES };
const fixtures: string[] = [];
const holders: ChildProcess[] = [];

/** For afterEach: restores the gate's settings and removes each fixture. */
export async function reset_gate() {
	vi.unstubAllEnvs();
	Object.assign(BUILD_GATE, gate_defaults);
	Object.assign(MEMORY_SOURCES, memory_defaults);
	await release_holders(holders);
	for (const dir of fixtures.splice(0))
		rmSync(dir, { recursive: true, force: true });
}

// A full build that logs its PID when it starts and when it ends, and takes
// 1.2 s, or, when BUILD_UNTIL names a file, runs until the test creates it. The
// builds are real processes that contend for flock(2), so the overlap under
// test is in wall-clock time; fake timers cannot drive it.
export const BUILD_CLI = `const fs = require('node:fs');
const path = require('node:path');
const [action, dir] = process.argv.slice(2);
const log = (edge) => fs.appendFileSync(process.env.BUILD_LOG, JSON.stringify({ dir, edge, pid: process.pid, at: Date.now() }) + '\\n');
const end = () => {
  fs.mkdirSync(path.join(dir, '.codegraph'), { recursive: true });
  log('end');
  console.log(action + ' done');
};
log('start');
const until = process.env.BUILD_UNTIL;
if (until) {
  // A minute at most, so a test that never creates the file leaves no process.
  const stop = Date.now() + 60000;
  const poll = setInterval(() => {
    if (!fs.existsSync(until) && Date.now() < stop) return;
    clearInterval(poll);
    end();
  }, 20);
} else {
  setTimeout(end, 1200);
}`;

// CodeGraph's init as 1.6.4's runInit has it: a checkout whose database exists
// is "Already initialized" and builds nothing. Each call logs whether the pod's
// build lock was held while it ran, and whether its own descriptor 3 was the
// lock file it inherited.
export const INIT_CLI = `const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const [action, dir] = process.argv.slice(2);
const indexPath = path.join(dir, process.env.CODEGRAPH_DIR ?? '.codegraph');
const initialized = fs.existsSync(path.join(indexPath, 'codegraph.db'));
if (action === 'status') {
  console.log(JSON.stringify({ initialized, projectPath: dir, indexPath }));
  process.exit(0);
}
const lock_path = path.join(path.dirname(process.env.BUILD_LOG), 'full-build.lock');
const lock = spawnSync('flock', ['-n', lock_path, 'true']).status === 0 ? 'free' : 'held';
let inherited = false;
try { inherited = fs.readlinkSync('/proc/self/fd/3') === lock_path; } catch {}
const log = (edge) => fs.appendFileSync(process.env.BUILD_LOG, JSON.stringify({ dir, edge, lock, inherited, pid: process.pid, at: Date.now() }) + '\\n');
if (initialized) {
  log('already');
  console.log('Already initialized in ' + dir);
} else {
  log('start');
  log('end');
  console.log(action + ' done');
}`;

/** A fake CLI first on PATH and a private lock path, in a new fixture directory. */
export function fake_cli(script: string) {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-gate-test-"));
	fixtures.push(dir);
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("TMPDIR", dir);
	vi.stubEnv("BUILD_LOG", join(dir, "builds.jsonl"));
	vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
	writeFileSync(join(dir, "codegraph"), `#!${process.execPath}\n${script}`, {
		mode: 0o700,
	});
	BUILD_GATE.lock_path = join(dir, "full-build.lock");
	return dir;
}

export function checkouts(dir: string, ...names: string[]) {
	return names.map((name) => {
		const path = join(dir, name);
		mkdirSync(path);
		return path;
	});
}

export type Edge = {
	dir: string;
	edge: "start" | "end";
	pid: number;
	at: number;
};

/** The fake CLI's trace so far; empty before the first build starts. */
export function edges(dir: string): Edge[] {
	let text = "";
	try {
		text = readFileSync(join(dir, "builds.jsonl"), "utf8").trim();
	} catch {}
	return text ? text.split("\n").map((line) => JSON.parse(line) as Edge) : [];
}

export type Interval = { start: number; end: number };

/** Each root's build, in `roots` order; throws unless each started and ended once. */
export function intervals(dir: string, roots: readonly string[]) {
	const by_dir = new Map<string, Partial<Interval>>();
	for (const { dir: root, edge, at } of edges(dir)) {
		if (!roots.includes(root)) throw new Error(`the trace names ${root}`);
		if (by_dir.get(root)?.[edge] !== undefined)
			throw new Error(`${root} has two ${edge} records`);
		by_dir.set(root, { ...by_dir.get(root), [edge]: at });
	}
	return roots.map((root) => {
		const { start, end } = by_dir.get(root) ?? {};
		if (start === undefined || end === undefined)
			throw new Error(`the trace has no complete build of ${root}`);
		return { start, end };
	});
}

export const overlap = ([a, b]: readonly [Interval, Interval]) =>
	a.start < b.end && b.start < a.end;

/** Holds the lock from another process; with `root`, under a holder record. */
export async function hold_lock(seconds: number, root?: string) {
	const holder = await hold(
		BUILD_GATE.lock_path,
		seconds,
		root === undefined ? undefined : { action: "index", root },
	);
	holders.push(holder);
	return holder;
}

/** True when no process holds the gate's lock. */
export const lock_free = () =>
	spawnSync("flock", ["-n", BUILD_GATE.lock_path, "true"]).status === 0;

/**
 * Puts a flock(1) first on PATH that logs its arguments and runs the real one.
 * Returns a reader of the gate's calls so far: those on its inherited fd 3,
 * not a fixture's.
 */
export function log_gate_flock(dir: string) {
	const real = spawnSync("sh", ["-c", "command -v flock"], {
		encoding: "utf8",
	}).stdout.trim();
	if (!real) throw new Error("flock(1) is not on PATH");
	const log = join(dir, "flock.log");
	writeFileSync(
		join(dir, "flock"),
		`#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`,
		{ mode: 0o700 },
	);
	return () => {
		let text = "";
		try {
			text = readFileSync(log, "utf8");
		} catch {}
		return text.split("\n").filter((line) => / -E 75 -x 3$/.test(line));
	};
}

/**
 * What `work` resolves to, or an error that names `what` once `ms` pass first.
 * A hang guard for a row whose fault would keep the gate waiting: without it
 * the row ends on the test's own timeout, which names nothing.
 */
export async function within<T>(ms: number, what: string, work: Promise<T>) {
	const late = Symbol("late");
	const answer = await Promise.race([work, delay(ms, late, { ref: false })]);
	if (answer === late) {
		throw new Error(`${what} had not answered after ${ms / 1000} s`);
	}
	return answer;
}

export type Level = {
	readonly max?: number | string;
	readonly current?: number | string;
	readonly stat?: string;
};

/** A level whose page cache is 2 GiB, `dirty` of it dirty, and the rest anonymous. */
export const level = (max: number, current: number, dirty = 0): Level => ({
	max,
	current,
	stat: `anon ${current - 2 * GIB}\nfile ${2 * GIB}\nactive_file ${GIB}\ninactive_file ${GIB}\nfile_dirty ${dirty}\nfile_writeback 0\n`,
});

/**
 * Points MEMORY_SOURCES at a fixture in `dir`: a cgroup2 mount rooted at
 * `mount_root`, a process whose /proc/self/cgroup names `membership` and whose
 * /proc/self/smaps_rollup and /proc/self/status give it `held` bytes of
 * anonymous memory (none by default), a /proc/meminfo of 64 GiB with 48 GiB
 * available, and `levels`, keyed by path below the mount ("" is the mount's
 * own root). Returns the mount point.
 */
export function cgroup_fixture(
	dir: string,
	levels: Readonly<Record<string, Level>>,
	where: {
		readonly membership?: string;
		readonly mount_root?: string;
		readonly held?: number;
	} = {},
) {
	const root = join(dir, "cgroup");
	const proc = join(dir, "proc");
	mkdirSync(join(proc, "self"), { recursive: true });
	writeFileSync(
		join(proc, "self", "cgroup"),
		`0::${where.membership ?? "/"}\n`,
	);
	writeFileSync(
		join(proc, "self", "mountinfo"),
		`25 1 8:1 / / rw - ext4 /dev/root rw\n30 25 0:26 ${where.mount_root ?? "/"} ${root} rw,nosuid - cgroup2 cgroup2 rw\n`,
	);
	writeFileSync(
		join(proc, "self", "status"),
		`VmRSS:\t${(where.held ?? 0) / 1024} kB\nRssAnon:\t${(where.held ?? 0) / 1024} kB\nRssFile:\t0 kB\nRssShmem:\t0 kB\n`,
	);
	writeFileSync(
		join(proc, "self", "smaps_rollup"),
		`Rss:\t${(where.held ?? 0) / 1024} kB\nPss_Anon:\t${(where.held ?? 0) / 1024} kB\nPss_Shmem:\t0 kB\n`,
	);
	writeFileSync(
		join(proc, "meminfo"),
		`MemTotal: ${64 * 1024 ** 2} kB\nMemAvailable: ${48 * 1024 ** 2} kB\n`,
	);
	for (const [path, files] of Object.entries(levels)) {
		const directory = join(root, path);
		mkdirSync(directory, { recursive: true });
		if (files.max !== undefined)
			writeFileSync(join(directory, "memory.max"), `${files.max}\n`);
		if (files.current !== undefined)
			writeFileSync(join(directory, "memory.current"), `${files.current}\n`);
		if (files.stat !== undefined)
			writeFileSync(join(directory, "memory.stat"), files.stat);
	}
	MEMORY_SOURCES.cgroup_root = root;
	MEMORY_SOURCES.proc_root = proc;
	return root;
}
