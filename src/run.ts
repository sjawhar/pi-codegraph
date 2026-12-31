/** Streams CodeGraph output to a temp file and keeps a bounded head in memory. */

import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { type BuildGate, enter_build_gate } from "./build_gate";
import { type CallContext, call_context, shared_call } from "./call_context";
import { context_changed } from "./call_identity";
import {
	busy_message,
	type HolderObservation,
	LOCK_WAIT_MS,
	NATIVE_LOCK_REFUSAL,
	observe_holder,
	POLL_MS,
	read_holder,
} from "./index_lock";
import {
	type IndexAlias,
	index_initialized,
	prepare_index_target,
	refuse_ancestor_index,
	remove_index_alias,
} from "./index_target";
import {
	descendants,
	descendants_exited,
	type ProcessIdentity,
	reader_progress,
	signal_descendants,
} from "./process_tree";
import { project_dir, project_dir_changed } from "./project_dir";
import { index_lock_answer, native_lock_message } from "./run_index_lock";
import {
	append_bounded,
	MAX_HEAD_BYTES,
	output_text,
	temp_output_path,
} from "./run_output";
import { run_with_shared_index } from "./shared_index";
import {
	type FlushTarget,
	find_flush_target,
	skip_wal_flush,
	start_wal_flush,
} from "./wal_flush";

/** Shape returned by the streaming runner. */
export type RunnerResult = {
	stdout_head: string;
	stderr: string;
	exit_code: number;
	temp_file_path: string;
};

/** Receives a line the tool shows while the action waits or works. */
export type ProgressReport = (text: string) => void;

export type RunOptions = {
	readonly checkout_root?: string;
	readonly prepare?: boolean;
	readonly report?: ProgressReport;
};

export type RunCli = (
	args: readonly string[],
	cwd: string,
	signal?: AbortSignal,
	options?: RunOptions,
) => Promise<RunnerResult>;

type CliOptions = RunOptions & { readonly context: CallContext };

const READ_DEADLINE_MS = 10 * 60_000;
const INDEX_DEADLINE_MS = 30 * 60_000;
const STOP_GRACE_MS = 15_000;

/**
 * Runs one tool action, including shared base preparation when needed.
 * A failed CLI launch returns a result carrying its diagnostic.
 *
 * A full build (`index`, or `init` of an uninitialized index) first passes the
 * pod's build gate: one full build per pod, and only with memory for it. A
 * shared checkout's `init --base`, which builds only its overlay, does not.
 *
 * @param args - CLI arguments (first element is the codegraph subcommand).
 * @param cwd - Working directory. Defaults to `process.cwd()`.
 * @param signal - Abort signal used to stop an in-flight CodeGraph process.
 * @param report - Receives the lines a waiting full build shows.
 */
export const run_codegraph = async (
	args: readonly string[],
	cwd = process.cwd(),
	signal?: AbortSignal,
	report?: ProgressReport,
): Promise<RunnerResult> => {
	const refused = (stdout_head: string): RunnerResult => ({
		stdout_head,
		stderr: "",
		exit_code: -1,
		temp_file_path: "",
	});
	// As run_cli would refuse it, before any subprocess runs for it.
	const project = project_dir(args, cwd);
	if (project && "refused" in project) return refused(project.refused);
	let context: CallContext;
	try {
		context = await call_context(
			args,
			cwd,
			process.env,
			signal ?? new AbortController().signal,
		);
	} catch (error) {
		return refused(
			signal?.aborted
				? "CodeGraph execution was cancelled."
				: error instanceof Error
					? error.message
					: String(error),
		);
	}
	// Each command of a shared call reports through the same tool update.
	const run: RunCli = (cli_args, cli_cwd, cli_signal, options = {}) =>
		run_cli(cli_args, cli_cwd, cli_signal, { ...options, context, report });
	if (shared_call(context, args) && !signal?.aborted)
		return run_with_shared_index(run, args, context, signal);
	return run(args, cwd, signal);
};

