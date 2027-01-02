/**
 * Hosted route: answers the read actions about pushed code of a GitHub
 * repository (a branch, a pull request head or a commit) from the hosted
 * CodeGraph query service, so the agent needs no clone.
 *
 * Contract (INFRA-6812 hs design, "Protocol"): `POST <CODEGRAPH_QUERY_URL>/v1/query`
 * with JSON `{repo, ref, argv}` and the caller's own GitHub token from
 * `git credential fill` as the bearer token. `argv` is what `build_args` gives
 * the local run, without `--path`. The token goes only into that header: never
 * into a result, a log or a file; a reply that echoes it has it replaced.
 */

import { createHash, randomBytes } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { type ActionDescriptor, DESCRIPTORS } from "./descriptors";
import {
	git_credential_token,
	parse_github_repo,
	read_origin_repo,
} from "./hosted_git";
import { format_output, type RunnerResult } from "./output";

/** The query service inside cluster theorem-us-central1. */
const DEFAULT_QUERY_URL =
	"http://codegraph-query.engineering.svc.cluster.local:8080";

/** Deadline for `git credential fill`. */
const CREDENTIAL_TIMEOUT_MS = 10_000;

/** Longest service reason shown to the agent. */
const MAX_REASON_LENGTH = 300;

/** Length of a commit as the result names it. */
const SHORT_COMMIT = 12;

/** A full commit ID: SHA-1 or SHA-256, in hex. */
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** What replaces the caller's token wherever a reply echoes it. */
const REDACTED = "[redacted]";

const CANCELLED = "The hosted CodeGraph call was cancelled.";

/** Seams a test replaces: the credential reader, the deadline, the reply cap. */
export const HOSTED = {
	/** Runs `git credential fill` in `dir`, so the checkout's own config counts. */
	read_token: (repo: string, dir: string, signal?: AbortSignal) =>
		git_credential_token(repo, {
			timeout_ms: CREDENTIAL_TIMEOUT_MS,
			cwd: dir,
			signal,
		}),
	timeout_ms: 90_000,
	/** The service caps stdout at 8 MiB; JSON escapes can grow it. */
	max_reply_bytes: 64 * 1024 * 1024,
};

/** The service base URL: `CODEGRAPH_QUERY_URL`, else the in-cluster address. */
export const query_url = (): string =>
	process.env.CODEGRAPH_QUERY_URL || DEFAULT_QUERY_URL;

/** What the service said, or the sentence the tool gives instead. */
export type HostedReply =
	| { ok: true; http_status: number; body: Record<string, unknown> }
	| { ok: false; text: string };

/** What a hosted call asks, and the checkout directory it runs git in. */
type Target = {
	repo: string;
	ref: string;
	argv: readonly string[];
	dir: string;
};

const text_of = (value: unknown): string =>
	typeof value === "string" ? value : "";

/** Whether a call asks for the hosted route: a `repo` or a `ref`. */
export const wants_hosted = (params: Record<string, unknown>): boolean =>
	text_of(params.repo).length > 0 || text_of(params.ref).length > 0;

