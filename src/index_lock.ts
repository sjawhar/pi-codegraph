import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

export const LOCK_WAIT_MS = 2000;
export const POLL_MS = 150;

export type LockHolder = {
	readonly pid: number;
	readonly action?: string;
	readonly since: number;
};

function alive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

// procfs may wait on the holder's memory map. Never queue one read per tool call.
let command_probe:
	| { pid: number; value: Promise<string | undefined> }
	| undefined;
function holder_command(pid: number) {
	if (process.platform !== "linux") return undefined;
	if (!command_probe) {
		command_probe = {
			pid,
			value: readFile(`/proc/${pid}/cmdline`, "utf8")
				.catch(() => undefined)
				.finally(() => {
					command_probe = undefined;
				}),
		};
	}
	return command_probe.pid === pid ? command_probe.value : undefined;
}

function codegraph_action(command: string): string | undefined {
	const args = command.split("\0");
	const cli = args.findIndex((arg) =>
		/^(?:codegraph|codegraph\.js|codegraph\.exe)$/.test(basename(arg)),
	);
	if (cli === -1) return undefined;
	const action = args[cli + 1];
	return action && /^[a-z][a-z-]*$/.test(action) ? action : "unknown";
}

async function lock_record(path: string): Promise<LockHolder | undefined> {
	try {
		const info = await lstat(path);
		if (!info.isFile() || info.size > 4096) return undefined;
		const content = (await readFile(path, "utf8")).trim();
		if (path.endsWith(".lock")) {
			const pid = /^\d+$/.test(content) ? Number(content) : 0;
			return alive(pid) ? { pid, since: info.mtimeMs } : undefined;
		}
		const record = JSON.parse(content) as {
			pid?: unknown;
			mode?: unknown;
			startedAt?: unknown;
		};
		if (typeof record.pid !== "number" || !alive(record.pid)) return undefined;
		return {
			pid: record.pid,
			since:
				typeof record.startedAt === "number" && record.startedAt > 0
					? record.startedAt
					: info.mtimeMs,
			action:
				record.mode === "rebuild"
					? "index"
					: record.mode === "daemon"
						? "serve"
						: undefined,
		};
	} catch {
		return undefined;
	}
}

export async function read_holder(directory: string, writer = false) {
	return (
		(await lock_record(join(directory, "codegraph.lock"))) ??
		(await lock_record(join(directory, "rebuild.pid"))) ??
		(writer ? await lock_record(join(directory, "writer.pid")) : undefined)
	);
}

export function observe_holder(holder: LockHolder) {
	const probe = holder_command(holder.pid);
	return { holder, command: probe, action: holder.action, unrelated: false };
}

export async function resolve_holder_command(observation: HolderObservation) {
	const command = await observation.command;
	if (!command) return;
	const action = codegraph_action(command);
	if (action) observation.action = action;
	else observation.unrelated = true;
}

export type HolderObservation = {
	readonly holder: LockHolder;
	readonly command: Promise<string | undefined> | undefined;
	action: string | undefined;
	unrelated: boolean;
};

export function busy_message(
	holder?: LockHolder,
	action = holder?.action,
	fallback_pid?: string,
) {
	const age = holder
		? `${(Math.max(0, Date.now() - holder.since) / 1000).toFixed(1)}s`
		: "unknown";
	return `CodeGraph index busy: PID ${holder?.pid ?? fallback_pid ?? "unknown"}, action ${action ?? "unknown"}, age ${age}.`;
}

export const NATIVE_LOCK_REFUSAL =
	/CodeGraph database is locked by another process|Could not acquire file lock|Sync could not acquire the file lock|(?:Another|An) index rebuild is (?:already )?in progress|CodeGraph writer lock held by/i;

async function process_progress(pid: number): Promise<string> {
	const proc = `/proc/${pid}`;
	const stat = await readFile(join(proc, "stat"), "utf8");
	// comm can contain spaces and parentheses. Fields 14 and 15 follow its last ')'.
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	const io = await readFile(join(proc, "io"), "utf8");
	const children = (
		await readFile(join(proc, "task", String(pid), "children"), "utf8")
	).trim();
	let progress = `${pid}:${fields[11]}:${fields[12]}:${/^rchar: (\d+)$/m.exec(io)?.[1]}`;
	for (const child of children.split(" ")) {
		if (/^[1-9]\d*$/.test(child))
			progress += `/${await process_progress(Number(child))}`;
	}
	return progress;
}

export async function reader_progress(pid: number | undefined) {
	if (process.platform !== "linux" || pid === undefined) return undefined;
	try {
		return await process_progress(pid);
	} catch {
		// An exited child or an unavailable measurement cannot prove a stall.
		return undefined;
	}
}
