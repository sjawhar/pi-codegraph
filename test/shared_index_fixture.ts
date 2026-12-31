import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type {
	ExtensionAPI,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished, vi } from "vitest";
import register_codegraph_extension from "../src/index";

export {
	ANSWER,
	CLI,
	GENERATION,
	linked_checkout,
	OVERLAY,
	PREVIOUS,
	retirement_marker,
	SHARED_STATUS,
	STOCK_READ_REFUSAL,
	setup,
};

const GENERATION = "590bf9d6-e729-4c16-bdab-2a07b16922c6";
const PREVIOUS = "24ede697-388a-40c3-b815-2ba046de9520";
const ENGINE = "a".repeat(64);
const OVERLAY = `overlay-${ENGINE}.db`;
const ANSWER = "query result from the requested checkout";
const SHARED_STATUS = "fixture shared status";
const STOCK_READ_REFUSAL = "fixture declined the stock read";

const CLI = `
const fs = require('node:fs');
const path = require('node:path');
const [action, ...args] = process.argv.slice(2);
if (process.env.FIXTURE_REQUIRE_SHIM && path.basename(process.argv[1]) !== 'codegraph') process.exit(47);
const positional = ['status', 'init', 'index', 'sync', 'unlock'].includes(action);
const flag = args.indexOf('--path');
const requested = path.resolve((positional && !args[0]?.startsWith('-') ? args[0] : flag < 0 ? undefined : args[flag+1]) ?? '.');
let checkout = requested;
while (!fs.existsSync(path.join(checkout, '.git')) && path.dirname(checkout) !== checkout) {
  checkout = path.dirname(checkout);
}
const state_at = (dir) => {
  const file = path.join(dir, 'status.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
};
const checkout_state = state_at(checkout);
const root = checkout_state.mode === 'shared' ? checkout : requested;
const state_file = path.join(root, 'status.json');
const indexPath = path.join(root, process.env.CODEGRAPH_DIR ?? '.codegraph');
const state = state_at(root);
const mode = state.mode;
// Fork 20b92f5a src/directory.ts:136-147 marks an unlisted checkout's legacy state unknown.
const legacy_unknown = !mode && fs.existsSync(path.join(indexPath, 'codegraph.db.retirement'));
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([process.argv[1], action, ...args]) + '\\n');
// init options from fork 20b92f5a src/bin/codegraph.ts:1230-1235, not from the adapter's INIT_FLAGS.
const init_options = ['-i', '--index', '-f', '--force', '-v', '--verbose', '-y', '--yes', '--local-only', '--base'];
const unknown_option = action === 'init' && args.find((arg) => arg.startsWith('-') && !init_options.includes(arg));
if (unknown_option) {
  console.error("error: unknown option '" + unknown_option + "'");
  process.exit(1);
}
if (action === 'status') {
  if (args.includes('--json') && state.probeExit) process.exit(state.probeExit);
  const status = { initialized: state.initialized ?? (mode === 'shared' && state.state === 'ready'), version: '1.6.4', projectPath: root, indexPath, lastIndexed: null };
  if (mode === 'shared') Object.assign(status, state);
  // Fork 20b92f5a src/bin/codegraph.ts:1660-1674 adds these fields to the uninitialized report.
  if (legacy_unknown) Object.assign(status, { initialized: false, mode: 'local', state: 'unknown' });
  console.log(args.includes('--json') ? JSON.stringify(state.probeStatus ?? status) : (state.statusText ?? (mode ? ${JSON.stringify(SHARED_STATUS)} : 'Stock status')));
} else if (legacy_unknown) {
  // Fork 20b92f5a src/bin/codegraph.ts:1580 and 2101 report directory.ts:164.
  const failure = action === 'sync' ? 'Failed to sync' : 'Search failed';
  console.error('✗ ' + failure + ': Legacy CodeGraph database state is unknown at ' + path.join(indexPath, 'codegraph.db') + ': retirement rollback is incomplete');
  process.exit(1);
} else if (action === 'init' && mode === 'shared') {
  if (args[args.indexOf('--base') + 1] !== ${JSON.stringify(GENERATION)} || !args.includes('--base')) {
    console.error('base-missing: pick a generation with prepare');
    process.exit(1);
  }
  fs.writeFileSync(state_file, JSON.stringify({ ...state, state: 'ready', statusText: undefined, generation: ${JSON.stringify(GENERATION)} }));
  console.log('Overlay initialized');
} else if (mode === 'shared' && state.state !== 'ready') {
  console.error('✗ ' + state.state + ': overlay unavailable');
  process.exit(1);
} else if (action === 'init' || action === 'index' || action === 'sync') {
  console.log(mode ? 'Updated overlay' : 'Stock ' + action);
} else if (!mode && state.initialized === false) {
  console.error(${JSON.stringify(STOCK_READ_REFUSAL)});
  process.exit(1);
} else {
  console.log(${JSON.stringify(ANSWER)});
}
`;