/** Resolves the repository, ref and argv of a hosted call, or a refusal. */
const resolve_target = async (
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Target | string> => {
	const action = text_of(params.action);
	const descriptor: ActionDescriptor | undefined = DESCRIPTORS[action];
	if (!descriptor?.build_args || !descriptor.optional.includes("repo")) {
		const actions = Object.values(DESCRIPTORS)
			.filter((entry) => entry.optional.includes("repo"))
			.map((entry) => entry.action);
		return `CodeGraph action "${action}" runs on the local checkout only; repo and ref work with ${actions.slice(0, -1).join(", ")} and ${actions.at(-1)}.`;
	}
	const ref = text_of(params.ref);
	const asked = text_of(params.repo);
	const project_path = text_of(params.project_path);
	const dir = project_path ? resolve(project_path) : process.cwd();
	let repo: string | undefined;
	if (asked.length > 0) {
		repo = parse_github_repo(asked);
		if (!repo) {
			return `CodeGraph did not run ${action}: repo "${asked}" is not a GitHub repository; pass owner/name, such as cybermonklabs/legion.`;
		}
	} else {
		repo = await read_origin_repo(dir, signal);
		if (signal?.aborted) return CANCELLED;
		if (!repo) {
			return `CodeGraph did not run ${action} at ref "${ref}": ${dir} has no GitHub origin remote, so pass repo: "owner/name" too.`;
		}
	}
	const argv = descriptor.build_args({ ...params, project_path: undefined });
	return { repo, ref, argv, dir };
};

/** Reads an error's most specific cause: a system code, else a message. */
const cause_of = (error: unknown): string => {
	const cause = error instanceof Error ? error.cause : undefined;
	if (cause && typeof cause === "object") {
		if ("code" in cause && typeof cause.code === "string") return cause.code;
		if ("message" in cause && typeof cause.message === "string") {
			return cause.message;
		}
	}
	return error instanceof Error ? error.message : String(error);
};

/** The query endpoint, or a refusal for a base URL the tool cannot use. */
const query_endpoint = (): URL | string => {
	let base: URL;
	try {
		base = new URL(`${query_url().replace(/\/+$/, "")}/`);
	} catch {
		return "CODEGRAPH_QUERY_URL is not a URL.";
	}
	if (base.protocol !== "http:" && base.protocol !== "https:") {
		return "CODEGRAPH_QUERY_URL is not an http or https URL.";
	}
	if (base.username || base.password) {
		return "CODEGRAPH_QUERY_URL must not hold a user name or password.";
	}
	return new URL("v1/query", base);
};

/** Reads a reply body as UTF-8, or undefined once it passes `limit` bytes. */
const read_capped = async (
	response: Response,
	limit: number,
): Promise<string | undefined> => {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			return undefined;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
};

/**
 * Parses a reply with the token replaced in every decoded string and key, and
 * in every number whose JSON text holds it, so a token the reply wrote with
 * JSON escapes (`\u0067hs_…`) or as a number goes too. The JSON text of a
 * number (the reviver's `context.source`) is read because a long run of
 * digits loses precision when decoded.
 */
const parse_redacted = (raw: string, token: string): unknown =>
	JSON.parse(raw, (_key, value: unknown, context?: { source?: string }) => {
		if (typeof value === "string") return value.replaceAll(token, REDACTED);
		if (typeof value === "number") {
			return (context?.source ?? String(value)).includes(token)
				? REDACTED
				: value;
		}
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [
					key.replaceAll(token, REDACTED),
					item,
				]),
			);
		}
		return value;
	});

/**
 * Posts one query to the service and reads its JSON reply. With no token the
 * request has no `Authorization` header, and the service, the one authority on
 * who may read a repository, gives its own refusal.
 */
const post_query = async (
	target: Target,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<HostedReply> => {
	const endpoint = query_endpoint();
	if (typeof endpoint === "string") return { ok: false, text: endpoint };
	const deadline = AbortSignal.timeout(HOSTED.timeout_ms);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const body: Record<string, unknown> = { repo: target.repo };
	if (target.ref) body.ref = target.ref;
	body.argv = target.argv;
	let response: Response;
	let raw: string | undefined;
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (token) headers.authorization = `Bearer ${token}`;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			// A redirect could carry the token to another host.
			redirect: "manual",
			signal: stop,
		});
		raw = await read_capped(response, HOSTED.max_reply_bytes);
	} catch (error) {
		if (signal?.aborted) return { ok: false, text: CANCELLED };
		if (deadline.aborted) {
			return {
				ok: false,
				text: `The hosted CodeGraph service did not answer within ${HOSTED.timeout_ms / 1000} seconds.`,
			};
		}
		const cause = cause_of(error);
		return {
			ok: false,
			text: `Could not reach the hosted CodeGraph service at ${endpoint.origin}: ${token ? cause.replaceAll(token, REDACTED) : cause}.`,
		};
	}
	if (raw === undefined) {
		return {
			ok: false,
			text: `The hosted CodeGraph service gave a reply over ${HOSTED.max_reply_bytes} bytes.`,
		};
	}
	try {
		const parsed = token ? parse_redacted(raw, token) : JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return {
				ok: true,
				http_status: response.status,
				body: parsed as Record<string, unknown>,
			};
		}
	} catch {
		// Falls through to the sentence below.
	}
	return {
		ok: false,
		text: `The hosted CodeGraph service gave HTTP ${response.status} with a body that is not a JSON object.`,
	};
};

