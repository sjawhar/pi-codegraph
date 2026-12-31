import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { cli_command } from "./cli_command";
import { checkout_overlay_directory, index_request } from "./index_target";
import { strip_ansi } from "./output";
import type { RunCli, RunnerResult } from "./run";

const exec_file = promisify(execFile);
const STATUS_TTL_MS = 60_000;
const GENERATION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PREPARE_STATES = [
	"not-initialized",
	"base-missing",
	"disk-low",
	"base-withdrawn",
];
const WRITE_ACTIONS = ["init", "index", "sync"];
// init has no quiet option. run_cli removes -q and --quiet before it starts the
// CLI, and returns no output when the quiet write succeeds.
const INIT_FLAGS = ["-f", "--force", "-v", "--verbose", "-q", "--quiet"];

// A stock status shows no shared support. A local status is an unlisted
// checkout whose legacy index state only the CLI can decide.
type Status =
	| { mode: "stock" }
	| { mode: "local" }
	| { mode: "shared"; state: string };
type CachedStatus = { key: string; expires: number; status?: Status };
type Refusal = "base-missing" | "disk-low" | "base-withdrawn";

const readiness = new Map<string, CachedStatus>();

function read_json(text: string) {
	try {
		const value: unknown = JSON.parse(text);
		if (value && typeof value === "object") return value;
	} catch {
		// The caller reports which command broke the wire contract.
	}
	return undefined;
}

function response(text: string, exit_code: number, stderr = ""): RunnerResult {
	return { stdout_head: text, stderr, exit_code, temp_file_path: "" };
}

function invalid_status(result: RunnerResult): RunnerResult {
	return response(
		"CodeGraph status --json did not report index readiness.",
		-1,
		result.stderr,
	);
}

// A shared read that failed: status --json prints one JSON object with the
// fault's state label, or "unknown", and exits nonzero. It is an error whatever
// state it names. A failure without that object says nothing about the mode.
function shared_fault(
	result: RunnerResult,
	root: string,
): RunnerResult | undefined {
	const data = read_json(result.stdout_head);
	if (!data || !("mode" in data) || data.mode !== "shared") return undefined;
	const state =
		"state" in data && typeof data.state === "string" ? data.state : "unknown";
	return response(
		`CodeGraph could not read the shared index for ${root} (status state ${state}).`,
		result.exit_code,
		result.stderr,
	);
}

function read_status(
	result: RunnerResult,
	root: string,
	physical_root: string,
): Status | RunnerResult | undefined {
	if (result.exit_code !== 0) return shared_fault(result, root);
	const data = read_json(result.stdout_head);
	if (!data) return undefined;
	const initialized =
		"initialized" in data && typeof data.initialized === "boolean";
	if (!("mode" in data)) return initialized ? { mode: "stock" } : undefined;
	// The CLI reports an unlisted checkout with unknown legacy state as local.
	if (data.mode === "local") return initialized ? { mode: "local" } : undefined;
	if (
		!initialized ||
		data.mode !== "shared" ||
		!("state" in data) ||
		typeof data.state !== "string" ||
		!("projectPath" in data) ||
		typeof data.projectPath !== "string"
	)
		return invalid_status(result);
	if (resolve(data.projectPath) !== physical_root) {
		return response(
			`CodeGraph resolved ${root} to ${data.projectPath}. Retry with the exact checkout root in project_path.`,
			-1,
		);
	}
	return { mode: "shared", state: data.state };
}

function refusal_from(result: RunnerResult): Refusal | undefined {
	const output = strip_ansi(
		result.exit_code === 0
			? result.stdout_head
			: `${result.stderr}\n${result.stdout_head}`,
	);
	const match = /\b(base-missing|disk-low|base-withdrawn):/.exec(output);
	if (!match) return undefined;
	// A shared status refusal is a standalone warning.
	if (
		result.exit_code === 0 &&
		!/^(?:⚠|\[!\])?$/.test(output.slice(0, match.index).trim())
	)
		return undefined;
	const state = match[1];
	if (
		state === "base-missing" ||
		state === "disk-low" ||
		state === "base-withdrawn"
	) {
		return state;
	}
	return undefined;
}

function guidance(state: Refusal, withdrawn = false): RunnerResult {
	if (state === "disk-low") {
		return response(
			"disk-low: CodeGraph needs more free space on the disk that holds its shared bases. Clear only your own scratch files on that disk or retry when space is available.",
			0,
		);
	}
	if (state === "base-withdrawn" || withdrawn) {
		return response(
			"base-withdrawn: CodeGraph could not use a replacement shared base. Retry when another base is available.",
			0,
		);
	}
	return response(
		"base-missing: no usable shared base is available for this checkout and CodeGraph engine. Retry when a base is published.",
		0,
	);
}

