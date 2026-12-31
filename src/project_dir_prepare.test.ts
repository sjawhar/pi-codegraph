import {
	mkdirSync,
	readdirSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type * as index_target from "./index_target";
import {
	type ProjectDir,
	project_dir,
	project_dir_changed,
} from "./project_dir";
import { run_codegraph } from "./run";
import { BUILD_CLI, edges, fake_cli, reset_gate } from "./test_gate";

// The test moves directories just as the runner has prepared the CLI's
// arguments, before it reads the identity of the directory they name.
const prepared = vi.hoisted(() => ({
	hook: undefined as (() => void) | undefined,
}));
vi.mock("./index_target", async (actual) => {
	const real = await actual<typeof index_target>();
	return {
		...real,
		prepare_index_target: async (
			...args: Parameters<typeof real.prepare_index_target>
		) => {
			const target = await real.prepare_index_target(...args);
			prepared.hook?.();
			return target;
		},
	};
});

afterEach(async () => {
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
