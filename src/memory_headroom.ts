/**
 * Free memory for one more CodeGraph build, read from this process's memory
 * cgroup, or from /proc/meminfo on a host whose cgroup path has no limit.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";

/** Where the measurement reads; tests point these at fixtures. */
export const MEMORY_SOURCES = {
	cgroup_root: "/sys/fs/cgroup",
	proc_root: "/proc",
};

export type Headroom = {
	readonly available: number;
	readonly limit: number;
	readonly used: number;
	readonly source: string;
	/** The smallest limit on the path, and its level: nothing larger ever fits. */
	readonly ceiling: { readonly limit: number; readonly source: string };
};

/** A level with a memory limit that could not be measured, and why. */
export type Unmeasured = { readonly unmeasured: string };

const NO_LIMIT = Number.POSITIVE_INFINITY;

/** A cgroup file's count: Infinity for "max", NaN when it is not a count. */
async function number_file(path: string) {
	const text = (await readFile(path, "utf8")).trim();
	if (text === "max") return NO_LIMIT;
	return /^\d+$/.test(text) ? Number(text) : Number.NaN;
}

/** Undoes the octal escapes mountinfo writes for space, tab, newline and backslash. */
const mount_field = (field: string) =>
	field.replace(/\\([0-7]{3})/g, (_, code: string) =>
		String.fromCharCode(Number.parseInt(code, 8)),
	);

/**
 * This process's cgroup directory under `root`, or why it cannot be placed
 * there. /proc/self/cgroup names the cgroup from the root of this process's
 * cgroup namespace, and so does the root field of each cgroup2 mount in
 * /proc/self/mountinfo: the directory is the mount point plus the part of the
 * membership below the mount's root.
 */
async function cgroup_directory(
	root: string,
): Promise<{ directory: string } | { unresolved: string }> {
	const self = join(MEMORY_SOURCES.proc_root, "self");
	const unresolved = (why: string) => ({
		unresolved: `it could not place this process's memory cgroup: ${why}`,
	});
	const read = async (file: string) => {
		try {
			return { text: await readFile(join(self, file), "utf8") };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			return unresolved(`it could not read ${join(self, file)} (${code})`);
		}
	};
	const cgroup = await read("cgroup");
	if ("unresolved" in cgroup) return cgroup;
	const membership = cgroup.text
		.split("\n")
		.find((line) => line.startsWith("0::"))
		?.slice(3);
	if (membership === undefined)
		return unresolved(`${join(self, "cgroup")} names no cgroup2 membership`);
	if (!membership.startsWith("/") || membership.split("/").includes(".."))
		return unresolved(
			`${join(self, "cgroup")} names the cgroup ${membership}, which is not a path`,
		);
	const mounts = await read("mountinfo");
	if ("unresolved" in mounts) return mounts;
	let mount_root: string | undefined;
	for (const line of mounts.text.split("\n")) {
		const [mount, filesystem] = line.split(" - ");
		const fields = mount?.split(" ") ?? [];
		if (
			filesystem?.startsWith("cgroup2 ") &&
			fields[3] !== undefined &&
			fields[4] !== undefined &&
			resolve(mount_field(fields[4])) === root
		)
			mount_root = mount_field(fields[3]);
	}
	if (mount_root === undefined)
		return unresolved(
			`${join(self, "mountinfo")} shows no cgroup2 mount at ${root}`,
		);
	const below = posix.relative(mount_root, membership);
	if (below === ".." || below.startsWith("../"))
		return unresolved(
			`its cgroup ${membership} is outside the cgroup2 mount at ${root}, whose root is ${mount_root}`,
		);
	const directory = resolve(root, below);
	const found = await stat(directory).catch(() => undefined);
	if (!found?.isDirectory())
		return unresolved(`its cgroup directory ${directory} does not exist`);
	return { directory };
}

/** memory.max at `directory`: Infinity when the level has none, NaN when unreadable. */
async function limit_at(directory: string) {
	try {
		return await number_file(join(directory, "memory.max"));
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? NO_LIMIT
			: Number.NaN;
	}
}

/**
 * Page cache at `directory` that the kernel can reclaim without writeback:
 * file pages less dirty and writeback pages, less what its child cgroups'
 * memory.min or memory.low protects of what each uses. 0 when memory.stat
 * lacks those counts.
 */
