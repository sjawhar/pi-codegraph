import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export async function proc_stat(pid: number) {
	const stat = await readFile(`/proc/${pid}/stat`, "utf8");
	// comm can contain spaces and parentheses; the other fields follow its last ')'.
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

export type ProcessIdentity = { readonly pid: number; readonly start: string };

export async function descendants(pid: number) {
	if (process.platform !== "linux") return [];
	const seen = new Set([pid]);
	const children: ProcessIdentity[] = [];
	const visit = async (parent: number) => {
		const tasks = `/proc/${parent}/task`;
		for (const thread of await readdir(tasks).catch(() => [])) {
			const list = await readFile(
				join(tasks, thread, "children"),
				"utf8",
			).catch(() => "");
			for (const item of list.trim().split(" ")) {
				const child = Number(item);
				if (!Number.isSafeInteger(child) || child <= 0 || seen.has(child))
					continue;
				seen.add(child);
				const fields = await proc_stat(child).catch(() => []);
				const start = fields[19];
				if (Number(fields[1]) !== parent || start === undefined) continue;
				children.push({ pid: child, start });
				await visit(child);
			}
		}
	};
	await visit(pid);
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