/** Gets the caller's token for the repository, if any, and posts the query. */
const send = async (
	target: Target,
	signal?: AbortSignal,
): Promise<HostedReply> => {
	const token = await HOSTED.read_token(target.repo, target.dir, signal);
	if (signal?.aborted) return { ok: false, text: CANCELLED };
	return post_query(target, token, signal);
};

/**
 * Sends a read action to the hosted service and returns its HTTP status and
 * JSON body unchanged (except the caller's token, if echoed), or the sentence
 * the tool gives when it sends nothing or gets no JSON object. The acceptance
 * test compares `body.stdout` byte for byte.
 */
export const request_hosted = async (
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<HostedReply> => {
	const target = await resolve_target(params, signal);
	return typeof target === "string"
		? { ok: false, text: target }
		: send(target, signal);
};

/** A service reason as one clause: one line, capped, with no final period. */
const with_reason = (body: Record<string, unknown>): string => {
	const reason = (text_of(body.reason) || text_of(body.error))
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\.+$/, "");
	if (!reason) return "";
	return reason.length > MAX_REASON_LENGTH
		? `: ${reason.slice(0, MAX_REASON_LENGTH)}…`
		: `: ${reason}`;
};

const short = (commit: string): string => commit.slice(0, SHORT_COMMIT);

const ref_label = (ref: string): string =>
	ref ? `ref ${ref}` : "default branch";

/** A tool result of one sentence. */
const sentence = (text: string): AgentToolResult<Record<string, unknown>> => ({
	content: [{ type: "text", text }],
	details: {},
});

/**
 * Keeps a truncated answer's whole output, stdout then stderr as a local
 * run's file holds both, in a new private temporary file. Returns its path,
 * or "" when it cannot be written. It removes only a file it created: a file
 * that already has the name stays as it was.
 */
const save_output = async (
	action: string,
	runner: RunnerResult,
): Promise<string> => {
	const path = join(
		tmpdir(),
		`codegraph-hosted-${action}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`,
	);
	const stderr = runner.stderr ? `\n[stderr]\n${runner.stderr}` : "";
	let file: FileHandle;
	try {
		file = await open(path, "wx", 0o600);
	} catch {
		return "";
	}
	try {
		await file.writeFile(`${runner.stdout_head}${stderr}`);
		return path;
	} catch {
		await unlink(path).catch(() => undefined);
		return "";
	} finally {
		await file.close().catch(() => undefined);
	}
};

/** Formats an answered query as a local run of the same action would be. */
const format_answer = async (
	action: string,
	body: Record<string, unknown>,
	{ repo, ref }: Target,
): Promise<AgentToolResult<Record<string, unknown>>> => {
	const commit = text_of(body.commit);
	const requested = COMMIT_RE.test(text_of(body.requestedCommit))
		? text_of(body.requestedCommit)
		: commit;
	const stdout = text_of(body.stdout);
	const runner: RunnerResult = {
		stdout_head: stdout,
		stderr: text_of(body.stderr),
		exit_code: typeof body.exitCode === "number" ? body.exitCode : -1,
		temp_file_path: "",
	};
	let formatted = format_output(runner, { action });
	if (formatted.details.truncated) {
		const temp_file_path = await save_output(action, runner);
		if (temp_file_path) {
			formatted = format_output({ ...runner, temp_file_path }, { action });
		}
	}
	const head = `Hosted CodeGraph answer for ${repo} at ${short(commit)} (${ref_label(ref)})`;
	const header =
		requested === commit
			? `${head}.`
			: `${head}; the head ${short(requested)} is still being indexed, so this answer is from the older commit.`;
	return {
		content: [
			{ type: "text", text: `${header}\n${formatted.content[0]?.text ?? ""}` },
		],
		details: {
			...formatted.details,
			hosted: {
				repo,
				ref,
				commit,
				requestedCommit: requested,
				stdout_sha256: createHash("sha256")
					.update(stdout, "utf8")
					.digest("hex"),
			},
		},
	};
};

