/**
 * Hosted route tests: how each answer of the hosted query service reads, where
 * the caller's token goes, and cancellation and deadlines. The service is a
 * fake node:http server and the credential reader is a stub.
 */

import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { HOSTED, query_url, request_hosted } from "./hosted";
import { format_output } from "./output";
import { route_action } from "./router";
import {
	type FakeReply,
	type FakeService,
	start_fake_service,
} from "./test_hosted_server";

vi.mock("./run", () => ({ run_codegraph: vi.fn() }));

const TOKEN = "ghs_hosted_test_token";
const HEAD = "89abcdef0123456789abcdef0123456789abcdef";
const OLDER = "fedcba9876543210fedcba9876543210fedcba98";
const REPO = "github.com/cybermonklabs/legion";
const CALL = {
	action: "callers",
	symbol: "main",
	repo: "cybermonklabs/legion",
	ref: "main",
};
const answered = (fields: Record<string, unknown> = {}) => ({
	state: "answered",
	repo: REPO,
	repositoryId: 1146927990,
	ref: "main",
	commit: HEAD,
	requestedCommit: HEAD,
	engine: "1.6.4",
	source: "bucket",
	exitCode: 0,
	stdout: "\u001b[1mcallers of main\u001b[0m\n  src/a.ts:3 run\n",
	stderr: "",
	timings: { authMs: 1, resolveMs: 1, runMs: 1, totalMs: 3 },
	...fields,
});

const text_from = (result: AgentToolResult<unknown>): string =>
	(result.content as Array<{ text: string }>)[0]?.text ?? "";

const read_token = HOSTED.read_token;
const timeout_ms = HOSTED.timeout_ms;
const max_reply_bytes = HOSTED.max_reply_bytes;
let service: FakeService;
const token_reader = vi.fn(async () => TOKEN as string | undefined);

