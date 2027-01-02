/**
 * Hosted route tests: which calls go to the hosted query service and which
 * stay local, and the argv the service gets. The service is a fake node:http
 * server and the credential reader is a stub; the real helper never runs.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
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
import { DESCRIPTORS } from "./descriptors";
import { HOSTED } from "./hosted";
import { route_action } from "./router";
import { run_codegraph } from "./run";
import { type FakeService, start_fake_service } from "./test_hosted_server";

vi.mock("./run", () => ({
	run_codegraph: vi.fn().mockResolvedValue({
		stdout_head: "local output",
		stderr: "",
		exit_code: 0,
		temp_file_path: "",
	}),
}));

const TOKEN = "ghs_route_test_token";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const ANSWERED = {
	state: "answered",
	repo: "github.com/cybermonklabs/legion",
	ref: "main",
	commit: COMMIT,
	requestedCommit: COMMIT,
	engine: "1.6.4",
	exitCode: 0,
	stdout: "hosted output\n",
	stderr: "",
};

const text_from = (result: AgentToolResult<unknown>): string =>
	(result.content as Array<{ text: string }>)[0]?.text ?? "";

const scratch = mkdtempSync(join(os.tmpdir(), "codegraph-hosted-route-"));
const read_token = HOSTED.read_token;
let service: FakeService;
const token_reader = vi.fn(async () => TOKEN as string | undefined);

beforeAll(async () => {
	service = await start_fake_service();
});
afterAll(async () => {
	HOSTED.read_token = read_token;
	await service.close();
	rmSync(scratch, { recursive: true, force: true });
});
beforeEach(() => {
	service.seen.length = 0;
	service.reply = { status: 200, body: ANSWERED };
	token_reader.mockClear();
	HOSTED.read_token = token_reader;
	vi.mocked(run_codegraph).mockClear();
	vi.stubEnv("CODEGRAPH_QUERY_URL", service.url);
	vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

/** A git checkout whose origin is `origin`, or none. */
const checkout = (origin?: string): string => {
	const dir = mkdtempSync(join(scratch, "checkout-"));
	execFileSync("git", ["init", "-q", dir]);
	if (origin)
		execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
	return dir;
};

const sent_body = (index = 0): Record<string, unknown> =>
	JSON.parse(service.seen[index]?.body ?? "{}");

