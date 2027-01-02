/**
 * Hosted route: reply fields the tool checks before it shows them. An answer
 * must name its ref even for the default branch, and a token echoed as a JSON
 * number is replaced as a token in a string is.
 */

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
import { HOSTED } from "./hosted";
import { route_action } from "./router";
import {
	type FakeReply,
	type FakeService,
	start_fake_service,
} from "./test_hosted_server";

vi.mock("./run", () => ({ run_codegraph: vi.fn() }));

const CALL = { action: "callers", symbol: "main", repo: "o/n" };
const answered = (fields: Record<string, unknown>) => ({
	state: "answered",
	repo: "github.com/o/n",
	ref: "",
	commit: "89abcdef0123456789abcdef0123456789abcdef",
	exitCode: 0,
	stdout: "callers of main\n",
	stderr: "",
	...fields,
});

const text_from = (result: AgentToolResult<unknown>): string =>
	(result.content as Array<{ text: string }>)[0]?.text ?? "";

const read_token = HOSTED.read_token;
const token_reader = vi.fn(async () => "ghs_reply_test_token");
let service: FakeService;

beforeAll(async () => {
	service = await start_fake_service();
});
afterAll(async () => {
	HOSTED.read_token = read_token;
	await service.close();
});
beforeEach(() => {
	token_reader.mockClear();
	HOSTED.read_token = token_reader;
	vi.stubEnv("CODEGRAPH_QUERY_URL", service.url);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("route_action: hosted reply checks", () => {
	test.each([
		undefined,
		null,
		0,
	])("given no ref sent and an answer whose ref is %j: should say the answer names no ref", async (ref) => {
		service.reply = { status: 200, body: answered({ ref }) };
		expect(text_from(await route_action(CALL))).toBe(
			"The hosted CodeGraph service gave an answer that names no ref.",
		);
	});

	test.each([
		[
			"4242424242",
			{
				status: 202,
				body: {
					state: "preparing",
					repo: "github.com/o/n",
					etaSeconds: 4242424242,
				},
			},
		],
		[
			"12345678901234567890",
			{
				status: 503,
				raw: '{"state":"busy","retryAfterSeconds":12345678901234567890}',
			},
		],
	] as Array<
		[string, FakeReply]
	>)("given a token of digits %s that the reply echoes as a number: should keep it out of the result", async (token, reply) => {
		token_reader.mockResolvedValueOnce(token);
		service.reply = reply;
		const result = JSON.stringify(await route_action(CALL));
		expect(result).not.toContain(token.slice(0, 10));
	});
});
