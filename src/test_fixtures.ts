/**
 * Fixtures shared by the test files: git checkouts, SQLite files, and a
 * process that holds a flock(2) for a test.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";

export function fixture_git(cwd: string, ...args: string[]) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout;
}

export function fixture_db(path: string, schema = "nodes") {
	const db = new DatabaseSync(path);
	db.exec(`CREATE TABLE ${schema}(n INTEGER)`);
	db.close();
}

export function fixture_linked_checkout(dir: string) {
	fixture_git(dir, "init");
	fixture_git(
		dir,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"--allow-empty",
		"-m",
		"fixture",
	);
	const linked = join(dir, "-linked");
	fixture_git(dir, "worktree", "add", "--detach", linked);
	return linked;
}

/** True when `pid` or one of its descendants runs `sleep`. */
function sleeps(pid: number) {
	const table = spawnSync("ps", ["-e", "-o", "pid=,ppid=,comm="], {
		encoding: "utf8",
	}).stdout;
	const rows = table
		.trim()
		.split("\n")
		.map((line) => line.trim().split(/\s+/));
	const tree = new Set([String(pid)]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const [child, parent] of rows)
			if (child && parent && tree.has(parent) && !tree.has(child)) {
				tree.add(child);
				grew = true;
			}
	}
	return rows.some(
		([child, , comm]) => tree.has(child ?? "") && comm === "sleep",
	);
}

/**
 * Holds `path`'s flock(2) from another process for `seconds`. The holder runs
 * with `flock --no-fork` and execs its last command, so the returned process is
 * the only one with the descriptor: killing it frees the lock. With `record`,
 * it first writes a holder record (PID, action, start, root) into the file.
 * Returns once the lock is held and the final `sleep` runs, so the record is
 * written.
 */
export async function hold_lock(
	path: string,
	seconds: number,
	record?: { readonly action: string; readonly root: string },
): Promise<ChildProcess> {
	const write = record
		? `printf '%s\\n' "$$" ${record.action} ${Date.now()} "$1" > "$0"; `
		: "";
	const holder = spawn(
		"flock",
		[
			"--no-fork",
			path,
			"sh",
			"-c",
			`${write}exec sleep ${seconds}`,
			path,
			record?.root ?? "",
		],
		{ stdio: "ignore" },
	);
	// A loaded machine can take seconds to start flock, sh and sleep.
	const until = performance.now() + 15_000;
	while (performance.now() < until && holder.pid !== undefined) {
		if (holder.exitCode !== null) break;
		const held = spawnSync("flock", ["-n", path, "true"]).status === 1;
		if (held && sleeps(holder.pid)) return holder;
		await wait(20);
	}
	if (holder.exitCode === null) {
		holder.kill("SIGKILL");
		await once(holder, "exit");
	}
	throw new Error(`the fixture holder did not take the lock ${path}`);
}

/** Kills each holder that still runs and waits for it to exit. */
export async function release_holders(holders: ChildProcess[]) {
	for (const holder of holders.splice(0)) {
		if (holder.exitCode === null && holder.signalCode === null) {
			holder.kill("SIGKILL");
			await once(holder, "exit");
		}
	}
}

// Runs its command where kill(PID, 0) fails with EPERM, as the kernel answers
// for a live process of another user: a seccomp filter refuses that one call
// and lets every other system call through, across fork and exec. Its
// arguments are PID, then the command. A process without CAP_SYS_ADMIN may
// install the filter once it sets no_new_privs.
const EPERM_KILL = `import ctypes, os, platform, struct, sys
pid, command = int(sys.argv[1]), sys.argv[2:]
# struct seccomp_data: int nr; __u32 arch; __u64 instruction_pointer; __u64 args[6].
arch, nr = {"x86_64": (0xC000003E, 62), "aarch64": (0xC00000B7, 129)}[platform.machine()]
def step(code, jt, jf, k):
    return struct.pack("HBBI", code, jt, jf, k)
load, equal, ret = 0x20, 0x15, 0x06
code = b"".join([
    step(load, 0, 0, 4), step(equal, 0, 7, arch),
    step(load, 0, 0, 0), step(equal, 0, 5, nr),
    step(load, 0, 0, 16), step(equal, 0, 3, pid),
    step(load, 0, 0, 24), step(equal, 0, 1, 0),
    step(ret, 0, 0, 0x00050000 | 1),  # SECCOMP_RET_ERRNO | EPERM
    step(ret, 0, 0, 0x7FFF0000),  # SECCOMP_RET_ALLOW
])
buffer = ctypes.create_string_buffer(code, len(code))
class Prog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]
prog = Prog(len(code) // 8, ctypes.addressof(buffer))
libc = ctypes.CDLL(None, use_errno=True)
libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]
if libc.prctl(38, 1, None, 0, 0) != 0 or libc.prctl(22, 2, ctypes.byref(prog), 0, 0) != 0:
    sys.exit("could not install the seccomp filter: " + os.strerror(ctypes.get_errno()))
os.execvp(command[0], command)
`;

/** The argv that runs `command` with kill(`pid`, 0) refused with EPERM. */
export const with_kill_refused = (pid: number, command: readonly string[]) => [
	"python3",
	"-I",
	"-c",
	EPERM_KILL,
	String(pid),
	...command,
];
