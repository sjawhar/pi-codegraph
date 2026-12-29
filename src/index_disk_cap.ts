/**
 * A bound on the disk an index build may take.
 *
 * A full build of a large repository writes a database of gigabytes. In a session pod the whole volume is tens of
 * gigabytes and holds every checkout, so one build can fill it. This module measures the index of a running build
 * and answers when it has passed its cap. The runner stops the build at that point.
 *
 * It does not act on a shared base of INFRA-6812, whose bytes that spec already bounds: the base store (R19), the
 * free space before a download (R7, R16) and the hour in which an unused base leaves (R5). A second bound over the
 * same bytes would fight those. It says so rather than keeping quiet.
 */
import { execFile } from "node:child_process";
import {
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";

const DATABASE = "codegraph.db";
const INDEX_FILES = [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`];
const OVERLAY_DATABASE = /^overlay-[a-f0-9]{64}\.db$/;
const CAP_VARIABLE = "CODEGRAPH_INDEX_CAP_BYTES";

/** How long the origin of a checkout may take to read, before the shared list is left unmatched. */
const GIT_TIMEOUT_MS = 5_000;
/** The free bytes of the disk, divided by this, is the default cap. */
const FREE_SHARE = 4;

/** What a call does about the disk: watch the index it builds, or leave it to another bound. */
export type CapPlan =
	| {
			readonly kind: "watch";
			readonly directory: string;
			readonly cap_bytes: number;
			readonly free_bytes: number;
			/** The cap came from the environment variable, not from the free space. */
			readonly configured: boolean;
			/** The directory was not there when the call started, so this call makes it. */
			readonly created: boolean;
			/** What the call says about the bound it took, when the shared list could not be matched. */
			readonly note?: string;
	  }
	| { readonly kind: "declined"; readonly reason: string };

async function optional_stat(path: string) {
	try {
		return await stat(path);
	} catch {
		return undefined;
	}
}

async function entries(directory: string) {
	try {
		return await readdir(directory);
	} catch {
		return [] as string[];
	}
}

/** The nearest ancestor of `path` that exists, so a directory a build has yet to make can still be measured. */
async function existing_ancestor(path: string): Promise<string | undefined> {
	let current = resolve(path);
	for (;;) {
		if (await optional_stat(current)) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** The free bytes of the disk that holds `path`, as the kernel reports them to this user. */
export async function free_bytes(path: string): Promise<number | undefined> {
	const start = await existing_ancestor(path);
	if (!start) return undefined;
	try {
		const data = await statfs(start);
		return Number(data.bsize) * Number(data.bavail);
	} catch {
		return undefined;
	}
}

/** The bytes the index in `directory` holds now: its database and the two files SQLite keeps beside it. */
export async function index_size(directory: string): Promise<number> {
	let total = 0;
	for (const file of INDEX_FILES) {
		const data = await optional_stat(join(directory, file));
		if (data?.isFile()) total += data.size;
	}
	return total;
}

function configured_cap(): number | undefined {
	const text = process.env[CAP_VARIABLE]?.trim();
	if (!text) return undefined;
	const value = Number(text);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

type SharedConfig = {
	readonly store?: string;
	readonly repositories: readonly string[];
};

/** The CodeGraph shared configuration of this consumer, when it has one. */
async function shared_config(): Promise<SharedConfig | undefined> {
	const path = join(
		process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"),
		"codegraph",
		"shared.json",
	);
	try {
		const input = JSON.parse(await readFile(path, "utf8"));
		const repositories = Array.isArray(input?.repositories)
			? input.repositories
					.map((entry: { repo?: unknown }) => entry?.repo)
					.filter((repo: unknown): repo is string => typeof repo === "string")
			: [];
		return { store: absolute(input?.store), repositories };
	} catch {
		return undefined;
	}
}

function absolute(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const path = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
	return isAbsolute(path) ? normalize(path) : undefined;
}

/** The store of shared bases, from the environment or the shared configuration, when a consumer has one. */
function shared_store(config: SharedConfig | undefined): string | undefined {
	const configured = process.env.CODEGRAPH_SHARED_DIR?.trim();
	if (configured && isAbsolute(configured)) return normalize(configured);
	return config?.store;
}

const run_git = promisify(execFile);

/** The origin URL of the checkout at `root`, or undefined when git cannot answer. */
async function git_origin(root: string): Promise<string | undefined> {
	try {
		const { stdout } = await run_git(
			"git",
			[
				"--no-optional-locks",
				"-C",
				root,
				"config",
				"--get",
				"remote.origin.url",
			],
			{ timeout: GIT_TIMEOUT_MS, windowsHide: true },
		);
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** The repository of the checkout that holds `directory`, as the shared list names one, or undefined. */
async function checkout_repository(
	directory: string,
): Promise<string | undefined> {
	const root = await existing_ancestor(dirname(directory));
	if (!root) return undefined;
	const origin = await git_origin(root);
	if (!origin) return undefined;
	const scp = /^(?:[^@/:]+@)?([^/:]+):([^/].*)$/.exec(origin);
	let host: string;
	let path: string;
	if (origin.includes("://")) {
		try {
			const url = new URL(origin);
			host = url.hostname;
			path = url.pathname.replace(/^\//, "");
		} catch {
			return undefined;
		}
	} else if (scp?.[1] && scp[2]) {
		host = scp[1];
		path = scp[2];
	} else {
		return undefined;
	}
	return `${host.toLowerCase()}/${path.replace(/\/$/, "").replace(/\.git$/, "")}`;
}

async function inside(directory: string, store: string): Promise<boolean> {
	const start = await existing_ancestor(directory);
	if (!start) return false;
	const [path, root] = await Promise.all([
		realpath(start).catch(() => resolve(start)),
		realpath(store).catch(() => normalize(store)),
	]);
	return (
		path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
	);
}

/**
 * What the call does about `directory`, which is where its build writes the index.
 *
 * It declines a directory in the store of shared bases and a directory that holds a checkout's overlay: INFRA-6812
 * bounds both, and its own garbage collection removes what it installs.
 */
export async function plan_index_cap(directory: string): Promise<CapPlan> {
	const config = await shared_config();
	const store = shared_store(config);
	if (store && (await inside(directory, store))) {
		return {
			kind: "declined",
			reason: `${directory} is in the store of shared CodeGraph bases (${store}), whose size the store's own limit and its collection of unused bases bound`,
		};
	}
	if ((await entries(directory)).some((file) => OVERLAY_DATABASE.test(file))) {
		return {
			kind: "declined",
			reason: `${directory} holds a checkout's overlay of a shared base, whose size the shared index rules bound`,
		};
	}
	let note: string | undefined;
	if (config?.repositories.length) {
		const repository = await checkout_repository(directory);
		if (repository && config.repositories.includes(repository)) {
			return {
				kind: "declined",
				reason: `${repository} is in this consumer's list of shared repositories, which builds no full index of its own`,
			};
		}
		if (!repository) {
			note = `CodeGraph bounded the disk of this build, but could not read the origin of the checkout at ${dirname(directory)}, so it could not tell whether the shared list names it.`;
		}
	}
	const created = !(await optional_stat(directory));
	const free = await free_bytes(directory);
	const configured = configured_cap();
	const cap =
		configured ??
		(free === undefined ? undefined : Math.floor(free / FREE_SHARE));
	if (cap === undefined || cap <= 0) {
		return {
			kind: "declined",
			reason: `the free space of the disk that holds ${directory} could not be read, and ${CAP_VARIABLE} is not set, so no cap could be taken`,
		};
	}
	return {
		kind: "watch",
		directory,
		cap_bytes: cap,
		free_bytes: free ?? 0,
		configured: configured !== undefined,
		created,
		note,
	};
}

