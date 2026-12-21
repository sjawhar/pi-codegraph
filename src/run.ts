/**
 * CodeGraph CLI runner — streaming spawn with temp-file capture.
 *
 * Task 5: replaces `execFileSync` (2 MiB cap) with `spawn` that captures
 * full stdout and stderr to a temp file while keeping a bounded in-memory head.
 * No shell interpolation. No 2 MiB cap.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
	busy_message,
	type HolderObservation,
	LOCK_WAIT_MS,
	NATIVE_LOCK_REFUSAL,
	observe_holder,
	POLL_MS,
	read_holder,
	reader_progress,
	resolve_holder_command,
} from "./index_lock";
import { prepare_index_target } from "./index_target";
import {
	type FlushTarget,
	find_flush_target,
	start_wal_flush,
} from "./wal_flush";

/** Shape returned by the streaming runner. */
export type RunnerResult = {
	stdout_head: string;
	stderr: string;
	exit_code: number;
	temp_file_path: string;
};

/** Minimal type shape for spawn() result so `as unknown as` avoids @types/node version-specific narrowing. */
type ChildProcessHandle = {
	pid?: number;
	stdout: OutputStream | null;
	stderr: OutputStream | null;
	exitCode: number | null;
	signalCode: NodeJS.Signals | null;
	kill: (signal?: NodeJS.Signals | number) => boolean;
	on: ((event: "error", cb: (err: NodeJS.ErrnoException) => void) => void) &
		((event: "close", cb: (code: number | null) => void) => void);
};

type OutputStream = {
	on: (event: "data", cb: (chunk: Buffer) => void) => void;
	destroy: () => void;
};

const READ_DEADLINE_MS = 10 * 60_000;
const INDEX_DEADLINE_MS = 30 * 60_000;
const STOP_GRACE_MS = 15_000;

/**
 * Maximum in-memory head bytes (~3x SDK truncation limit of 50KB).
 * The full output is always captured to the temp file.
 */
const MAX_HEAD_BYTES = 150_000;

/** Bytes of randomness for temp-file name uniqueness. */
const RANDOM_BYTES_LENGTH = 4;

/**
 * Runs the CodeGraph CLI via streaming `spawn` — no shell interpolation.
 *
 * Captures full stdout and stderr to a unique temp file under `os.tmpdir()` and
 * accumulates a bounded in-memory stdout head for the returned text.
 *
 * On spawn failure (binary missing), resolves with descriptive text and
 * an empty temp_file_path so callers never see a thrown error.
 *
 * @param args - CLI arguments (first element is the codegraph subcommand).
 * @param cwd - Working directory. Defaults to `process.cwd()`.
 * @param signal - Abort signal used to stop an in-flight CodeGraph process.
 * @returns Promise resolving to structured runner result.
 */
