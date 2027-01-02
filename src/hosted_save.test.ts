/**
 * Hosted route: the file that keeps a truncated answer's whole output. The
 * random part of its name and the clock are fixed here, so a file of that
 * name can exist before the call.
 */

import type * as Crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { HOSTED } from "./hosted";
import { route_action } from "./router";
import { type FakeService, start_fake_service } from "./test_hosted_server";

vi.mock("./run", () => ({ run_codegraph: vi.fn() }));
vi.mock("node:crypto", async (original) => {
	const actual = await original<typeof Crypto>();
	return {
		...actual,
		randomBytes: vi.fn(() => Buffer.from("00c0ffee", "hex")),
	};
});

const NOW = 1_767_312_000_000;
const scratch = mkdtempSync(join(os.tmpdir(), "codegraph-hosted-save-"));
const read_token = HOSTED.read_token;
let service: FakeService;

beforeAll(async () => {
	service = await start_fake_service();
	HOSTED.read_token = async () => "ghs_hosted_save_token";
});
afterAll(async () => {
	HOSTED.read_token = read_token;
	await service.close();
	rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("route_action: hosted output file", () => {
	test("given a file that already has the output file's name: should leave that file as it was", async () => {
		const dir = mkdtempSync(join(scratch, "tmp-"));
		vi.stubEnv("TMPDIR", dir);
		vi.stubEnv("CODEGRAPH_QUERY_URL", service.url);
		vi.spyOn(Date, "now").mockReturnValue(NOW);
		const path = join(dir, `codegraph-hosted-callers-${NOW}-00c0ffee.txt`);
		writeFileSync(path, "someone else's file\n");
		service.reply = {
			status: 200,
			body: {
				state: "answered",
				repo: "github.com/o/n",
				ref: "",
				commit: "89abcdef0123456789abcdef0123456789abcdef",
				exitCode: 0,
				stdout: "line\n".repeat(4_000),
				stderr: "",
			},
		};
		const result = await route_action({
			action: "callers",
			symbol: "main",
			repo: "o/n",
		});
		expect(result.details).toMatchObject({ truncated: true });
		expect(readFileSync(path, "utf8")).toBe("someone else's file\n");
	});
});
