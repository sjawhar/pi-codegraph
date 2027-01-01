import {
	mkdirSync,
	readdirSync,
	realpathSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import { call_context } from "./call_context";
import type * as index_target from "./index_target";
import { prepare_index_target } from "./index_target";
import {
	type ProjectDir,
	project_dir,
	project_dir_changed,
} from "./project_dir";
import { run_codegraph } from "./run";
import { BUILD_CLI, edges, fake_cli, reset_gate } from "./test_gate";

// The test moves directories just as the runner has prepared the CLI's
// arguments, before it reads the identity of the directory they name; or, with
// `before`, once the call has read its context and before the runner prepares.
const prepared = vi.hoisted(() => ({
	before: undefined as (() => void) | undefined,
	hook: undefined as (() => void) | undefined,
}));
vi.mock("./index_target", async (actual) => {
	const real = await actual<typeof index_target>();
	return {
		...real,
		prepare_index_target: async (
			...args: Parameters<typeof real.prepare_index_target>
		) => {
			prepared.before?.();
			const target = await real.prepare_index_target(...args);
			prepared.hook?.();
			return target;
		},
	};
});

afterEach(async () => {
	prepared.before = undefined;
	prepared.hook = undefined;
	await reset_gate();
});

/** A linked worktree in `dir`, its git metadata, and a link to it. */
function linked_worktree(dir: string) {
	const worktree = join(dir, "worktree");
	const meta = join(dir, "git-meta");
	const link = join(dir, "link");
	mkdirSync(worktree);
	mkdirSync(meta);
	writeFileSync(join(meta, "commondir"), "../..\n");
	writeFileSync(join(worktree, ".git"), `gitdir: ${meta}\n`);
	symlinkSync(worktree, link);
	return { worktree, link };
}

describe.skipIf(process.platform === "win32")(
	"a linked worktree moved while the runner prepares its init",
	() => {
		// The runner gives the CLI the worktree's physical root. A link re-pointed
		// at the moved worktree keeps the identity of the call's directory, and a
		// new directory at the old path has its own identity from the start.
		for (const swapped of [true, false])
			test(`given a linked worktree named through a link${swapped ? ", moved during preparation, with the link re-pointed and another directory at the old path: should refuse and build in neither" : " (control): should build in the worktree"}`, async () => {
				const dir = fake_cli(BUILD_CLI);
				const { worktree, link } = linked_worktree(dir);
				if (swapped)
					prepared.hook = () => {
						renameSync(worktree, `${worktree}-moved`);
						unlinkSync(link);
						symlinkSync(`${worktree}-moved`, link);
						mkdirSync(worktree);
						writeFileSync(join(worktree, "unrelated.ts"), "");
					};
				const result = await run_codegraph(["init", link], dir);
				if (!swapped) {
					expect(result.exit_code).toBe(0);
					expect(edges(dir).map(({ dir, edge }) => [dir, edge])).toEqual([
						[worktree, "start"],
						[worktree, "end"],
					]);
					return;
				}
				expect(result.exit_code).toBe(-1);
				expect(result.stdout_head).toContain(
					`CodeGraph did not run init: ${link} no longer lies in ${worktree}, the directory the CLI would build in`,
				);
				expect(edges(dir)).toEqual([]);
				expect(readdirSync(worktree)).toEqual(["unrelated.ts"]);
				expect(readdirSync(`${worktree}-moved`)).toEqual([".git"]);
			});
	},
);

// Prints the checkout the CLI's --path names, and its data directory, as the
// kernel resolves them while the CLI runs.
const WHERE_CLI = `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const root = fs.realpathSync(args[args.indexOf('--path') + 1]);
console.log(JSON.stringify({ root, data: path.join(root, process.env.CODEGRAPH_DIR ?? '.codegraph') }));`;

describe.skipIf(process.platform === "win32")(
	"a call's checkout link re-pointed while the runner prepares a query",
	() => {
		// The call reads its checkout's physical root with its context. The link
		// points back before the spawn, so the checkout's identity still matches,
		// and only the runner's own resolution could pick the other worktree.
		for (const repointed of [true, false])
			test(`given a linked worktree with an index named through a link${repointed ? ", re-pointed at another indexed linked worktree after the call read its context and back before the spawn" : " (control)"}: should query the worktree the call began with`, async () => {
				const dir = fake_cli(WHERE_CLI);
				const indexed = (name: string) => {
					const parent = join(dir, name);
					mkdirSync(parent);
					const { worktree, link } = linked_worktree(parent);
					mkdirSync(join(worktree, ".codegraph"));
					writeFileSync(join(worktree, ".codegraph", "codegraph.db"), "");
					return { worktree: realpathSync(worktree), link };
				};
				const first = indexed("first");
				const second = indexed("second");
				const point = (target: string) => {
					unlinkSync(first.link);
					symlinkSync(target, first.link);
				};
				if (repointed) {
					prepared.before = () => point(second.worktree);
					prepared.hook = () => point(first.worktree);
				}
				const result = await run_codegraph(
					["query", "symbol", "--path", first.link],
					dir,
				);
				expect({
					exit: result.exit_code,
					where: JSON.parse(result.stdout_head),
				}).toEqual({
					exit: 0,
					where: {
						root: first.worktree,
						data: join(first.worktree, ".codegraph"),
					},
				});
			});

		// The call's context finds nothing at the link's path, so it records no
		// identity; the runner must resolve the link the call then names.
		test("given a link to a linked worktree with no index, made inside an indexed checkout after the call read its context: should refuse, not query the outer checkout", async () => {
			vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
			const dir = fake_cli(WHERE_CLI);
			const outer = join(dir, "outer");
			mkdirSync(join(outer, ".codegraph"), { recursive: true });
			writeFileSync(join(outer, ".codegraph", "codegraph.db"), "");
			const { worktree } = linked_worktree(dir);
			const link = join(outer, "link");
			prepared.before = () => symlinkSync(worktree, link);
			const result = await run_codegraph(
				["query", "symbol", "--path", link],
				dir,
			);
			expect({
				exit: result.exit_code,
				stdout: result.stdout_head,
			}).toEqual({
				exit: -1,
				stdout: expect.stringContaining(
					`CodeGraph is not initialized in linked worktree ${realpathSync(worktree)}.`,
				),
			});
		});
	},
);

describe.skipIf(process.platform === "win32")(
	"a plain checkout's link re-pointed while the runner selects its index",
	() => {
		// The CLI looks for the index under the path as written. The link points
		// back before the spawn, where the checkout's identity is checked, so the
		// CLI then finds the index of the checkout the call read. The fork honours
		// a pending retirement's marker only on Linux.
		for (const [held, action] of [
			["an index", "sync"],
			["an index", "query"],
			["only a pending retirement's marker", "sync"],
		] as const)
			for (const repointed of [true, false])
				test.skipIf(held !== "an index" && process.platform !== "linux")(
					`given a checkout with ${held}, not a linked worktree, named through a link in a ${action}${repointed ? ", with the link re-pointed at a checkout with no index after the call read its context" : " (control)"}: should select the index directory under the link`,
					async () => {
						vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
						const dir = fake_cli(WHERE_CLI);
						const data = join(dir, "first", ".codegraph");
						mkdirSync(data, { recursive: true });
						if (held === "an index") {
							const db = new DatabaseSync(join(data, "codegraph.db"));
							db.exec("CREATE TABLE nodes(n INTEGER)");
							db.close();
						} else writeFileSync(join(data, "codegraph.db.retirement"), "");
						mkdirSync(join(dir, "second"));
						const link = join(dir, "link");
						symlinkSync(join(dir, "first"), link);
						const args =
							action === "sync"
								? ["sync", link]
								: ["query", "symbol", "--path", link];
						const signal = new AbortController().signal;
						const context = await call_context(args, dir, process.env, signal);
						if (repointed) {
							unlinkSync(link);
							symlinkSync(join(dir, "second"), link);
						}
						const target = await prepare_index_target(args, context, signal);
						expect(target.directory).toBe(join(link, ".codegraph"));
					},
				);
	},
);

// Off Windows a backslash is part of a name, so `..\notes` names a child.
describe.skipIf(process.platform === "win32")(
	"the call's directory in the CLI's directory just before the spawn",
	() => {
		test("given an unchanged linked worktree named through its child ..\\notes: should build in the worktree", async () => {
			const dir = fake_cli(BUILD_CLI);
			const { worktree } = linked_worktree(dir);
			const child = join(worktree, "..\\notes");
			mkdirSync(child);
			const result = await run_codegraph(["init", child], dir);
			expect(result.exit_code).toBe(0);
			expect(edges(dir).map(({ dir, edge }) => [dir, edge])).toEqual([
				[worktree, "start"],
				[worktree, "end"],
			]);
		});

		for (const [label, name, allowed] of [
			["a child named ..\\notes", "..\\notes", true],
			["a child named ..notes", "..notes", true],
			["its parent", "..", false],
		] as const)
			test(`given a call's directory that is ${label} of the CLI's: should ${allowed ? "allow" : "refuse"} the call`, () => {
				const root = join(fake_cli(BUILD_CLI), "root");
				mkdirSync(root);
				const named = join(root, name);
				if (name !== "..") mkdirSync(named);
				const at = (path: string) =>
					project_dir(["init", path], root) as ProjectDir;
				const refusal = project_dir_changed("init", at(named), at(root));
				if (allowed) expect(refusal).toBeUndefined();
				else expect(refusal).toContain(`${named} no longer lies in ${root}`);
			});
	},
);