async function reclaimable_cache(directory: string) {
	const stat = await readFile(join(directory, "memory.stat"), "utf8").catch(
		() => "",
	);
	const count = (key: string) =>
		Number(new RegExp(`^${key} (\\d+)$`, "m").exec(stat)?.[1] ?? Number.NaN);
	const cache =
		count("active_file") +
		count("inactive_file") -
		count("file_dirty") -
		count("file_writeback");
	if (!Number.isFinite(cache)) return 0;
	let held = 0;
	const children = await readdir(directory, { withFileTypes: true }).catch(
		() => [],
	);
	for (const child of children) {
		if (!child.isDirectory()) continue;
		const [min, low, current] = await Promise.all(
			["memory.min", "memory.low", "memory.current"].map((file) =>
				number_file(join(directory, child.name, file)).catch(() => Number.NaN),
			),
		);
		const protection = Math.max(min || 0, low || 0);
		// Protection covers only what the child uses; an unread use keeps all of it.
		held += Number.isNaN(current)
			? protection
			: Math.min(protection, current ?? protection);
	}
	return Number.isFinite(held) ? Math.max(0, cache - held) : 0;
}

/** MemAvailable under MemTotal, for a process that no cgroup limit applies to. */
async function machine_headroom(): Promise<Headroom | Unmeasured> {
	const source = join(MEMORY_SOURCES.proc_root, "meminfo");
	const info = await readFile(source, "utf8").catch(() => "");
	const kib = (key: string) =>
		Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(info)?.[1]) * 1024;
	const limit = kib("MemTotal");
	const available = kib("MemAvailable");
	if (!Number.isFinite(limit) || !Number.isFinite(available))
		return {
			unmeasured: `it could not read MemTotal and MemAvailable in ${source}`,
		};
	return {
		available,
		limit,
		used: limit - available,
		source,
		ceiling: { limit, source },
	};
}

/**
 * Free memory for one more process tree: the smallest gap between memory.max
 * and use at each level of this process's cgroup. Clean page cache is not use
 * here: the kernel reclaims it before it kills, and a pod's cache alone can
 * fill most of its limit. Dirty and writeback pages, and cache a child cgroup
 * protects, are use. A level with a limit whose limit or use cannot be read is
 * unmeasured: the levels around it do not stand in for it. So is a cgroup that
 * cannot be placed: the machine's figures say nothing of a container's limit.
 * Only a placed cgroup with no limit on its path falls back to MemAvailable.
 */
export async function memory_headroom(): Promise<Headroom | Unmeasured> {
	const root = resolve(MEMORY_SOURCES.cgroup_root);
	let best: Omit<Headroom, "ceiling"> | undefined;
	let ceiling: Headroom["ceiling"] | undefined;
	const placed = await cgroup_directory(root);
	if ("unresolved" in placed) return { unmeasured: placed.unresolved };
	let directory: string | undefined = placed.directory;
	while (directory !== undefined) {
		const limit = await limit_at(directory);
		if (Number.isNaN(limit))
			return {
				unmeasured: `it could not read ${join(directory, "memory.max")}`,
			};
		if (limit !== NO_LIMIT) {
			const current = await number_file(
				join(directory, "memory.current"),
			).catch(() => Number.NaN);
			if (!Number.isFinite(current))
				return {
					unmeasured: `it could not read ${join(directory, "memory.current")}`,
				};
			const used = Math.max(0, current - (await reclaimable_cache(directory)));
			const available = limit - used;
			if (!best || available < best.available)
				best = { available, limit, used, source: directory };
			if (!ceiling || limit < ceiling.limit)
				ceiling = { limit, source: directory };
		}
		const parent = dirname(directory);
		directory = directory === root || parent === directory ? undefined : parent;
	}
	if (best && ceiling) return { ...best, ceiling };
	return machine_headroom();
}

/**
 * What this process itself holds that the kernel cannot reclaim while it
 * runs: its anonymous and shared-memory pages, as a pod has no swap. A build
 * waits in this process, so this much of each limit on its path stays in use
 * for the whole wait. Read as proportional counts from
 * /proc/self/smaps_rollup: a page mapped twice, or shared with another
 * process, is charged to a cgroup once, and the resident counts of
 * /proc/self/status count it once per mapping. Too high a count here lowers
 * the memory a build waits for. Those resident counts when smaps_rollup gives
 * no proportional ones, and Node's resident size, which also counts file
 * pages, when neither file can be read.
 */
export async function own_use() {
	const read = async (name: string, keys: readonly string[]) => {
		const source = join(MEMORY_SOURCES.proc_root, "self", name);
		const text = await readFile(source, "utf8").catch(() => "");
		return keys.reduce(
			(sum, key) =>
				sum +
				Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(text)?.[1]) *
					1024,
			0,
		);
	};
	for (const [name, keys] of [
		["smaps_rollup", ["Pss_Anon", "Pss_Shmem"]],
		["status", ["RssAnon", "RssShmem"]],
	] as const) {
		const held = await read(name, keys);
		if (Number.isFinite(held)) return held;
	}
	return process.memoryUsage().rss;
}
