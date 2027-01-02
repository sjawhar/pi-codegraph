/**
 * Fixtures for the flush tests in cgcow's cow mode: stand-in containers,
 * processes that hold files open or mapped, and the flush's records.
 */

import {
	type ChildProcess,
	type SpawnOptions,
	spawn,
	spawnSync,
} from "node:child_process";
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
	watch,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WAL_FLOOR_BYTES, WAL_FLUSH_SCRIPT } from "./wal_flush";

export const CONTAINER = "codegraph.db.cgcow-0123456789abcdef0123456789abcdef";

/** Rows a killed write commits: about 8 MB of log, above the floor. */
export const ROWS = 2000;

/** How long a test waits for a detached flush to record its outcome. */
const FLUSH_WAIT_MS = 45_000;

const started: ChildProcess[] = [];
let fixture: string | undefined;

/** Kills every process these fixtures started and removes the fixture directory. */
export const clean_up = () => {
	for (const child of started.splice(0)) child.kill("SIGKILL");
	if (fixture !== undefined) {
		rmSync(fixture, { recursive: true, force: true });
		fixture = undefined;
	}
};

/** A fresh directory with an empty `.codegraph` in it, removed by {@link clean_up}. */
export const make_dir = () => {
	fixture = realpathSync(mkdtempSync(join(tmpdir(), "codegraph-cgcow-")));
	mkdirSync(join(fixture, ".codegraph"));
	return fixture;
};

/** The flush's records: each complete line of its log. */
export const records = (log: string): Record<string, unknown>[] =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.split("\n")
				.slice(0, -1)
				.map((line) => JSON.parse(line) as Record<string, unknown>)
		: [];

export const digest = (path: string) =>
	createHash("sha256").update(readFileSync(path)).digest("hex");

/** The size of `db`'s log; 0 when SQLite has removed it. */
export const wal_size = (db: string) =>
	existsSync(`${db}-wal`) ? statSync(`${db}-wal`).size : 0;

export const identity = (path: string) => {
	const st = statSync(path, { bigint: true });
	return { dev: String(st.dev), ino: String(st.ino) };
};

/**
 * Commits {@link ROWS} rows to `db` with SQLite's automatic checkpoint off,
 * then dies by SIGKILL: the frames, page 1 among them, stay in the log.
 */
export const killed_write = (db: string) => {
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
for (let i = 0; i < ${ROWS}; i++) insert.run(require("node:crypto").randomBytes(4096));
db.exec("COMMIT");
process.kill(process.pid, "SIGKILL");`,
			db,
		],
		{ stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" } },
	);
	return db;
};

/**
 * A container stand-in with a log above the floor: a killed write's database
 * and log under the container's name, with the container magic over its
 * header unless `magic` is false (a container whose header is damaged). A
 * SQLite without cgcow that checkpoints this log writes page 1 over the magic.
 */
export const fake_container = (dir: string, magic = true) => {
	const db = killed_write(join(dir, ".codegraph", "killed.db"));
	const container = join(dir, ".codegraph", CONTAINER);
	for (const suffix of ["", "-wal", "-shm"])
		renameSync(`${db}${suffix}`, `${container}${suffix}`);
	if (magic) {
		const fd = openSync(container, "r+");
		writeSync(fd, "CGCOW-CONTAINER1", 0);
		closeSync(fd);
	}
	return container;
};

/** Resolves once `child` writes to its stdout; rejects when it exits first. */
export const until_ready = (child: ChildProcess, what: string) =>
	new Promise<void>((resolve, reject) => {
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.stdout?.once("data", () => resolve());
		child.once("exit", (code, signal) =>
			reject(new Error(`${what} exited (${code ?? signal}) first: ${stderr}`)),
		);
	});

/** Registers `child` for {@link clean_up}. */
export const track = (child: ChildProcess) => {
	started.push(child);
	return child;
};

/** Holds files open as the runtime CodeGraph runs on. */
const NODE_HOLDER = `const fs = require("node:fs");
const files = JSON.parse(process.argv[1]);
const held = [
	...(files.rw ?? []).map((path) => fs.openSync(path, "r+")),
	...(files.ro ?? []).map((path) => fs.openSync(path, "r")),
];
console.log("ready");
setInterval(() => {}, 60_000);
`;

/** Holds files open and maps files, which Node cannot do without a real library. */
const MAPPING_HOLDER = `import json, mmap, os, signal, sys
files = json.loads(sys.argv[1])
held = [os.open(path, os.O_RDWR) for path in files.get("rw", [])]
held += [os.open(path, os.O_RDONLY) for path in files.get("ro", [])]
maps = [mmap.mmap(os.open(path, os.O_RDONLY), 0, prot=mmap.PROT_READ) for path in files.get("mapped", [])]
print("ready", flush=True)
signal.pause()
`;

/**
 * A process that holds `rw` open for reading and writing and `ro` for
 * reading only, and maps each file in `mapped`, until killed. It runs on
 * this test's Node, or on Python when it maps files.
 */
export const hold = async (files: {
	readonly rw?: readonly string[];
	readonly ro?: readonly string[];
	readonly mapped?: readonly string[];
}) => {
	const options: SpawnOptions = {
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, NODE_OPTIONS: "" },
	};
	const spec = JSON.stringify(files);
	const holder = track(
		files.mapped
			? spawn("python3", ["-I", "-c", MAPPING_HOLDER, spec], options)
			: spawn(process.execPath, ["-e", NODE_HOLDER, spec], options),
	);
	await until_ready(holder, "the holder");
	return holder;
};

/** Runs {@link WAL_FLUSH_SCRIPT} on `db` with no floor wait, and `cgcow` when given. */
export const run_flush_script = (db: string, log: string, cgcow?: string) => {
	const { dev, ino } = identity(db);
	spawnSync(
		process.execPath,
		[
			"-e",
			WAL_FLUSH_SCRIPT,
			db,
			dev,
			ino,
			String(WAL_FLOOR_BYTES),
			log,
			"0",
			...(cgcow ? [cgcow] : []),
		],
		{ stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" } },
	);
};

/**
 * The records of a flush that runs detached, once it has written one, or
 * none after {@link FLUSH_WAIT_MS}. This watches the log's directory.
 */
export const flush_records = (log: string) =>
	new Promise<Record<string, unknown>[]>((resolve) => {
		mkdirSync(dirname(log), { recursive: true });
		const finish = () => {
			clearTimeout(bound);
			watcher.close();
			resolve(records(log));
		};
		const settle = () => {
			if (records(log).length > 0) finish();
		};
		const watcher = watch(dirname(log), settle);
		const bound = setTimeout(finish, FLUSH_WAIT_MS);
		settle();
	});