/** A ref as a sentence names it. */
const ref_name = (ref: string): string =>
	ref ? `ref ${ref}` : "the default branch";

/**
 * Why an `answered` reply cannot be shown as the answer asked for, if so: it
 * must name the repository and the ref that were sent (the service echoes the
 * ref, "" for the default branch), a full commit, stdout and an exit code.
 */
const answer_problem = (
	body: Record<string, unknown>,
	{ repo, ref }: Target,
): string | undefined => {
	const answered_repo = text_of(body.repo);
	if (!answered_repo) {
		return "The hosted CodeGraph service gave an answer that names no repository.";
	}
	if (answered_repo.toLowerCase() !== repo.toLowerCase()) {
		return `The hosted CodeGraph service answered for ${answered_repo}, not ${repo}.`;
	}
	if (typeof body.ref !== "string") {
		return "The hosted CodeGraph service gave an answer that names no ref.";
	}
	if (body.ref !== ref) {
		return `The hosted CodeGraph service answered for ${ref_name(body.ref)}, not ${ref_name(ref)}.`;
	}
	if (!COMMIT_RE.test(text_of(body.commit))) {
		return "The hosted CodeGraph service gave an answer that names no commit.";
	}
	if (typeof body.stdout !== "string" || !Number.isInteger(body.exitCode)) {
		return "The hosted CodeGraph service gave an answer without stdout or an exit code.";
	}
	return undefined;
};

/** The one sentence for a reply that is not an answer. */
const reply_sentence = (
	http_status: number,
	body: Record<string, unknown>,
	repo: string,
	ref: string,
): string => {
	if (http_status === 202 && body.state === "preparing") {
		const requested = text_of(body.requestedCommit);
		const at = COMMIT_RE.test(requested) ? ` at ${short(requested)}` : "";
		const eta =
			typeof body.etaSeconds === "number"
				? `ask again in about ${body.etaSeconds} seconds`
				: "ask again later";
		return `The hosted CodeGraph service is indexing ${repo}${at} (${ref_label(ref)}); ${eta}.`;
	}
	if (http_status === 401 || http_status === 403) {
		return `The hosted CodeGraph service refused to answer about ${repo}${with_reason(body)}.`;
	}
	if (http_status === 404) {
		return `The hosted CodeGraph service has no answer for ${repo} (${ref_label(ref)})${with_reason(body)}.`;
	}
	if (http_status === 400) {
		return `The hosted CodeGraph service refused these arguments${with_reason(body)}.`;
	}
	if (http_status === 503) {
		const after =
			typeof body.retryAfterSeconds === "number"
				? `ask again in ${body.retryAfterSeconds} seconds`
				: "ask again later";
		return `The hosted CodeGraph service is busy; ${after}.`;
	}
	if (http_status >= 400) {
		return `The hosted CodeGraph service failed with HTTP ${http_status}${with_reason(body)}.`;
	}
	return `The hosted CodeGraph service gave HTTP ${http_status} with an unexpected state.`;
};

/**
 * Runs a read action on the hosted service and formats the reply: an answer
 * as a local run formats its output, below one line naming the repository,
 * commit and ref; anything else as one sentence.
 */
export const run_hosted = async (
	action: string,
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<AgentToolResult<Record<string, unknown>>> => {
	const target = await resolve_target(params, signal);
	if (typeof target === "string") return sentence(target);
	const reply = await send(target, signal);
	if (!reply.ok) return sentence(reply.text);
	if (reply.http_status === 200 && reply.body.state === "answered") {
		const problem = answer_problem(reply.body, target);
		return problem
			? sentence(problem)
			: format_answer(action, reply.body, target);
	}
	return sentence(
		reply_sentence(reply.http_status, reply.body, target.repo, target.ref),
	);
};