function register_tool() {
	let tool: ToolDefinition | undefined;
	register_codegraph_extension({
		on: () => undefined,
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
	} as unknown as ExtensionAPI);
	if (!tool) throw new Error("CodeGraph tool was not registered");
	return tool;
}

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "codegraph-shared-test-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	// A test that times out must not keep driving the tool into the next test.
	const controller = new AbortController();
	onTestFinished(() => controller.abort());
	const root = join(dir, "nested checkout");
	const store = join(dir, "base store");
	const log = join(dir, "calls.jsonl");
	const cli = join(dir, "codegraph");
	const installed = join(dir, "codegraph-fork");
	mkdirSync(root);
	mkdirSync(store);
	writeFileSync(log, "");
	writeFileSync(installed, `#!${process.execPath}\n${CLI}`, { mode: 0o700 });
	symlinkSync(installed, cli);
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("CODEGRAPH_SHARED_CONFIG", join(store, "shared.json"));
	vi.stubEnv("FIXTURE_LOG", log);
	vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
	vi.stubEnv("TMPDIR", dir);
	const prepare_result = (exit: number, output: string, stderr = "") => {
		writeFileSync(
			join(dir, "codegraph-bases"),
			`#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(process.argv.slice(1)) + '\\n');
console.log(${JSON.stringify(output)});
console.error(${JSON.stringify(stderr)});
process.exit(${exit});\n`,
			{ mode: 0o700 },
		);
	};
	prepare_result(
		0,
		JSON.stringify({
			generation: GENERATION,
			store: join(store, ENGINE),
			downloadedBytes: 12,
			seconds: 0.1,
		}),
	);
	const set_state = (state: object, checkout = root) => {
		writeFileSync(join(checkout, "status.json"), JSON.stringify(state));
	};
	const shared = (state: string, generation?: string, checkout = root) =>
		set_state(
			{
				mode: "shared",
				state,
				engine: ENGINE,
				generation: generation ?? null,
				repo: "github.com/example/project",
				store: join(store, ENGINE),
				differences: state === "ready" ? 0 : null,
			},
			checkout,
		);
	const tool = register_tool();
	const run = async (params: Record<string, unknown> = {}, checkout = root) => {
		const result = await tool.execute(
			"test",
			{ action: "search", query: "symbol", project_path: checkout, ...params },
			controller.signal,
			undefined,
			{} as Parameters<ToolDefinition["execute"]>[4],
		);
		const details = result.details;
		const item = result.content[0];
		return {
			text: item?.type === "text" ? item.text : "",
			exit:
				details && typeof details === "object" && "exit_code" in details
					? details.exit_code
					: undefined,
		};
	};
	const calls = () =>
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => (JSON.parse(line) as string[]).slice(1));
	return {
		calls,
		cli,
		dir,
		prepare_result,
		root,
		run,
		set_state,
		shared,
		signal: controller.signal,
		store,
	};
}

function linked_checkout(dir: string, root: string) {
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"--allow-empty",
		"-m",
		"fixture",
	);
	git("worktree", "add", "--detach", root);
}

// A retirement that has not finished or rolled back, as Legion leaves it.
function retirement_marker(root: string) {
	const index = join(root, ".codegraph");
	mkdirSync(index);
	writeFileSync(join(index, "codegraph.db.retirement"), "");
	return index;
}