beforeAll(async () => {
	service = await start_fake_service();
});
afterAll(async () => {
	HOSTED.read_token = read_token;
	HOSTED.timeout_ms = timeout_ms;
	HOSTED.max_reply_bytes = max_reply_bytes;
	await service.close();
});
beforeEach(() => {
	service.seen.length = 0;
	service.reply = { status: 200, body: answered() };
	token_reader.mockClear();
	HOSTED.read_token = token_reader;
	HOSTED.timeout_ms = timeout_ms;
	HOSTED.max_reply_bytes = max_reply_bytes;
	vi.stubEnv("CODEGRAPH_QUERY_URL", service.url);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("route_action: hosted answer", () => {
	test("given an answer: should print one line naming repository, commit and ref, then the output as a local run formats it", async () => {
		const result = await route_action(CALL);
		const local = format_output(
			{
				stdout_head: answered().stdout,
				stderr: "",
				exit_code: 0,
				temp_file_path: "",
			},
			{ action: "callers" },
		);
		expect(text_from(result)).toBe(
			`Hosted CodeGraph answer for ${REPO} at 89abcdef0123 (ref main).\n${local.content[0]?.text}`,
		);
	});

	test("given an answer: should put repo, ref, both commits and the stdout SHA-256 in details.hosted", async () => {
		const result = await route_action(CALL);
		expect(result.details).toMatchObject({
			action: "callers",
			exit_code: 0,
			hosted: {
				repo: REPO,
				ref: "main",
				commit: HEAD,
				requestedCommit: HEAD,
				stdout_sha256: createHash("sha256")
					.update(answered().stdout, "utf8")
					.digest("hex"),
			},
		});
	});

	test("given an answer for the default branch: should name the default branch", async () => {
		service.reply = { status: 200, body: answered({ ref: "" }) };
		const result = await route_action({ ...CALL, ref: undefined });
		expect(text_from(result).split("\n")[0]).toBe(
			`Hosted CodeGraph answer for ${REPO} at 89abcdef0123 (default branch).`,
		);
	});

	test("given an answer from an older commit of the branch: should say the head is still being indexed", async () => {
		service.reply = {
			status: 200,
			body: answered({ commit: OLDER, requestedCommit: HEAD }),
		};
		const result = await route_action(CALL);
		expect(text_from(result).split("\n")[0]).toBe(
			`Hosted CodeGraph answer for ${REPO} at fedcba987654 (ref main); the head 89abcdef0123 is still being indexed, so this answer is from the older commit.`,
		);
		expect(result.details).toMatchObject({
			hosted: { commit: OLDER, requestedCommit: HEAD },
		});
	});

	test("given an answer with a failed command: should show stderr as a local run does", async () => {
		service.reply = {
			status: 200,
			body: answered({ exitCode: 1, stdout: "", stderr: "Symbol not found" }),
		};
		const result = await route_action(CALL);
		const local = format_output(
			{
				stdout_head: "",
				stderr: "Symbol not found",
				exit_code: 1,
				temp_file_path: "",
			},
			{ action: "callers" },
		);
		expect(local.content[0]?.text).toContain("Symbol not found");
		expect(text_from(result)).toBe(
			`Hosted CodeGraph answer for ${REPO} at 89abcdef0123 (ref main).\n${local.content[0]?.text}`,
		);
		expect(result.details).toMatchObject({ exit_code: 1 });
	});

	test("given an answer over the display limit: should keep the whole stdout in a file", async () => {
		const stdout = `${Array.from({ length: 4_000 }, (_, i) => `line ${i}`).join("\n")}\n`;
		service.reply = { status: 200, body: answered({ stdout }) };
		const result = await route_action(CALL);
		const details = result.details as {
			truncated: boolean;
			output_path: string;
		};
		expect(details.truncated).toBe(true);
		expect(readFileSync(details.output_path, "utf8")).toBe(stdout);
		expect(text_from(result)).toContain(details.output_path);
		rmSync(details.output_path);
	});

	test("given a failed command with stderr over the display limit: should keep that stderr in the file", async () => {
		const stderr = `${Array.from({ length: 4_000 }, (_, i) => `error ${i}`).join("\n")}\n`;
		service.reply = {
			status: 200,
			body: answered({ exitCode: 1, stdout: "", stderr }),
		};
		const result = await route_action(CALL);
		const details = result.details as { output_path: string };
		expect(readFileSync(details.output_path, "utf8")).toContain(stderr);
		rmSync(details.output_path);
	});
});

describe("route_action: hosted refusals and errors", () => {
	test.each([
		[
			"preparing",
			{
				status: 202,
				body: {
					state: "preparing",
					repo: REPO,
					ref: "main",
					requestedCommit: HEAD,
					since: "2027-01-02T04:00:00Z",
					etaSeconds: 240,
				},
			},
			`The hosted CodeGraph service is indexing ${REPO} at 89abcdef0123 (ref main); ask again in about 240 seconds.`,
		],
		[
			"refused without credential",
			{ status: 401, body: { state: "refused", reason: "no credential" } },
			`The hosted CodeGraph service refused to answer about ${REPO}: no credential.`,
		],
		[
			"refused for the caller's credential",
			{
				status: 403,
				body: {
					state: "refused",
					reason: `the caller's GitHub credential cannot clone ${REPO}`,
				},
			},
			`The hosted CodeGraph service refused to answer about ${REPO}: the caller's GitHub credential cannot clone ${REPO}.`,
		],
		[
			"unknown ref",
			{
				status: 404,
				body: {
					state: "error",
					reason: "the ref does not exist in the repository",
				},
			},
			`The hosted CodeGraph service has no answer for ${REPO} (ref main): the ref does not exist in the repository.`,
		],
		[
			"bad argv",
			{ status: 400, body: { reason: "flag --path is not allowed" } },
			"The hosted CodeGraph service refused these arguments: flag --path is not allowed.",
		],
		[
			"busy",
			{ status: 503, body: { reason: "busy", retryAfterSeconds: 5 } },
			"The hosted CodeGraph service is busy; ask again in 5 seconds.",
		],
		[
			"a server error",
			{ status: 500, body: { reason: "output over 8 MiB" } },
			"The hosted CodeGraph service failed with HTTP 500: output over 8 MiB.",
		],
		[
			"a body that is not JSON",
			{ status: 502, raw: "<html>Bad Gateway</html>" },
			"The hosted CodeGraph service gave HTTP 502 with a body that is not a JSON object.",
		],
		[
			"a JSON body that is not an object",
			{ status: 500, raw: "[]" },
			"The hosted CodeGraph service gave HTTP 500 with a body that is not a JSON object.",
		],
		[
			"a reason on two lines",
			{ status: 500, body: { reason: "First error.\nSecond error." } },
			"The hosted CodeGraph service failed with HTTP 500: First error. Second error.",
		],
		[
			"an answer for another repository",
			{ status: 200, body: answered({ repo: "github.com/o/other" }) },
			`The hosted CodeGraph service answered for github.com/o/other, not ${REPO}.`,
		],
		[
			"an answer for another ref",
			{ status: 200, body: answered({ ref: "pr:43" }) },
			`The hosted CodeGraph service answered for ref pr:43, not ref main.`,
		],
		[
			"an answer that names no repository",
			{ status: 200, body: answered({ repo: undefined }) },
			"The hosted CodeGraph service gave an answer that names no repository.",
		],
		[
			"an answer that names no commit",
			{ status: 200, body: answered({ commit: "" }) },
			"The hosted CodeGraph service gave an answer that names no commit.",
		],
		[
			"an answer without an exit code",
			{ status: 200, body: answered({ exitCode: undefined }) },
			"The hosted CodeGraph service gave an answer without stdout or an exit code.",
		],
		[
			"an answer without stdout",
			{ status: 200, body: answered({ stdout: undefined }) },
			"The hosted CodeGraph service gave an answer without stdout or an exit code.",
		],
	] as Array<
		[string, FakeReply, string]
	>)("given %s: should say so in one sentence", async (_label, reply, expected) => {
		service.reply = reply;
		expect(text_from(await route_action(CALL))).toBe(expected);
	});

	test("given a reply over the size limit: should stop reading and say so", async () => {
		HOSTED.max_reply_bytes = 1024;
		service.reply = {
			status: 200,
			body: answered({ stdout: "x".repeat(4096) }),
		};
		expect(text_from(await route_action(CALL))).toBe(
			"The hosted CodeGraph service gave a reply over 1024 bytes.",
		);
	});

	test("given a CODEGRAPH_QUERY_URL with a password: should refuse without showing it and send nothing", async () => {
		vi.stubEnv(
			"CODEGRAPH_QUERY_URL",
			service.url.replace("http://", "http://user:example-secret@"),
		);
		const text = text_from(await route_action(CALL));
		expect(text).toBe(
			"CODEGRAPH_QUERY_URL must not hold a user name or password.",
		);
		expect(service.seen).toHaveLength(0);
	});

	test.each([
		"mailto:ops@example.invalid",
		"file:///srv/codegraph",
		"ftp://127.0.0.1/",
	])("given CODEGRAPH_QUERY_URL %j, which is not http or https: should say so", async (url) => {
		vi.stubEnv("CODEGRAPH_QUERY_URL", url);
		expect(text_from(await route_action(CALL))).toBe(
			"CODEGRAPH_QUERY_URL is not an http or https URL.",
		);
	});

	test("given no GitHub credential: should post with no Authorization header and give the service's 401", async () => {
		token_reader.mockResolvedValueOnce(undefined);
		const reply = { state: "refused", reason: "no credential" };
		service.reply = { status: 401, body: reply };
		expect(text_from(await route_action(CALL))).toBe(
			`The hosted CodeGraph service refused to answer about ${REPO}: no credential.`,
		);
		expect(service.seen).toHaveLength(1);
		expect(service.seen[0]?.headers).not.toHaveProperty("authorization");
		token_reader.mockResolvedValueOnce(undefined);
		expect(await request_hosted(CALL)).toEqual({
			ok: true,
			http_status: 401,
			body: reply,
		});
	});

	test("given a service that is not listening: should say it could not reach it", async () => {
		const gone = await start_fake_service();
		await gone.close();
		vi.stubEnv("CODEGRAPH_QUERY_URL", gone.url);
		expect(text_from(await route_action(CALL))).toBe(
			`Could not reach the hosted CodeGraph service at ${gone.url}: ECONNREFUSED.`,
		);
	});

	test("given a service that does not answer in time: should stop at the deadline", async () => {
		service.reply = "hang";
		HOSTED.timeout_ms = 300;
		const started = performance.now();
		expect(text_from(await route_action(CALL))).toBe(
			"The hosted CodeGraph service did not answer within 0.3 seconds.",
		);
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	test("given the caller aborts while the service works: should stop and say the call was cancelled", async () => {
		service.reply = "hang";
		const controller = new AbortController();
		const pending = route_action(CALL, controller.signal);
		await vi.waitFor(() => expect(service.seen).toHaveLength(1));
		controller.abort();
		expect(text_from(await pending)).toBe(
			"The hosted CodeGraph call was cancelled.",
		);
	});

	test.each([
		[undefined, "http://codegraph-query.engineering.svc.cluster.local:8080"],
		["", "http://codegraph-query.engineering.svc.cluster.local:8080"],
		["http://127.0.0.1:9/", "http://127.0.0.1:9/"],
	])("given CODEGRAPH_QUERY_URL %j: should use %s", (value, expected) => {
		vi.stubEnv("CODEGRAPH_QUERY_URL", value);
		expect(query_url()).toBe(expected);
	});

	test("given a CODEGRAPH_QUERY_URL that is not a URL: should say so and send nothing", async () => {
		vi.stubEnv("CODEGRAPH_QUERY_URL", "not a url");
		expect(text_from(await route_action(CALL))).toBe(
			"CODEGRAPH_QUERY_URL is not a URL.",
		);
	});
});

describe("route_action: hosted token", () => {
	test("given a credential: should send it only as the bearer token", async () => {
		await route_action(CALL);
		expect(service.seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(service.seen[0]?.body).not.toContain(TOKEN);
		expect(service.seen[0]?.url).not.toContain(TOKEN);
	});

	test("given a service that redirects elsewhere: should not follow, so the token reaches no other host", async () => {
		const elsewhere = await start_fake_service();
		service.reply = {
			status: 307,
			raw: "",
			headers: { location: `${elsewhere.url}/v1/query` },
		};
		const text = text_from(await route_action(CALL));
		await elsewhere.close();
		expect(elsewhere.seen).toHaveLength(0);
		expect(text).toBe(
			"The hosted CodeGraph service gave HTTP 307 with a body that is not a JSON object.",
		);
	});

	test.each([
		{ status: 200, body: answered() },
		{
			status: 200,
			body: answered({ stdout: `echo ${TOKEN}\n`, stderr: TOKEN }),
		},
		{
			status: 202,
			body: {
				state: "preparing",
				repo: REPO,
				ref: "main",
				requestedCommit: HEAD,
				etaSeconds: 9,
			},
		},
		{ status: 403, body: { state: "refused", reason: `bad ${TOKEN}` } },
		{ status: 500, body: { error: TOKEN } },
		{ status: 502, raw: `Authorization: Bearer ${TOKEN}` },
		{
			status: 403,
			raw: `{"state":"refused","reason":"\\u${TOKEN.charCodeAt(0).toString(16).padStart(4, "0")}${TOKEN.slice(1)}"}`,
		},
		"hang",
	] as FakeReply[])("given reply %j: should keep the token out of the text and details", async (reply) => {
		service.reply = reply;
		HOSTED.timeout_ms = 300;
		const result = await route_action(CALL);
		expect(JSON.stringify(result)).not.toContain(TOKEN);
	});

	test("given a long answer that echoes the token: should keep it out of the saved file", async () => {
		const stdout = `${TOKEN}\n${"line\n".repeat(4_000)}`;
		service.reply = { status: 200, body: answered({ stdout }) };
		const result = await route_action(CALL);
		const details = result.details as { output_path: string };
		const saved = readFileSync(details.output_path, "utf8");
		rmSync(details.output_path);
		expect(saved).not.toContain(TOKEN);
		expect(saved).toContain("line\n");
	});

	test.each([
		{ status: 403, body: { reason: TOKEN } },
		{ status: 403, raw: `{"reason":"x","\\u0067${TOKEN.slice(1)}":1}` },
	] as FakeReply[])("given a raw request whose reply %j echoes the token: should return the body without it", async (reply) => {
		service.reply = reply;
		expect(JSON.stringify(await request_hosted(CALL))).not.toContain(TOKEN);
	});
});

describe("request_hosted", () => {
	test("given a call: should return the service's HTTP status and JSON body unchanged", async () => {
		const reply = await request_hosted(CALL);
		expect(reply).toEqual({ ok: true, http_status: 200, body: answered() });
	});

	test("given a call the tool refuses before sending: should return the sentence", async () => {
		const reply = await request_hosted({ ...CALL, repo: "not a repo" });
		expect(reply).toEqual({
			ok: false,
			text: 'CodeGraph did not run callers: repo "not a repo" is not a GitHub repository; pass owner/name, such as cybermonklabs/legion.',
		});
		expect(service.seen).toHaveLength(0);
	});
});