export async function run_with_shared_index(
	run: RunCli,
	args: readonly string[],
	cwd: string,
	config: string,
	signal?: AbortSignal,
): Promise<RunnerResult> {
	const request = index_request(args, cwd);
	if (!request) return run(args, cwd, signal);
	let root = request.root;
	const action = args[0] ?? "";
	try {
		if (!request.explicit) {
			// Stock calls keep their original arguments. Only the shared probe
			// and shared commands need the current Git checkout rather than cwd.
			try {
				const { stdout } = await exec_file(
					"git",
					["rev-parse", "--show-toplevel"],
					{ cwd, signal, timeout: 1000 },
				);
				const checkout = stdout.trimEnd();
				if (isAbsolute(checkout)) root = checkout;
			} catch {
				signal?.throwIfAborted();
			}
		}
		const physical_root = await realpath(root).catch(() => root);
		const probe_signal = signal ?? new AbortController().signal;
		const command = await cli_command([], cwd, process.env, probe_signal);
		const key = JSON.stringify([
			command.resolved_path,
			command.executable,
			config,
			command.env.CODEGRAPH_DIR,
		]);
		const exact = { command, checkout_root: root };

		async function probe(
			allow_stock_fallback: boolean,
		): Promise<Status | RunnerResult> {
			const cached = readiness.get(physical_root);
			if (
				cached?.key === key &&
				cached.status &&
				performance.now() < cached.expires
			) {
				return cached.status;
			}
			const current: CachedStatus = { key, expires: 0 };
			readiness.set(physical_root, current);
			const result = await run(["status", root, "--json"], cwd, signal, exact);
			const status = read_status(result, root, physical_root);
			if (!status || "exit_code" in status) {
				if (readiness.get(physical_root) === current)
					readiness.delete(physical_root);
				if (status) return status;
				if (
					allow_stock_fallback &&
					!signal?.aborted &&
					!(await checkout_overlay_directory(physical_root, probe_signal))
				) {
					// The CLI still checks the source list before a write.
					return { mode: "stock" };
				}
				return result.exit_code === 0 ? invalid_status(result) : result;
			}
			// Invalidated entries stay detached even if this probe finishes later.
			current.status = status;
			current.expires = performance.now() + STATUS_TTL_MS;
			return status;
		}

		// A shared refusal, including one from a checkout listed after its status
		// was cached. The CLI checks the source list before each command.
		function refusal_in(result: RunnerResult) {
			if (result.exit_code === 0 && action !== "status") return undefined;
			const state = refusal_from(result);
			const overlay_lost =
				result.exit_code !== 0 && /\bnot-initialized:/.test(result.stderr);
			return state || overlay_lost ? { state } : undefined;
		}

		async function recheck() {
			readiness.delete(physical_root);
			const refreshed = await probe(false);
			signal?.throwIfAborted();
			return "mode" in refreshed && refreshed.mode === "shared"
				? refreshed
				: undefined;
		}

		async function execute(
			status: Status | RunnerResult,
			retried = false,
		): Promise<RunnerResult> {
			if ("exit_code" in status) return status;
			if (status.mode !== "shared") {
				const result = await run(args, cwd, signal, { command });
				const refusal = refusal_in(result);
				if (!refusal) return result;
				const refreshed = await recheck();
				if (refreshed) return execute(refreshed, true);
				// The CLI refused a checkout that status still reports unlisted, as
				// it does for a source list without bucket provenance.
				return refusal.state ? guidance(refusal.state) : result;
			}
			const write_action = WRITE_ACTIONS.includes(action);
			const needs_base = PREPARE_STATES.includes(status.state);
			if (needs_base) {
				readiness.delete(physical_root);
				const prepared = await run(
					[
						"prepare",
						"--checkout",
						root,
						"--store",
						dirname(resolve(cwd, config)),
					],
					cwd,
					signal,
					{ prepare: true },
				);
				if (prepared.exit_code === 3)
					return guidance("base-missing", status.state === "base-withdrawn");
				if (prepared.exit_code === 4) return guidance("disk-low");
				if (prepared.exit_code !== 0) {
					return response(
						`codegraph-bases prepare failed for ${root}.\n${prepared.stdout_head}`,
						prepared.exit_code,
						prepared.stderr,
					);
				}
				const data = read_json(prepared.stdout_head);
				if (
					!data ||
					!("generation" in data) ||
					typeof data.generation !== "string" ||
					!GENERATION.test(data.generation)
				) {
					return response(
						"codegraph-bases prepare did not return a valid generation in its JSON output.",
						-1,
						prepared.stderr,
					);
				}
				const flags = write_action
					? args.slice(1).filter((arg) => INIT_FLAGS.includes(arg))
					: [];
				const initialized = await run(
					["init", root, "--base", data.generation, ...flags],
					cwd,
					signal,
					exact,
				);
				readiness.delete(physical_root);
				if (initialized.exit_code !== 0) {
					const state = refusal_from(initialized);
					return state ? guidance(state) : initialized;
				}
				// Init reconciled the checkout, including a requested index or sync.
				if (write_action) return initialized;
			}

			const result = await run(args, cwd, signal, exact);
			const refusal = refusal_in(result);
			if (!refusal) return result;
			readiness.delete(physical_root);
			if (!retried && !needs_base) {
				const refreshed = await recheck();
				if (refreshed) return execute(refreshed, true);
			}
			return refusal.state ? guidance(refusal.state) : result;
		}

		const status = await probe(true);
		signal?.throwIfAborted();
		return await execute(status);
	} catch (error) {
		return response(
			signal?.aborted ? "CodeGraph execution was cancelled." : String(error),
			-1,
		);
	}
}