/** Runs one command with bounded output capture and process-tree cancellation. */
const run_cli = (
	args: readonly string[],
	working_dir: string,
	signal: AbortSignal | undefined,
	options: CliOptions,
) =>
	new Promise<RunnerResult>((resolve) => {
		const { context } = options;
		const action = args[0] ?? "unknown";
		const write_action =
			action === "init" || action === "index" || action === "sync";
		const program_name = options.prepare ? "codegraph-bases" : "CodeGraph CLI";
		const background = new AbortController();
		let child: ChildProcess | undefined;
		let file_stream: WriteStream | undefined;
		let alias: IndexAlias | undefined;
		let gate: BuildGate | undefined;
		let stdout_head = "";
		let stderr = "";
		let activity = 0;
		let stop_message: string | undefined;
		let force_stop: NodeJS.Timeout | undefined;
		let flush_target: FlushTarget | undefined;
		let known_children: ProcessIdentity[] = [];
		let settled = false;
		let run_done: Promise<void> | undefined;

		const finish = (result: RunnerResult): void => {
			if (settled) return;
			settled = true;
			background.abort();
			clearTimeout(deadline);
			clearTimeout(force_stop);
			signal?.removeEventListener("abort", on_abort);
			if (alias) {
				if (!child?.pid) {
					void remove_index_alias(alias).catch(() => undefined);
					alias = undefined;
				} else {
					result.stdout_head += `\nCodeGraph may still use its temporary worktree path: ${alias.temporary}`;
				}
			}
			gate?.release();
			const notes = [...(gate?.notes ?? [])];
			const replaced = gate?.replaced();
			if (replaced) notes.unshift(replaced);
			if (notes.length)
				result.stdout_head = `${notes.join("\n")}\n${result.stdout_head}`;
			resolve(result);
		};
		const failed = (message: string): RunnerResult => ({
			stdout_head: message,
			stderr,
			exit_code: -1,
			temp_file_path: "",
		});
		const close = async (result: RunnerResult) => {
			background.abort();
			if (alias && (await descendants_exited(known_children))) {
				try {
					await remove_index_alias(alias);
					alias = undefined;
				} catch {
					// finish reports the retained path.
				}
			}
			if (!file_stream || file_stream.destroyed) {
				finish({ ...result, temp_file_path: "" });
			} else {
				file_stream.end((error?: Error | null) =>
					finish(error ? { ...result, temp_file_path: "" } : result),
				);
			}
		};
		const detach = (children?: readonly ProcessIdentity[]): void => {
			const stopped = child;
			if (children) known_children = [...children];
			if (stopped?.exitCode === null && stopped.signalCode === null)
				stopped.kill("SIGKILL");
			void signal_descendants(known_children, "SIGKILL");
			stopped?.stdout?.destroy();
			stopped?.stderr?.destroy();
			stopped?.unref();
			file_stream?.destroy();
		};
		const stop = (message: string): void => {
			if (settled || stop_message !== undefined) return;
			stop_message = message;
			background.abort();
			if (!child) {
				if (!run_done) {
					finish(failed(message));
					return;
				}
				// Before the CLI starts, the build gate may hold the lock: once
				// cancelled, it kills and reaps its flock(1) and closes its
				// descriptor. The answer waits for that, up to STOP_GRACE_MS.
				force_stop = setTimeout(() => finish(failed(message)), STOP_GRACE_MS);
				void run_done.then(() => finish(failed(message)));
				return;
			}
			force_stop = setTimeout(() => {
				detach();
				finish(failed(message));
			}, STOP_GRACE_MS);
			const stopping = child;
			if (
				stopping.exitCode === null &&
				stopping.signalCode === null &&
				stopping.pid !== undefined
			) {
				const pid = stopping.pid;
				void (async () => {
					known_children = await descendants(pid);
					if (settled) {
						await signal_descendants(known_children, "SIGKILL");
						return;
					}
					if (write_action) flush_target = await find_flush_target(pid);
					if (settled) return;
					await signal_descendants(known_children, "SIGTERM");
					if (stopping.exitCode === null && stopping.signalCode === null)
						stopping.kill("SIGTERM");
				})();
			}
		};
		const deadline_ms =
			write_action || options.prepare ? INDEX_DEADLINE_MS : READ_DEADLINE_MS;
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
			const project = project_dir(args, working_dir);
			if (project && "refused" in project)
				return finish(failed(project.refused));
			const target = await prepare_index_target(
				args,
				context,
				background.signal,
				options.checkout_root,
			);
			alias = target.alias;
			if (background.signal.aborted) {
				if (alias) void remove_index_alias(alias).catch(() => undefined);
				return;
			}
			// A linked worktree's CLI path: its physical root or an alias of it.
			const cli_dir = project_dir(target.args, working_dir);
			if (cli_dir && "refused" in cli_dir)
				return finish(failed(cli_dir.refused));
			const directory = target.directory;
			if (action === "unlock" && !directory && !target.delegate_unlock) {
				finish(failed("CodeGraph index is not initialized in this project."));
				return;
			}
			if (directory && (write_action || action === "unlock")) {
				const answer = await index_lock_answer(
					action,
					directory,
					background.signal,
				);
				if (answer) return finish(answer);
			}
			if (background.signal.aborted) return;
			// Every init queues for the lock, an init of a project that has an
			// index too: another session's uninit or index can remove that index
			// before this CLI looks, and the CLI then builds it in full. A shared
			// checkout's `init --base` builds only its overlay on the base: fork
			// 20b92f5a runInit (src/bin/codegraph.ts 1095-1105) gives a listed
			// checkout to initShared, and refuses `--base` for any other checkout
			// before it builds. So that init does not pass the gate.
			const overlay_init =
				action === "init" &&
				options.checkout_root !== undefined &&
				args.includes("--base");
			if (
				directory &&
				(action === "index" || action === "init") &&
				!overlay_init
			) {
				const entered = await enter_build_gate(
					{
						action,
						root: dirname(directory),
						needs_memory: async () =>
							action === "index" ||
							!(await index_initialized(directory, context, background.signal)),
					},
					background.signal,
					(text) => options.report?.(text),
				);
				if ("refused" in entered) {
					finish(failed(entered.refused));
					return;
				}
				gate = entered;
				if (background.signal.aborted) {
					entered.release();
					return;
				}
			}
			const quiet_write =
				write_action &&
				(target.args.includes("-q") || target.args.includes("--quiet"));
			const cli_args = quiet_write
				? target.args.filter((arg) => arg !== "-q" && arg !== "--quiet")
				: target.args;
			const program = options.prepare ? context.bases : context.cli;
			if (!program)
				return finish(failed(`${program_name} is unavailable on PATH.`));
			if (alias)
				await refuse_ancestor_index(
					alias.temporary,
					alias.name,
					background.signal,
				);
			if (background.signal.aborted) return;
			// Nothing to await from these checks to the spawn.
			const changed =
				project_dir_changed(action, project, cli_dir) ??
				context_changed(context, action, program);
			if (changed) return finish(failed(changed));
			const temp_file_path = temp_output_path(action);
			const output = createWriteStream(temp_file_path, { flags: "w" });
			file_stream = output;
			output.on("error", () => {
				output.destroy();
			});
			const running = spawn(
				program.executable,
				[...program.args, ...cli_args],
				{
					argv0: program.argv0,
					cwd: working_dir,
					env: { ...(target.env ?? context.env) },
					// The CLI inherits the build lock, so it outlives a session that dies.
					stdio:
						gate?.fd === undefined
							? ["ignore", "pipe", "pipe"]
							: ["ignore", "pipe", "pipe", gate.fd],
				},
			);
			gate?.hand_over(running.pid);
			child = running;
			const stdout_text = output_text(alias);
			const stderr_text = output_text(alias);
			let launch_error: string | undefined;
			const capture = (stream: "stdout" | "stderr", chunk?: Buffer) => {
				if (chunk) activity++;
				const text =
					stream === "stdout" ? stdout_text(chunk) : stderr_text(chunk);
				if (!text && !chunk) return;
				if (stream === "stdout")
					stdout_head = append_bounded(stdout_head, text, MAX_HEAD_BYTES);
				else stderr += text;
				if (!output.destroyed) output.write(alias || !chunk ? text : chunk);
			};
			running.stdout?.on("data", (chunk: Buffer) => capture("stdout", chunk));
			running.stderr?.on("data", (chunk: Buffer) => capture("stderr", chunk));
			running.on("error", (err: NodeJS.ErrnoException) => {
				launch_error = `${program_name} could not start: ${err.message}`;
			});
			running.on("close", (code: number | null) => {
				capture("stdout");
				capture("stderr");
				background.abort();
				if (flush_target !== undefined) {
					// The flush runs on the checkout this call began with, or not at all.
					const changed = context_changed(context, "the write-ahead-log flush");
					void (changed
						? skip_wal_flush(flush_target, changed)
						: start_wal_flush(flush_target, context.env));
					flush_target = undefined;
				}
				if (stop_message) {
					const message = stop_message;
					void descendants_exited(known_children).then((exited) => {
						// A silent worker can outlive the launcher and its pipes.
						// Keep hard escalation armed until that worker has gone.
						if (exited) void close({ ...failed(message), temp_file_path });
					});
				} else if (launch_error) {
					void close(failed(launch_error));
				} else if (
					write_action &&
					NATIVE_LOCK_REFUSAL.test(`${stderr}\n${stdout_head}`)
				) {
					void native_lock_message(directory, `${stderr}\n${stdout_head}`).then(
						(message) => close({ ...failed(message), temp_file_path }),
					);
				} else if (quiet_write && code === 0) {
					void close({
						stdout_head: "",
						stderr: "",
						exit_code: 0,
						temp_file_path: "",
					});
				} else {
					void close({
						stdout_head,
						stderr,
						exit_code: code ?? -1,
						temp_file_path,
					});
				}
			});

			if (!directory || write_action || action === "unlock") return;
			let previous: HolderObservation | undefined;
			let last_progress: string | undefined;
			let idle_since = performance.now();
			while (!background.signal.aborted) {
				const holder = await read_holder(directory);
				if (holder?.pid === undefined) {
					previous = undefined;
					last_progress = undefined;
				} else {
					if (
						!previous ||
						previous.holder.pid !== holder.pid ||
						previous.holder.since !== holder.since
					) {
						previous = observe_holder(holder);
						last_progress = undefined;
					}
					const sample = await reader_progress(running.pid);
					if (sample) known_children = sample.children;
					if (background.signal.aborted) return;
					const now = performance.now();
					const progress =
						sample === undefined ? undefined : `${sample.counters}:${activity}`;
					if (progress === undefined || progress !== last_progress)
						idle_since = now;
					else if (sample && now - idle_since >= LOCK_WAIT_MS) {
						stop_message = busy_message(holder, previous.action);
						const message = stop_message;
						detach(sample.children);
						force_stop = setTimeout(() => finish(failed(message)), POLL_MS);
						return;
					}
					last_progress = progress;
				}
				await wait(POLL_MS, undefined, { signal: background.signal });
			}
		};
		run_done = run().then(
			() => undefined,
			(error: unknown) => {
				if (!background.signal.aborted) finish(failed(String(error)));
			},
		);
	});