export const run_codegraph = (
	args: readonly string[],
	cwd?: string,
	signal?: AbortSignal,
): Promise<RunnerResult> =>
	new Promise<RunnerResult>((resolve) => {
		const action = args[0] ?? "unknown";
		const write_action =
			action === "init" || action === "index" || action === "sync";
		const working_dir = cwd ?? process.cwd();
		const background = new AbortController();
		let child: ChildProcessHandle | undefined;
		let file_stream: WriteStream | undefined;
		let stdout_head = "";
		let stderr = "";
		let activity = 0;
		let stop_message: string | undefined;
		let force_stop: NodeJS.Timeout | undefined;
		let flush_target: FlushTarget | undefined;
		let settled = false;

		const finish = (result: RunnerResult): void => {
			if (settled) return;
			settled = true;
			background.abort();
			clearTimeout(deadline);
			clearTimeout(force_stop);
			signal?.removeEventListener("abort", on_abort);
			resolve(result);
		};
		const failed = (message: string): RunnerResult => ({
			stdout_head: message,
			stderr,
			exit_code: -1,
			temp_file_path: "",
		});
		const close = (result: RunnerResult) => {
			background.abort();
			if (!file_stream || file_stream.destroyed) {
				finish({ ...result, temp_file_path: "" });
			} else {
				file_stream.end((error?: Error | null) =>
					finish(error ? { ...result, temp_file_path: "" } : result),
				);
			}
		};
		const detach = (): void => {
			if (child?.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			child?.stdout?.destroy();
			child?.stderr?.destroy();
			file_stream?.destroy();
		};
		const stop = (message: string): void => {
			if (settled || stop_message !== undefined) return;
			stop_message = message;
			background.abort();
			if (!child) {
				finish(failed(message));
				return;
			}
			force_stop = setTimeout(() => {
				detach();
				finish(failed(message));
			}, STOP_GRACE_MS);
			const stopping = child;
			if (stopping.exitCode === null && stopping.signalCode === null) {
				if (write_action && stopping.pid !== undefined) {
					void find_flush_target(stopping.pid).then((target) => {
						if (
							target &&
							stopping.exitCode === null &&
							stopping.signalCode === null
						)
							flush_target = target;
						if (!settled) stopping.kill("SIGTERM");
					});
				} else stopping.kill("SIGTERM");
			}
		};
		const deadline_ms = write_action ? INDEX_DEADLINE_MS : READ_DEADLINE_MS;
		const deadline = setTimeout(() => {
			stop(
				`CodeGraph ${action} timed out after ${deadline_ms / 60_000} minutes.`,
			);
		}, deadline_ms);
		const on_abort = (): void => stop("CodeGraph execution was cancelled.");
		signal?.addEventListener("abort", on_abort, { once: true });
		if (signal?.aborted) {
			on_abort();
			return;
		}

		const run = async () => {
			const target = await prepare_index_target(
				args,
				working_dir,
				background.signal,
			);
			const directory = target.directory;
			if (directory && (write_action || action === "unlock")) {
				const until = performance.now() + LOCK_WAIT_MS;
				let previous: HolderObservation | undefined;
				while (!background.signal.aborted) {
					const holder = await read_holder(directory);
					if (!holder) break;
					if (
						previous?.holder.pid !== holder.pid ||
						previous.holder.since !== holder.since
					) {
						previous = observe_holder(holder);
						void resolve_holder_command(previous);
					}
					if (previous.unrelated) break;
					if (performance.now() >= until) {
						finish(failed(busy_message(holder, previous.action)));
						return;
					}
					await wait(POLL_MS, undefined, { signal: background.signal });
				}
			}
			if (background.signal.aborted) return;
			const temp_file_path = join(
				tmpdir(),
				`codegraph-${action}-${Date.now()}-${randomBytes(RANDOM_BYTES_LENGTH).toString("hex")}.txt`,
			);
			const output = createWriteStream(temp_file_path, { flags: "w" });
			file_stream = output;
			output.on("error", () => {
				output.destroy();
			});
			const running = spawn("codegraph", target.args, {
				cwd: working_dir,
				env: target.env,
				stdio: ["ignore", "pipe", "pipe"],
			}) as unknown as ChildProcessHandle;
			child = running;
			running.stdout?.on("data", (chunk: Buffer) => {
				activity++;
				stdout_head = append_bounded(
					stdout_head,
					chunk.toString("utf-8"),
					MAX_HEAD_BYTES,
				);
				output.write(chunk);
			});
			running.stderr?.on("data", (chunk: Buffer) => {
				activity++;
				stderr += chunk.toString("utf-8");
				output.write(chunk);
			});
			running.on("error", (err: NodeJS.ErrnoException) => {
				if (!stop_message)
					close(failed(`CodeGraph CLI is unavailable on PATH: ${err.message}`));
			});
			running.on("close", (code: number | null) => {
				background.abort();
				if (flush_target !== undefined) {
					void start_wal_flush(flush_target);
					flush_target = undefined;
				}
				if (stop_message) {
					close({ ...failed(stop_message), temp_file_path });
				} else if (
					code !== 0 &&
					NATIVE_LOCK_REFUSAL.test(`${stderr}\n${stdout_head}`)
				) {
					const pid = /\bPID (\d+)\b/i.exec(`${stderr}\n${stdout_head}`)?.[1];
					const describe_holder = async () => {
						const holder = directory
							? await read_holder(directory, true)
							: undefined;
						if (!holder) return busy_message(undefined, undefined, pid);
						const observation = observe_holder(holder);
						await resolve_holder_command(observation);
						return busy_message(holder, observation.action);
					};
					void Promise.race([
						describe_holder(),
						wait(POLL_MS, busy_message(undefined, undefined, pid)),
					]).then((message) => close({ ...failed(message), temp_file_path }));
				} else {
					close({ stdout_head, stderr, exit_code: code ?? -1, temp_file_path });
				}
			});

			if (!directory || write_action || action === "unlock") return;
			let previous: HolderObservation | undefined;
			let last_progress: string | undefined;
			let idle_since = performance.now();
			while (!background.signal.aborted) {
				const holder = await read_holder(directory);
				if (!holder) {
					previous = undefined;
					last_progress = undefined;
				} else {
					if (
						previous?.holder.pid !== holder.pid ||
						previous.holder.since !== holder.since
					) {
						previous = observe_holder(holder);
						void resolve_holder_command(previous);
						last_progress = undefined;
					}
					const sample = previous.unrelated
						? undefined
						: await reader_progress(running.pid);
					if (background.signal.aborted) return;
					const now = performance.now();
					const progress =
						sample === undefined ? undefined : `${sample}:${activity}`;
					if (progress === undefined || progress !== last_progress)
						idle_since = now;
					else if (now - idle_since >= LOCK_WAIT_MS) {
						detach();
						finish(failed(busy_message(holder, previous.action)));
						return;
					}
					last_progress = progress;
				}
				await wait(POLL_MS, undefined, { signal: background.signal });
			}
		};
		void run().catch((error: unknown) => {
			if (!background.signal.aborted) finish(failed(String(error)));
		});
	});

/**
 * Appends `chunk` to `accum` without exceeding `max_bytes`.
 */
const append_bounded = (
	accum: string,
	chunk: string,
	max_bytes: number,
): string => {
	const combined = accum + chunk;
	if (combined.length <= max_bytes) {
		return combined;
	}
	return combined.slice(0, max_bytes);
};
