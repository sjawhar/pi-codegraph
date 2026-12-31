import { readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

function parse_stat(stat: string) {
	// comm can contain spaces and parentheses; the other fields follow its last ')'.
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

export async function proc_stat(pid: number) {
	return parse_stat(await readFile(`/proc/${pid}/stat`, "utf8"));
}

export type ProcessIdentity = { readonly pid: number; readonly start: string };

// Some kernels (CONFIG_PROC_CHILDREN off, as in our session pods) have no
// /proc/PID/task/TID/children file. There, read each process's parent instead.
async function listed_children(parent: number) {
	const tasks = `/proc/${parent}/task`;
	const found: number[] = [];
	for (const thread of await readdir(tasks).catch(() => [])) {
		const list = await readFile(join(tasks, thread, "children"), "utf8").catch(
			(error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : ""),
		);
		if (list === null) return undefined;
		for (const item of list.trim().split(" ")) found.push(Number(item));
	}
	return found;
}

// One synchronous pass: on a loaded pod, ~280 awaited reads one after another
// took 0.3-0.45 s, which a reader's idle wait and a stop's listing both pay;
// the same reads done synchronously took about 6 ms.
function children_by_parent() {
	const by_parent = new Map<number, number[]>();
	let entries: string[] = [];
	try {
		entries = readdirSync("/proc");
	} catch {}
	for (const entry of entries) {
		const pid = Number(entry);
		if (!Number.isSafeInteger(pid) || pid <= 0) continue;
		let parent = Number.NaN;
		try {
			parent = Number(parse_stat(readFileSync(`/proc/${pid}/stat`, "utf8"))[1]);
		} catch {
			// The process exited after the directory was read.
		}
		if (!Number.isSafeInteger(parent)) continue;
		by_parent.set(parent, [...(by_parent.get(parent) ?? []), pid]);
	}
	return by_parent;
}

export async function descendants(pid: number) {
	if (process.platform !== "linux") return [];
	const start = (await proc_stat(pid).catch(() => []))[19];
	if (!start) return [];
	const seen = new Set([pid]);
	const children: ProcessIdentity[] = [];
	let scanned: Map<number, number[]> | undefined;
	const visit = async (parent: number, parent_start: string): Promise<void> => {
		let list = scanned ? scanned.get(parent) : await listed_children(parent);
		if (list === undefined && !scanned) {
			scanned = children_by_parent();
			list = scanned.get(parent);
		}
		for (const child of list ?? []) {
			if (!Number.isSafeInteger(child) || child <= 0 || seen.has(child))
				continue;
			seen.add(child);
			const fields = await proc_stat(child).catch(() => []);
			const start = fields[19];
			// A child cannot start before its parent: an older process means
			// the parent's PID was reused.
			if (
				Number(fields[1]) !== parent ||
				start === undefined ||
				Number(start) < Number(parent_start)
			)
				continue;
			children.push({ pid: child, start });
			await visit(child, start);
		}
	};
	await visit(pid, start);
	// A reused root PID makes the listing another process's.
	if ((await proc_stat(pid).catch(() => []))[19] !== start) return [];
	return children;
}

export async function signal_descendants(
	children: readonly ProcessIdentity[],
	signal: NodeJS.Signals,
) {
	// Signal leaves first, before their launcher can exit and reparent them.
	for (let i = children.length - 1; i >= 0; i--) {
		const child = children[i];
		if (!child) continue;
		try {
			if ((await proc_stat(child.pid))[19] === child.start)
				process.kill(child.pid, signal);
		} catch {
			// A process can exit between checking its identity and signaling it.
		}
	}
}

export async function descendants_exited(children: readonly ProcessIdentity[]) {
	for (const child of children) {
		try {
			const fields = await proc_stat(child.pid);
			if (fields[19] === child.start && fields[0] !== "Z") return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
		}
	}
	return true;
}

export async function reader_progress(pid: number | undefined) {
	if (process.platform !== "linux" || pid === undefined) return undefined;
	try {
		const children = await descendants(pid);
		let counters = "";
		for (const id of [pid, ...children.map((child) => child.pid)]) {
			const fields = await proc_stat(id);
			const io = await readFile(`/proc/${id}/io`, "utf8");
			// SQLite's mapped reads move page-fault counters without read() bytes.
			counters += `/${id}:${fields[7]}:${fields[9]}:${fields[11]}:${fields[12]}:${/^rchar: (\d+)$/m.exec(io)?.[1]}`;
		}
		return { counters, children };
	} catch {
		// An exited child or an unavailable measurement cannot prove a stall.
		return undefined;
	}
}