/** A size in the largest unit it fills, so that a megabyte does not read as 0.00 GiB. */
function size_text(bytes: number): string {
	const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return unit === 0 ? `${bytes} bytes` : `${value.toFixed(2)} ${units[unit]}`;
}

export type WatchPlan = Extract<CapPlan, { kind: "watch" }>;

/** What the runner says when it stops a build that passed its cap. The runner adds what became of the index. */
export function cap_message(plan: WatchPlan, size: number): string {
	const source = plan.configured
		? CAP_VARIABLE
		: `a quarter of the ${size_text(plan.free_bytes)} free on its disk when the call started`;
	return (
		`CodeGraph stopped its build: the index in ${plan.directory} reached ${size_text(size)} (${size} bytes), ` +
		`past its cap of ${size_text(plan.cap_bytes)} (${source}). ` +
		`Index a smaller path, or set ${CAP_VARIABLE} for a disk that has the room.`
	);
}

/**
 * Removes the index a stopped build left, only when its call made the directory, and says what became of it. The
 * runner calls it after the build's processes have exited, so nothing writes the directory again.
 */
export async function settle_index(plan: WatchPlan): Promise<string> {
	if (!plan.created)
		return `The index that was in ${plan.directory} before this call is kept.`;
	try {
		await rm(plan.directory, { recursive: true, force: true });
		return `This call made ${plan.directory}, and it is removed.`;
	} catch (error) {
		return `This call made ${plan.directory}, and it could not be removed: ${String(error)}`;
	}
}

/** What the runner says when another bound owns the directory, so that an abstention is as readable as a stop. */
export function declined_message(reason: string): string {
	return `CodeGraph did not bound the disk of this build: ${reason}.`;
}
