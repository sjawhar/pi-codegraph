/**
 * Hosted route: answers the read actions about pushed code of a GitHub
 * repository (a branch, a pull request head or a commit) from the hosted
 * CodeGraph query service, so the agent needs no clone.
 *
 * Contract (INFRA-6812 hs design, "Protocol"): `POST <CODEGRAPH_QUERY_URL>/v1/query`
 * with JSON `{repo, ref, argv}` and the caller's own GitHub token from
 * `git credential fill` as the bearer token. `argv` is what `build_args` gives
 * the local run, without `--path`. The token goes only into that header: never
 * into a result, a log or a file.
 */

import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { type ActionDescriptor, DESCRIPTORS } from "./descriptors";
import {
	git_credential_token,
	parse_github_repo,
	read_origin_repo,
} from "./hosted_git";
import { format_output } from "./output";

/** The query service inside cluster theorem-us-central1. */
const DEFAULT_QUERY_URL =
	"http://codegraph-query.engineering.svc.cluster.local:8080";

/** Deadline for `git credential fill`. */
const CREDENTIAL_TIMEOUT_MS = 10_000;

/** Longest service reason shown to the agent. */
const MAX_REASON_LENGTH = 300;

/** Length of a commit as the result names it. */
const SHORT_COMMIT = 12;

/** Seams a test replaces: the credential reader and the request deadline. */
export const HOSTED = {
	read_token: (repo: string, signal?: AbortSignal) =>
		git_credential_token(repo, { timeout_ms: CREDENTIAL_TIMEOUT_MS, signal }),
	timeout_ms: 90_000,
};

/** The service base URL: `CODEGRAPH_QUERY_URL`, else the in-cluster address. */
export const query_url = (): string =>
	process.env.CODEGRAPH_QUERY_URL || DEFAULT_QUERY_URL;

/** What the service said, or the sentence the tool gives instead. */
export type HostedReply =
	| { ok: true; http_status: number; body: Record<string, unknown> }
	| { ok: false; text: string };

type Target = { repo: string; ref: string; argv: readonly string[] };

const text_of = (value: unknown): string =>
	typeof value === "string" ? value : "";

/** Whether a call asks for the hosted route: a `repo` or a `ref`. */
export const wants_hosted = (params: Record<string, unknown>): boolean =>
	text_of(params.repo).length > 0 || text_of(params.ref).length > 0;

/** The actions that take `repo` and `ref`, in descriptor order. */
const hosted_actions = (): string[] =>
	Object.values(DESCRIPTORS)
		.filter((descriptor) => descriptor.optional.includes("repo"))
		.map((descriptor) => descriptor.action);

/** Resolves the repository, ref and argv of a hosted call, or a refusal. */
const resolve_target = async (
	params: Record<string, unknown>,
): Promise<Target | string> => {
	const action = text_of(params.action);
	const descriptor: ActionDescriptor | undefined = DESCRIPTORS[action];
	if (!descriptor?.build_args || !descriptor.optional.includes("repo")) {
		const actions = hosted_actions();
		return `CodeGraph action "${action}" runs on the local checkout only; repo and ref work with ${actions.slice(0, -1).join(", ")} and ${actions.at(-1)}.`;
	}
	const ref = text_of(params.ref);
	const asked = text_of(params.repo);
	let repo: string | undefined;
	if (asked.length > 0) {
		repo = parse_github_repo(asked);
		if (!repo) {
			return `CodeGraph did not run ${action}: repo "${asked}" is not a GitHub repository; pass owner/name, such as cybermonklabs/legion.`;
		}
	} else {
		const project_path = text_of(params.project_path);
		const dir = project_path ? resolve(project_path) : process.cwd();
		repo = await read_origin_repo(dir);
		if (!repo) {
			return `CodeGraph did not run ${action} at ref "${ref}": ${dir} has no GitHub origin remote, so pass repo: "owner/name" too.`;
		}
	}
	const argv = descriptor.build_args({ ...params, project_path: undefined });
	return { repo, ref, argv };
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

/** Posts one query to the service and reads its JSON reply. */
const post_query = async (
	target: Target,
	token: string,
	signal?: AbortSignal,
): Promise<HostedReply> => {
	let endpoint: URL;
	try {
		endpoint = new URL("v1/query", `${query_url().replace(/\/+$/, "")}/`);
	} catch {
		return { ok: false, text: "CODEGRAPH_QUERY_URL is not a URL." };
	}
	const deadline = AbortSignal.timeout(HOSTED.timeout_ms);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const body: Record<string, unknown> = { repo: target.repo };
	if (target.ref) body.ref = target.ref;
	body.argv = target.argv;
	let response: Response;
	let raw: string;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
			signal: stop,
		});
		raw = await response.text();
	} catch (error) {
		if (signal?.aborted) {
			return { ok: false, text: "The hosted CodeGraph call was cancelled." };
		}
		if (deadline.aborted) {
			return {
				ok: false,
				text: `The hosted CodeGraph service did not answer within ${HOSTED.timeout_ms / 1000} seconds.`,
			};
		}
		return {
			ok: false,
			text: `Could not reach the hosted CodeGraph service at ${endpoint.origin}: ${cause_of(error)}.`,
		};
	}
	try {
		const parsed: unknown = JSON.parse(raw);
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
		text: `The hosted CodeGraph service gave HTTP ${response.status} with a body that is not JSON.`,
	};
};

