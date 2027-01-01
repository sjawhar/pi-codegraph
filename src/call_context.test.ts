import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
	guarded_extension,
	install_test_cli,
} from "../test/guarded_cli_fixture";
import {
	GENERATION,
	linked_checkout,
	setup,
} from "../test/shared_index_fixture";
import { BUILD_GATE } from "./build_gate";
import { call_context } from "./call_context";
import { index_initialized } from "./index_target";
import { run_codegraph } from "./run";
import { fixture_db } from "./test_fixtures";
import { reset_gate } from "./test_gate";

afterEach(reset_gate);

const node_script = (file: string, body: string) =>
	writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });

/**
 * A fake mise first on PATH: its `codegraph` shim answers `mise which` with
 * `tool`, and `mise env --json` with `activated`, as mise does for a checkout
 * whose config sets environment variables.
 */
function mise_shim(dir: string, tool: string, activated: object) {
	const shims = join(dir, "shims");
	mkdirSync(shims);
	const mise = join(dir, "mise");
	node_script(
		mise,
		`console.log(process.argv[2] === 'which' ? ${JSON.stringify(tool)} : JSON.stringify(${JSON.stringify(activated)}));`,
	);
	symlinkSync(mise, join(shims, "codegraph"));
	vi.stubEnv("PATH", `${shims}${delimiter}${process.env.PATH ?? ""}`);
}

/** The state the fixture CLI keeps for `root`. */
function state_of(root: string) {
	const status: { state?: unknown } = JSON.parse(
		readFileSync(join(root, "status.json"), "utf8"),
	);
	return status.state;
}

