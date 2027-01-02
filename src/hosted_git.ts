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

/** A URL with a scheme: `<scheme>://<rest>`. */
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/;

/** The schemes git fetches over the network; `file://` and paths are local. */
const NETWORK_SCHEMES = ["https", "http", "ssh", "git", "git+ssh", "ssh+git"];

/** The scp-like form `[user@]host:path`, with no slash in the host. */
const SCP_RE = /^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.+)$/;

/** `owner/name` or `github.com/owner/name`, as the `repo` field takes it. */
const BARE_REPO_RE = /^(?:github\.com\/)?([^/:@]+\/[^/:@]+?)\/*$/i;

/** GitHub's hosts for git: SSH over port 443 uses `ssh.github.com`. */
const GITHUB_HOSTS = ["github.com", "ssh.github.com"];

/** Deadline for reading a checkout's origin URL. */
const ORIGIN_TIMEOUT_MS = 10_000;

/** Whether a child can lead its own process group (not on Windows). */
const GROUPS = process.platform !== "win32";

/** `github.com/<owner>/<name>` for an `owner/name` path, after `.git` and slashes go. */
const github_path = (path: string): string | undefined => {
	const segments = path
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.split("/")
		.filter(Boolean);
	if (segments.length !== 2) return undefined;
	const [owner = "", name = ""] = segments;
	if (!OWNER_RE.test(owner) || !NAME_RE.test(name)) return undefined;
	if (name === "." || name === "..") return undefined;
	return `github.com/${owner}/${name}`;
};

/**
 * Returns `github.com/<owner>/<name>` for a git remote URL on GitHub (https,
 * http, ssh, git, or the scp-like `git@github.com:owner/name`), else
 * undefined. It drops the user, port, a trailing `.git` or `/`, and reads
 * `ssh.github.com` as `github.com`, as the pod's base tool (f1) classifies an
 * origin. A path or `file://` URL is never a GitHub repository, even when it
 * looks like `owner/name`.
 */
export const parse_github_remote = (url: string): string | undefined => {
	const value = url.trim();
	let host: string;
	let path: string;
	const scheme = SCHEME_RE.exec(value);
	if (scheme) {
		if (!NETWORK_SCHEMES.includes((scheme[1] ?? "").toLowerCase())) {
			return undefined;
		}
		const rest = scheme[2] ?? "";
		const slash = rest.indexOf("/");
		if (slash < 0) return undefined;
		const authority = rest.slice(0, slash);
		host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "");
		path = rest.slice(slash + 1);
	} else {
		const scp = SCP_RE.exec(value);
		if (!scp) return undefined;
		host = scp[1] ?? "";
		path = scp[2] ?? "";
	}
	if (!GITHUB_HOSTS.includes(host.toLowerCase())) return undefined;
	return github_path(path);
};

/**
 * Returns `github.com/<owner>/<name>` for the `repo` field: `owner/name`,
 * `github.com/owner/name`, or a GitHub remote URL; else undefined.
 */
export const parse_github_repo = (value: string): string | undefined => {
	const bare = BARE_REPO_RE.exec(value.trim());
	return bare ? github_path(bare[1] ?? "") : parse_github_remote(value);
};

/** Runs a short git query; undefined when it fails, times out or is aborted. */
const git_output = (
	args: readonly string[],
	signal?: AbortSignal,
): Promise<string | undefined> =>
	new Promise((resolve) => {
		execFile(
			"git",
			args,
			{
				timeout: ORIGIN_TIMEOUT_MS,
				signal,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			},
			(error, stdout) => resolve(error ? undefined : String(stdout)),
		);
	});

/**
 * Returns the GitHub repository of the first URL of the `origin` remote of the
 * checkout at `dir`: the URL git fetches from (after `insteadOf` rules), else
 * the configured one when the former is not on GitHub (a local mirror, say).
 * Undefined for no checkout, no origin, a remote not on GitHub, or an abort.
 */
export const read_origin_repo = async (
	dir: string,
	signal?: AbortSignal,
): Promise<string | undefined> => {
	// git echoes the name back when no remote of that name exists.
	const effective = (
		await git_output(["-C", dir, "ls-remote", "--get-url", "origin"], signal)
	)?.trim();
	const repo =
		effective && effective !== "origin"
			? parse_github_remote(effective)
			: undefined;
	if (repo || signal?.aborted) return repo;
	const configured = await git_output(
		["-C", dir, "config", "--get-all", "remote.origin.url"],
		signal,
	);
	return parse_github_remote(configured?.split("\n")[0] ?? "");
};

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

/** Most output `git credential fill` may give before the tool stops it. */
const MAX_FILL_OUTPUT = 64 * 1024;

/**
 * Stops a credential fill that ran out of time or was cancelled, with the
 * helpers it started: a detached child leads its own process group on Unix,
 * so a helper that hangs, or one left holding git's output after git exited,
 * goes too.
 */
const stop_fill = (child: ChildProcess): void => {
	try {
		if (GROUPS && child.pid) process.kill(-child.pid, "SIGKILL");
		else child.kill("SIGKILL");
	} catch {
		// The group has already gone.
	}
};

/**
 * Asks git's credential helpers for the caller's token for
 * `https://github.com/<owner>/<name>.git`, without a terminal prompt, with
 * `cwd` as git's directory so a checkout's own credential config counts.
 * Returns undefined when no helper has one, at the deadline, or when `signal`
 * aborts; then it stops git and the helpers it started.
 */
export const git_credential_token = (
	repo: string,
	options: { timeout_ms: number; cwd?: string; signal?: AbortSignal },
): Promise<string | undefined> =>
	new Promise((resolve) => {
		const path = `${repo.replace(/^github\.com\//, "")}.git`;
		const child = spawn("git", ["credential", "fill"], {
			cwd: options.cwd,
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
		const finish = (token: string | undefined, stop: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			options.signal?.removeEventListener("abort", on_abort);
			if (stop) stop_fill(child);
			resolve(token);
		};
		const on_abort = (): void => finish(undefined, true);
		const deadline = setTimeout(on_abort, options.timeout_ms);
		options.signal?.addEventListener("abort", on_abort, { once: true });
		if (options.signal?.aborted) on_abort();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
			if (output.length > MAX_FILL_OUTPUT) on_abort();
		});
		child.on("error", on_abort);
		child.on("close", (code) =>
			finish(code === 0 ? password_of(output) : undefined, false),
		);
		child.stdin.on("error", () => undefined);
		child.stdin.end(`protocol=https\nhost=github.com\npath=${path}\n\n`);
	});
