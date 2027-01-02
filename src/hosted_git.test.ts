/**
 * Hosted route git helpers: the GitHub repository of a remote URL, of a
 * checkout's origin, and the caller's token from `git credential fill`. The
 * credential rows use a fake helper in a private git config, never the real
 * one.
 */

import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import { join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import {
	git_credential_token,
	parse_github_remote,
	parse_github_repo,
	read_origin_repo,
} from "./hosted_git";

const scratch = mkdtempSync(join(os.tmpdir(), "codegraph-hosted-git-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Points git at a private global config and no system config. */
const isolate_git = (config: string): void => {
	const path = join(
		scratch,
		`gitconfig-${Math.random().toString(16).slice(2)}`,
	);
	writeFileSync(path, config);
	vi.stubEnv("GIT_CONFIG_GLOBAL", path);
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
};

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("parse_github_repo", () => {
	test.each([
		["cybermonklabs/legion", "github.com/cybermonklabs/legion"],
		["github.com/cybermonklabs/legion", "github.com/cybermonklabs/legion"],
		[
			"https://github.com/theorem-labs/agent-infra.git",
			"github.com/theorem-labs/agent-infra",
		],
		["https://x-access-token:ghs_secret@github.com/o/n.git", "github.com/o/n"],
		["https://GitHub.com/Owner/Name/", "github.com/Owner/Name"],
		[
			"git@github.com:sjawhar/pi-codegraph.git",
			"github.com/sjawhar/pi-codegraph",
		],
		[
			"ssh://git@github.com/sjawhar/dotfiles.git",
			"github.com/sjawhar/dotfiles",
		],
		["ssh://git@github.com:22/sjawhar/dotfiles", "github.com/sjawhar/dotfiles"],
		["git://github.com/o/my.repo_name-1", "github.com/o/my.repo_name-1"],
		["ssh://git@ssh.github.com:443/o/n.git", "github.com/o/n"],
	])("given %s: should return %s", (value, expected) => {
		expect(parse_github_repo(value)).toBe(expected);
	});

	test.each([
		"",
		"legion",
		"https://gitlab.com/o/n.git",
		"git@gitlab.com:o/n.git",
		"https://github.com.evil.example/o/n",
		"https://github.com/o",
		"https://github.com/o/n/tree/main",
		"o/..",
		"-o/n",
		"origin",
		"/work/src/legion",
	])("given %j: should return undefined", (value) => {
		expect(parse_github_repo(value)).toBeUndefined();
	});
});

describe("parse_github_remote", () => {
	test.each([
		["git@github.com:o/n.git", "github.com/o/n"],
		["https://github.com/o/n", "github.com/o/n"],
		["ssh://git@ssh.github.com:443/o/n.git", "github.com/o/n"],
		["git+ssh://git@github.com/o/n", "github.com/o/n"],
	])("given remote %s: should return %s", (value, expected) => {
		expect(parse_github_remote(value)).toBe(expected);
	});

	test.each([
		"mirrors/legion.git",
		"github.com/o/n",
		"o/n",
		"file:///srv/github.com/o/n",
		"/srv/git/o/n.git",
	])("given remote %j, which git reads as a path or file URL: should return undefined", (value) => {
		expect(parse_github_remote(value)).toBeUndefined();
	});
});

describe("read_origin_repo", () => {
	const checkout = (origin?: string): string => {
		const dir = mkdtempSync(join(scratch, "checkout-"));
		execFileSync("git", ["init", "-q", dir]);
		if (origin)
			execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
		return dir;
	};

	beforeEach(() => isolate_git(""));

	test("given a checkout whose origin is on GitHub: should return its repository", async () => {
		const dir = checkout("git@github.com:cybermonklabs/legion.git");
		expect(await read_origin_repo(dir)).toBe("github.com/cybermonklabs/legion");
	});

	test("given an insteadOf rule: should use the URL git would fetch from", async () => {
		isolate_git(
			'[url "https://github.com/theorem-labs/"]\n\tinsteadOf = mirror:\n',
		);
		const dir = checkout("mirror:agent-infra.git");
		expect(await read_origin_repo(dir)).toBe(
			"github.com/theorem-labs/agent-infra",
		);
	});

	test("given an origin with two URLs: should use the first", async () => {
		const dir = checkout("https://github.com/o/first.git");
		execFileSync("git", [
			"-C",
			dir,
			"remote",
			"set-url",
			"--add",
			"origin",
			"https://github.com/o/second.git",
		]);
		expect(await read_origin_repo(dir)).toBe("github.com/o/first");
	});

	test("given a non-GitHub origin: should return undefined", async () => {
		expect(
			await read_origin_repo(checkout("https://gitlab.com/o/n.git")),
		).toBeUndefined();
	});

	test("given a checkout with no origin: should return undefined", async () => {
		expect(await read_origin_repo(checkout())).toBeUndefined();
	});

	test("given a directory that is not a checkout: should return undefined", async () => {
		expect(
			await read_origin_repo(mkdtempSync(join(scratch, "plain-"))),
		).toBeUndefined();
	});

	test("given an origin that is a relative path: should return undefined, not read it as owner/name", async () => {
		expect(
			await read_origin_repo(checkout("mirrors/legion.git")),
		).toBeUndefined();
	});

	test("given an insteadOf rule that moves a GitHub origin to a local mirror: should use the configured GitHub URL", async () => {
		isolate_git('[url "/srv/mirrors/"]\n\tinsteadOf = https://github.com/\n');
		const dir = checkout("https://github.com/cybermonklabs/legion.git");
		expect(await read_origin_repo(dir)).toBe("github.com/cybermonklabs/legion");
	});

	test("given an aborted signal: should return undefined", async () => {
		const dir = checkout("git@github.com:cybermonklabs/legion.git");
		expect(await read_origin_repo(dir, AbortSignal.abort())).toBeUndefined();
	});
});

describe("git_credential_token", () => {
	/** Writes a fake credential helper script and selects it. */
	const use_helper = (body: string): string => {
		const dir = mkdtempSync(join(scratch, "helper-"));
		const helper = join(dir, "helper.sh");
		const seen = join(dir, "seen.txt");
		writeFileSync(
			helper,
			`#!/bin/sh\n[ "$1" = get ] || exit 0\ncat > '${seen}'\n${body}\n`,
		);
		chmodSync(helper, 0o755);
		isolate_git(
			`[credential]\n\thelper =\n\thelper = ${helper}\n\tuseHttpPath = true\n`,
		);
		return seen;
	};

	test("given a helper that has a token: should return it and ask for the repository's path on github.com", async () => {
		const seen = use_helper(
			"printf 'username=x-access-token\\npassword=ghs_fake\\n'",
		);
		const token = await git_credential_token(
			"github.com/cybermonklabs/legion",
			{ timeout_ms: 10_000 },
		);
		expect(token).toBe("ghs_fake");
		const request = readFileSync(seen, "utf8");
		expect(request).toContain("protocol=https\n");
		expect(request).toContain("host=github.com\n");
		expect(request).toContain("path=cybermonklabs/legion.git\n");
	});

	test("given a helper that only the checkout's own config names: should ask it when run in that checkout", async () => {
		const seen = use_helper(
			"printf 'username=x-access-token\\npassword=ghs_checkout\\n'",
		);
		const helper = join(seen, "..", "helper.sh");
		isolate_git("[credential]\n\thelper =\n");
		const dir = mkdtempSync(join(scratch, "checkout-"));
		execFileSync("git", ["init", "-q", dir]);
		execFileSync("git", ["-C", dir, "config", "credential.helper", helper]);
		expect(
			await git_credential_token("github.com/o/n", {
				timeout_ms: 10_000,
				cwd: dir,
			}),
		).toBe("ghs_checkout");
	});

	test("given no helper has a token: should return undefined without prompting", async () => {
		use_helper("exit 0");
		expect(
			await git_credential_token("github.com/o/n", { timeout_ms: 10_000 }),
		).toBeUndefined();
	});

	test("given a helper that hangs: should return undefined at the deadline", async () => {
		use_helper("sleep 30");
		const started = performance.now();
		expect(
			await git_credential_token("github.com/o/n", { timeout_ms: 300 }),
		).toBeUndefined();
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	test("given a helper that hangs: should stop the helper at the deadline", async () => {
		const seen = use_helper('echo $$ > "$(dirname "$0")/pid"\nexec sleep 30');
		await git_credential_token("github.com/o/n", { timeout_ms: 1_000 });
		const pid = Number(readFileSync(join(seen, "..", "pid"), "utf8"));
		expect(pid).toBeGreaterThan(0);
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), {
			timeout: 2_000,
		});
	});

	test("given the caller aborts: should return undefined at once", async () => {
		use_helper("sleep 30");
		const controller = new AbortController();
		const started = performance.now();
		const pending = git_credential_token("github.com/o/n", {
			timeout_ms: 10_000,
			signal: controller.signal,
		});
		controller.abort();
		expect(await pending).toBeUndefined();
		expect(performance.now() - started).toBeLessThan(2_000);
	});
});