describe.skipIf(process.platform === "win32")(
	"one call context per tool call",
	() => {
		// Watches the checkout identity taken when the call began. Mutation: skip
		// the identity check before init's spawn; init then builds the replacement.
		describe("the checkout identity", () => {
			test("given the checkout kept through prepare: should initialize it on the selected generation", async () => {
				const ws = setup();
				ws.shared("not-initialized");
				const result = await ws.run({ action: "init" });
				expect({
					result,
					actions: ws.calls().map(([action]) => action),
					state: state_of(ws.root),
				}).toEqual({
					result: { exit: 0, text: "Overlay initialized" },
					actions: ["status", "prepare", "init"],
					state: "ready",
				});
			});

			test("given the checkout replaced after prepare selected a generation: should refuse before init and write nothing to the replacement", async () => {
				const ws = setup();
				ws.shared("not-initialized");
				const program = join(ws.dir, "codegraph-bases");
				// prepare moves the checkout away and puts a new directory, with a
				// copy of its status, at its path before it answers.
				writeFileSync(
					program,
					readFileSync(program, "utf8").replace(
						"console.log(",
						`const root = ${JSON.stringify(ws.root)};
fs.renameSync(root, root + '.original');
fs.mkdirSync(root);
fs.copyFileSync(root + '.original/status.json', root + '/status.json');
console.log(`,
					),
				);
				const result = await ws.run({ action: "init" });
				expect({
					exit: result.exit,
					names_root: result.text.includes(ws.root),
					actions: ws.calls().map(([action]) => action),
					replacement: readdirSync(ws.root),
					state: state_of(ws.root),
				}).toEqual({
					exit: -1,
					names_root: true,
					actions: ["status", "prepare"],
					replacement: ["status.json"],
					state: "not-initialized",
				});
			});
		});

		// Watches that the CLI, targeting and locality read one environment.
		// Mutation: read CODEGRAPH_DIR from process.env in the directory
		// selection; the mise row then reaches status and the query.
		describe("the activated environment", () => {
			test.each([
				{ source: "the session" },
				{ source: "mise" },
			])("given $source sets CODEGRAPH_DIR to a link to the main checkout's data: should refuse the linked checkout before any CLI call", async ({
				source,
			}) => {
				const ws = setup();
				linked_checkout(ws.dir, ws.root);
				ws.shared("ready", GENERATION);
				const name = ".alternate";
				const main_data = join(ws.dir, name);
				mkdirSync(main_data);
				symlinkSync(main_data, join(ws.root, name), "dir");
				mise_shim(
					ws.dir,
					ws.cli,
					source === "mise" ? { CODEGRAPH_DIR: name } : {},
				);
				if (source === "the session") vi.stubEnv("CODEGRAPH_DIR", name);
				const result = await ws.run();
				expect({
					exit: result.exit,
					actions: ws.calls().map(([action]) => action),
				}).toEqual({
					exit: -1,
					actions: [],
				});
				expect(result.text).toContain(join(ws.root, name));
			});

			// The init builds in the empty directory CODEGRAPH_DIR names, so it must
			// wait for memory; the builder's `status --json` says which directory is
			// initialized. Mutations: read CODEGRAPH_DIR from process.env in the
			// context or in the directory selection (the mise row builds); ignore
			// CODEGRAPH_DIR in the directory selection (both rows build).
			test.each([
				{ source: "the session" },
				{ source: "mise" },
			])("given $source sets CODEGRAPH_DIR to an empty directory beside an initialized default: should hold init to the memory gate", async ({
				source,
			}) => {
				const ws = setup();
				vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
				const initialized = join(ws.root, ".codegraph");
				mkdirSync(initialized);
				const db = new DatabaseSync(join(initialized, "codegraph.db"));
				db.exec("CREATE TABLE nodes (x INTEGER)");
				db.close();
				const builder = join(ws.dir, "builder");
				node_script(
					builder,
					`const fs = require('node:fs');
const path = require('node:path');
const target = path.join(process.argv[3], process.env.CODEGRAPH_DIR ?? '.codegraph');
const initialized = fs.existsSync(path.join(target, 'codegraph.db'));
if (process.argv[2] === 'status') {
  console.log(JSON.stringify({ initialized, indexPath: target }));
} else {
  if (!initialized) {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'build-started'), '');
  }
  console.log('init ran');
}`,
				);
				const name = ".alternate";
				mise_shim(
					ws.dir,
					builder,
					source === "mise" ? { CODEGRAPH_DIR: name } : {},
				);
				if (source === "the session") vi.stubEnv("CODEGRAPH_DIR", name);
				BUILD_GATE.lock_path = join(ws.dir, "build.lock");
				// Memory for no build, whatever the pod has free: under a limit that
				// leaves less than headroom_bytes, the gate starts a build once
				// small_limit_share of what it leaves is free, and free memory never
				// reaches twice that. reset_gate restores both settings.
				BUILD_GATE.headroom_bytes = 2 ** 60;
				BUILD_GATE.small_limit_share = 2;
				BUILD_GATE.wait_ms = 800;
				BUILD_GATE.poll_ms = 50;
				const result = await run_codegraph(
					["init", ws.root],
					ws.root,
					ws.signal,
				);
				expect({
					exit: result.exit_code,
					memory_refusal: /did not start the init/.test(result.stdout_head),
					built: existsSync(join(ws.root, name, "build-started")),
				}).toEqual({ exit: -1, memory_refusal: true, built: false });
			});

			// Mutation: read CODEGRAPH_SHARED_CONFIG from process.env.
			test.each([
				{ session_config: "none" },
				{ session_config: "another store's" },
			])("given mise sets CODEGRAPH_SHARED_CONFIG and the session has $session_config: should prepare with mise's store", async ({
				session_config,
			}) => {
				const ws = setup();
				ws.shared("not-initialized");
				const store = join(ws.dir, "mise store");
				mkdirSync(store);
				vi.stubEnv(
					"CODEGRAPH_SHARED_CONFIG",
					session_config === "none" ? undefined : join(ws.store, "shared.json"),
				);
				mise_shim(ws.dir, ws.cli, {
					CODEGRAPH_SHARED_CONFIG: join(store, "shared.json"),
				});
				const result = await ws.run();
				expect(result.exit).toBe(0);
				expect(ws.calls().slice(0, 2)).toEqual([
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", store],
				]);
			});
		});

		// Watches the executable the call pinned. Mutation: spawn the PATH entry
		// (the symlink) instead of the pinned real path.
		describe("the pinned CLI", () => {
			/** Points the fixture's CLI link at `first`, which runs `status` first. */
			const relink = (dir: string, cli: string, status: string) => {
				const first = join(dir, "first");
				const second = join(dir, "second");
				node_script(
					second,
					`require('node:fs').writeFileSync(${JSON.stringify(join(dir, "second-ran"))}, '');
console.log('second executable');`,
				);
				node_script(
					first,
					`const fs = require('node:fs');
if (process.argv[2] === 'status') {
${status}
  console.log(JSON.stringify({ initialized: true }));
} else console.log('first executable');`,
				);
				unlinkSync(cli);
				symlinkSync(first, cli);
			};

			test("given the CLI symlink kept during status: should run the action with that executable", async () => {
				const ws = setup();
				relink(ws.dir, ws.cli, "");
				expect(await ws.run()).toEqual({ exit: 0, text: "first executable" });
			});

			test("given the CLI symlink retargeted during status: should run the action with the executable that answered status", async () => {
				const ws = setup();
				const second = join(ws.dir, "second");
				relink(
					ws.dir,
					ws.cli,
					`  fs.unlinkSync(${JSON.stringify(ws.cli)});
  fs.symlinkSync(${JSON.stringify(second)}, ${JSON.stringify(ws.cli)});`,
				);
				expect(await ws.run()).toEqual({ exit: 0, text: "first executable" });
				expect(existsSync(join(ws.dir, "second-ran"))).toBe(false);
			});

			// Mutation: skip the executable identity check before the spawn.
			test("given the CLI's file replaced during status: should refuse the action and run nothing", async () => {
				const ws = setup();
				const first = join(ws.dir, "first");
				relink(
					ws.dir,
					ws.cli,
					`  fs.copyFileSync(${JSON.stringify(join(ws.dir, "second"))}, ${JSON.stringify(`${first}.next`)});
  fs.renameSync(${JSON.stringify(`${first}.next`)}, ${JSON.stringify(first)});`,
				);
				const result = await ws.run();
				expect({
					exit: result.exit,
					names_cli: result.text.includes(first),
					second_ran: existsSync(join(ws.dir, "second-ran")),
					cli_dir: dirname(first) === ws.dir,
				}).toEqual({
					exit: -1,
					names_cli: true,
					second_ran: false,
					cli_dir: true,
				});
			});
		});

		// Watches the identities rechecked before the index worker's spawn.
		// Mutation: skip the recheck before the schema probe; the probe then
		// opens the replacement's database, runs the replaced runtime, or loads
		// the replaced extension.
		describe("the index worker", () => {
			test.each([
				{ replaced: "checkout" },
				{ replaced: "executable" },
				{ replaced: "extension" },
			])("given the $replaced replaced after the call began: should refuse the schema probe and run nothing", async ({
				replaced,
			}) => {
				const dir = mkdtempSync(join(tmpdir(), "codegraph-context-"));
				onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
				const launcher = install_test_cli(join(dir, "bundle"), "", false);
				// The bundle's runtime, which runs the schema probe, notes each run.
				const runtime = join(dir, "bundle", "node");
				const ran = join(dir, "runtime-ran");
				const write_runtime = (path: string, tag: string) =>
					writeFileSync(
						path,
						`#!/bin/sh\necho ${tag} >> '${ran}'\nexec '${process.execPath}' "$@"\n`,
						{ mode: 0o700 },
					);
				unlinkSync(runtime);
				write_runtime(runtime, "first");
				// The guarded extension the probe loads, as the bundle's own file.
				const extension = join(
					dir,
					"bundle",
					"lib",
					"dist",
					"db",
					"codegraph-fts-scorer.so",
				);
				copyFileSync(guarded_extension(), extension);
				vi.stubEnv(
					"PATH",
					`${dirname(launcher)}${delimiter}${process.env.PATH}`,
				);
				vi.stubEnv("CODEGRAPH_DIR", undefined);
				const root = join(dir, "checkout");
				const indexed = (checkout: string) => {
					mkdirSync(join(checkout, ".codegraph"), { recursive: true });
					fixture_db(join(checkout, ".codegraph", "codegraph.db"));
				};
				indexed(root);
				const signal = new AbortController().signal;
				const context = await call_context(
					["init", root],
					root,
					process.env,
					signal,
				);
				if (replaced === "checkout") {
					renameSync(root, `${root}.original`);
					indexed(root);
				} else if (replaced === "executable") {
					write_runtime(`${runtime}.next`, "second");
					renameSync(`${runtime}.next`, runtime);
				} else {
					writeFileSync(`${extension}.next`, "not an extension");
					renameSync(`${extension}.next`, extension);
				}
				const file =
					replaced === "checkout"
						? root
						: realpathSync(replaced === "executable" ? runtime : extension);
				await expect(
					index_initialized(join(root, ".codegraph"), context, signal),
				).rejects.toThrow(
					`${file} is no longer the ${replaced} this call began with`,
				);
				expect(existsSync(ran)).toBe(false);
			});
		});
	},
);