/** Gets the caller's token for the repository and posts the query. */
const send = async (
	target: Target,
	signal?: AbortSignal,
): Promise<HostedReply> => {
	const token = await HOSTED.read_token(target.repo, signal);
	if (signal?.aborted) {
		return { ok: false, text: "The hosted CodeGraph call was cancelled." };
	}
	if (!token) {
		return {
			ok: false,
			text: `CodeGraph did not query ${target.repo}: \`git credential fill\` gave no GitHub credential for it.`,
		};
	}
	return post_query(target, token, signal);
};

/**
 * Sends a read action to the hosted service and returns its HTTP status and
 * JSON body unchanged, or the sentence the tool gives when it sends nothing or
 * gets no JSON. The acceptance test compares `body.stdout` byte for byte.
 */
export const request_hosted = async (
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<HostedReply> => {
	const target = await resolve_target(params);
	return typeof target === "string"
		? { ok: false, text: target }
		: send(target, signal);
};

/** A service reason as a clause: trimmed, capped, with no final period. */
const reason_of = (body: Record<string, unknown>): string => {
	const reason = text_of(body.reason) || text_of(body.error);
	const clause = reason.trim().replace(/\.+$/, "");
	return clause.length > MAX_REASON_LENGTH
		? `${clause.slice(0, MAX_REASON_LENGTH)}…`
		: clause;
};

const with_reason = (body: Record<string, unknown>): string => {
	const reason = reason_of(body);
	return reason ? `: ${reason}` : "";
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
 * Formats an answered query as a local run of the same action would be, with
 * the whole stdout in a private temporary file when the text is truncated.
 */
const format_answer = async (
	action: string,
	body: Record<string, unknown>,
	{ repo, ref }: Target,
): Promise<AgentToolResult<Record<string, unknown>>> => {
	const commit = text_of(body.commit);
	const requested = text_of(body.requestedCommit) || commit;
	const stdout = text_of(body.stdout);
	const runner = {
		stdout_head: stdout,
		stderr: text_of(body.stderr),
		exit_code: typeof body.exitCode === "number" ? body.exitCode : -1,
		temp_file_path: "",
	};
	let formatted = format_output(runner, { action });
	if (formatted.details.truncated) {
		const path = join(
			tmpdir(),
			`codegraph-hosted-${action}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`,
		);
		const saved = await writeFile(path, stdout, { mode: 0o600 }).then(
			() => true,
			() => false,
		);
		if (saved) {
			formatted = format_output(
				{ ...runner, temp_file_path: path },
				{ action },
			);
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

/** The one sentence for a reply that is not an answer. */
const reply_sentence = (
	http_status: number,
	body: Record<string, unknown>,
	repo: string,
	ref: string,
): string => {
	if (http_status === 202 && body.state === "preparing") {
		const requested = text_of(body.requestedCommit);
		const at = requested ? ` at ${short(requested)}` : "";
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
		return `The hosted CodeGraph service does not serve ${repo} (${ref_label(ref)})${with_reason(body)}.`;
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
	const target = await resolve_target(params);
	if (typeof target === "string") return sentence(target);
	const reply = await send(target, signal);
	if (!reply.ok) return sentence(reply.text);
	if (reply.http_status === 200 && reply.body.state === "answered") {
		return format_answer(action, reply.body, target);
	}
	return sentence(
		reply_sentence(reply.http_status, reply.body, target.repo, target.ref),
	);
};
