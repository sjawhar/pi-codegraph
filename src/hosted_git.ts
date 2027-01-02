/**
 * Git helpers for the hosted route: which GitHub repository a remote URL or a
 * checkout's origin names, and the caller's GitHub token from
 * `git credential fill`. A token is returned to the caller only; nothing here
 * logs or stores it.
 */

import { type ChildProcess, execFile, spawn } from "node:child_process";

/** A GitHub owner: letters, digits and hyphens, not starting with a hyphen. */
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** A GitHub repository name. */
const NAME_RE = /^[A-Za-z0-9._-]+$/;

/** A URL with a scheme, such as `https://` or `ssh://`. */
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** The scp-like form `[user@]host:path`. */
const SCP_RE = /^(?:[^/@:]+@)?([^/:]+):(.*)$/;

/** Deadline for reading a checkout's origin URL. */
const ORIGIN_TIMEOUT_MS = 10_000;

/** Whether a child can lead its own process group (not on Windows). */
const GROUPS = process.platform !== "win32";

/** Splits a remote or `repo` value into its host and path, if it has that shape. */
const host_and_path = (
	value: string,
): { host: string; path: string } | undefined => {
	if (SCHEME_RE.test(value)) {
		try {
			const url = new URL(value);
			return { host: url.hostname, path: url.pathname };
		} catch {
			return undefined;
		}
	}
	const scp = SCP_RE.exec(value);
	if (scp) return { host: scp[1] ?? "", path: scp[2] ?? "" };
	const parts = value.split("/");
	if (parts.length === 2) return { host: "github.com", path: value };
	if (parts.length === 3) {
		return { host: parts[0] ?? "", path: parts.slice(1).join("/") };
	}
	return undefined;
};

/**
 * Returns `github.com/<owner>/<name>` for a GitHub remote URL (https, ssh,
 * scp-like, git), `github.com/<owner>/<name>` or `<owner>/<name>`, else
 * undefined. It drops the user, port, scheme and a trailing `.git` or `/`.
 */
export const parse_github_repo = (value: string): string | undefined => {
	const found = host_and_path(value.trim().replace(/\/+$/, ""));
	if (found?.host.toLowerCase() !== "github.com") return undefined;
	const segments = found.path.replace(/^\/+|\/+$/g, "").split("/");
	if (segments.length !== 2) return undefined;
	const owner = segments[0] ?? "";
	const name = (segments[1] ?? "").replace(/\.git$/, "");
	if (!OWNER_RE.test(owner) || !NAME_RE.test(name)) return undefined;
	if (name === "." || name === "..") return undefined;
	return `github.com/${owner}/${name}`;
};

/**
 * Returns the GitHub repository of the first URL of the `origin` remote of the
 * checkout at `dir`, in the form git fetches from (after `insteadOf` rules),
 * else undefined: no checkout, no origin, or a remote not on GitHub.
 */
export const read_origin_repo = (dir: string): Promise<string | undefined> =>
	new Promise((resolve) => {
		execFile(
			"git",
			["-C", dir, "ls-remote", "--get-url", "origin"],
			{
				timeout: ORIGIN_TIMEOUT_MS,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			},
			(error, stdout) => {
				resolve(error ? undefined : parse_github_repo(String(stdout)));
			},
		);
	});

/** Reads the `password=` value from `git credential fill` output. */
const password_of = (output: string): string | undefined => {
	for (const line of output.split("\n")) {
		if (line.startsWith("password=")) {
			const password = line.slice("password=".length).trim();
			return password.length > 0 ? password : undefined;
		}
	}
	return undefined;
};

/** Stops a credential fill and the helpers it started. */
const stop_fill = (child: ChildProcess): void => {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		// A detached child leads its own process group on Unix, so a helper
		// that hangs goes with git instead of staying behind.
		if (GROUPS && child.pid) process.kill(-child.pid, "SIGKILL");
		else child.kill("SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
};

/**
 * Asks git's credential helpers for the caller's token for
 * `https://github.com/<owner>/<name>.git`, without a terminal prompt. Returns
 * undefined when no helper has one, at the deadline, or when `signal` aborts;
 * then it stops git and the helpers it started.
 */
export const git_credential_token = (
	repo: string,
	options: { timeout_ms: number; signal?: AbortSignal },
): Promise<string | undefined> =>
	new Promise((resolve) => {
		const path = `${repo.replace(/^github\.com\//, "")}.git`;
		const child = spawn("git", ["credential", "fill"], {
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0",
				GCM_INTERACTIVE: "never",
			},
			stdio: ["pipe", "pipe", "ignore"],
			detached: GROUPS,
		});
		let settled = false;
		let output = "";
		const finish = (token: string | undefined): void => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			options.signal?.removeEventListener("abort", on_abort);
			stop_fill(child);
			resolve(token);
		};
		const on_abort = (): void => finish(undefined);
		const deadline = setTimeout(on_abort, options.timeout_ms);
		options.signal?.addEventListener("abort", on_abort, { once: true });
		if (options.signal?.aborted) on_abort();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
		});
		child.on("error", on_abort);
		child.on("close", (code) =>
			finish(code === 0 ? password_of(output) : undefined),
		);
		child.stdin.on("error", () => undefined);
		child.stdin.end(`protocol=https\nhost=github.com\npath=${path}\n\n`);
	});