describe("route_action: hosted routing", () => {
	test("given neither repo nor ref: should run the local CLI and send nothing to the service", async () => {
		const result = await route_action({ action: "callers", symbol: "main" });
		expect(text_from(result)).toBe("local output");
		expect(vi.mocked(run_codegraph)).toHaveBeenCalledTimes(1);
		expect(service.seen).toHaveLength(0);
		expect(token_reader).not.toHaveBeenCalled();
	});

	test("given repo: should post repo, ref and argv to /v1/query and not run the local CLI", async () => {
		await route_action({
			action: "callers",
			symbol: "main",
			repo: "cybermonklabs/legion",
			ref: "pr:42",
		});
		expect(service.seen).toHaveLength(1);
		expect(service.seen[0]?.method).toBe("POST");
		expect(service.seen[0]?.url).toBe("/v1/query");
		expect(sent_body()).toEqual({
			repo: "github.com/cybermonklabs/legion",
			ref: "pr:42",
			argv: ["callers", "main"],
		});
		expect(vi.mocked(run_codegraph)).not.toHaveBeenCalled();
		expect(token_reader).toHaveBeenCalledWith(
			"github.com/cybermonklabs/legion",
			process.cwd(),
			undefined,
		);
	});

	test("given repo and no ref: should ask for the default branch by sending no ref", async () => {
		await route_action({ action: "search", query: "x", repo: "o/n" });
		expect(sent_body()).toEqual({
			repo: "github.com/o/n",
			argv: ["query", "x"],
		});
	});

	test("given ref alone in a checkout whose origin is on GitHub: should query the origin's repository", async () => {
		const dir = checkout("git@github.com:theorem-labs/agent-infra.git");
		await route_action({
			action: "search",
			query: "x",
			ref: "main",
			project_path: dir,
		});
		expect(sent_body()).toEqual({
			repo: "github.com/theorem-labs/agent-infra",
			ref: "main",
			argv: ["query", "x"],
		});
		expect(vi.mocked(run_codegraph)).not.toHaveBeenCalled();
		expect(token_reader).toHaveBeenCalledWith(
			"github.com/theorem-labs/agent-infra",
			dir,
			undefined,
		);
	});

	test.each([
		["a non-GitHub origin", "https://gitlab.com/o/n.git"],
		["no origin", undefined],
	])("given ref alone in a checkout with %s: should refuse in one sentence and send nothing", async (_label, origin) => {
		const dir = checkout(origin);
		const result = await route_action({
			action: "search",
			query: "x",
			ref: "main",
			project_path: dir,
		});
		expect(text_from(result)).toBe(
			`CodeGraph did not run search at ref "main": ${dir} has no GitHub origin remote, so pass repo: "owner/name" too.`,
		);
		expect(service.seen).toHaveLength(0);
		expect(vi.mocked(run_codegraph)).not.toHaveBeenCalled();
	});

	test("given ref alone in a checkout of a repository the service does not list: should give the service's refusal in one sentence", async () => {
		service.reply = {
			status: 404,
			body: { state: "error", reason: "the repository is not served here" },
		};
		const dir = checkout("https://github.com/someone/elsewhere.git");
		const result = await route_action({
			action: "search",
			query: "x",
			ref: "main",
			project_path: dir,
		});
		expect(text_from(result)).toBe(
			"The hosted CodeGraph service has no answer for github.com/someone/elsewhere (ref main): the repository is not served here.",
		);
		expect(vi.mocked(run_codegraph)).not.toHaveBeenCalled();
	});

	test("given repo on an action that runs on the local checkout only: should refuse and send nothing", async () => {
		const result = await route_action({ action: "status", repo: "o/n" });
		expect(text_from(result)).toBe(
			'CodeGraph action "status" runs on the local checkout only; repo and ref work with search, explore, node, callers, callees, files and impact.',
		);
		expect(service.seen).toHaveLength(0);
		expect(vi.mocked(run_codegraph)).not.toHaveBeenCalled();
	});

	test("given a repo that is not a GitHub owner/name: should refuse and send nothing", async () => {
		const result = await route_action({
			action: "callers",
			symbol: "main",
			repo: "https://gitlab.com/o/n",
		});
		expect(text_from(result)).toBe(
			'CodeGraph did not run callers: repo "https://gitlab.com/o/n" is not a GitHub repository; pass owner/name, such as cybermonklabs/legion.',
		);
		expect(service.seen).toHaveLength(0);
	});

	test("given repo with a missing required parameter: should name the parameter and send nothing", async () => {
		const result = await route_action({ action: "callers", repo: "o/n" });
		expect(text_from(result)).toContain(
			'missing the required "symbol" parameter',
		);
		expect(service.seen).toHaveLength(0);
	});
});

describe("route_action: hosted argv", () => {
	test.each([
		["search", { query: "auth session", limit: 5, kind: "function" }],
		["explore", { query: "how auth works", max_files: 4 }],
		["node", { file: "src/a.ts", offset: 3, limit: 9, symbols_only: true }],
		["node", { symbol: "main" }],
		["callers", { symbol: "main", limit: 7 }],
		["callees", { symbol: "main", limit: 7 }],
		["impact", { symbol: "main", depth: 2 }],
		[
			"files",
			{
				filter: "src",
				format: "flat",
				max_depth: 2,
				pattern: "*.ts",
				no_metadata: true,
			},
		],
	])("given %s with %j and a project_path: should send the local argv without --path", async (action, params) => {
		const project_path = scratch;
		const local = DESCRIPTORS[action]!.build_args!({ ...params, project_path });
		const at = local.indexOf("--path");
		expect(local.slice(at, at + 2)).toEqual(["--path", project_path]);
		const expected = [...local.slice(0, at), ...local.slice(at + 2)];

		await route_action({ action, ...params, project_path, repo: "o/n" });

		expect(sent_body().argv).toEqual(expected);
	});
});
