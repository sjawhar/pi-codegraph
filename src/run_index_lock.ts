/** A run and CodeGraph's own index lock, before the CLI starts and after it refuses. */

import { setTimeout as wait } from "node:timers/promises";
import {
	busy_message,
	describe_holder,
	type HolderObservation,
	LOCK_WAIT_MS,
	observe_holder,
	POLL_MS,
	read_holder,
	reused_lock_pid,
	try_unlock,
} from "./index_lock";
import type { RunnerResult } from "./run";

/**
 * Before a write or unlock starts the CLI: gives the index lock's holder
 * LOCK_WAIT_MS to go. Returns the call's answer when the call ends here (an
 * unlock that cleared the lock, or a holder that stayed), else undefined.
 */
export async function index_lock_answer(
	action: string,
	directory: string,
	signal: AbortSignal,
): Promise<RunnerResult | undefined> {
	const until = performance.now() + LOCK_WAIT_MS;
	let previous: HolderObservation | undefined;
	while (!signal.aborted) {
		const unlock =
			action === "unlock" ? await try_unlock(directory, signal) : undefined;
		if (unlock && "message" in unlock) {
			return {
				stdout_head: unlock.message,
				stderr: "",
				exit_code: 0,
				temp_file_path: "",
			};
		}
		const holder = unlock?.holder ?? (await read_holder(directory));
		if (!holder) break;
		if (
			!previous ||
			previous.holder.pid !== holder.pid ||
			previous.holder.since !== holder.since
		) {
			previous = observe_holder(holder);
		}
		if (performance.now() >= until) {
			return {
				stdout_head: busy_message(holder, previous.action),
				stderr: "",
				exit_code: -1,
				temp_file_path: "",
			};
		}
		await wait(POLL_MS, undefined, { signal });
	}
	return undefined;
}

/** Who holds the lock a write's CLI refused for, from its `output` and the lock. */
export function native_lock_message(
	directory: string | undefined,
	output: string,
): Promise<string> {
	const pid = /\bPID (\d+)\b/i.exec(output)?.[1];
	const describe = async () => {
		const holder = directory ? await read_holder(directory, true) : undefined;
		if (holder) return describe_holder(holder);
		if (directory && (await reused_lock_pid(directory)) !== undefined)
			return "CodeGraph found a stale index lock. Run its unlock action, then retry.";
		return busy_message(undefined, undefined, pid);
	};
	return Promise.race([
		describe(),
		wait(POLL_MS, busy_message(undefined, undefined, pid)),
	]);
}
