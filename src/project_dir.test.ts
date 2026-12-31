import {
	existsSync,
	mkdirSync,
	readdirSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run_codegraph } from "./run";
import {
	BUILD_CLI,
	checkouts,
	edges,
	fake_cli,
	hold_lock,
	lock_free,
	reset_gate,
	within,
} from "./test_gate";

afterEach(reset_gate);

const moved = (path: string) => renameSync(path, `${path}-moved`);

/** Starts `args`, waits until it queues behind a holder of the lock, runs `change`, then frees the lock. */
async function queued_init(
	dir: string,
	args: readonly string[],
	change: (() => void) | undefined,
) {
	const holder = await hold_lock(30, join(dir, "elsewhere"));
	const reports: string[] = [];
	const pending = run_codegraph(args, dir, undefined, (text) =>
		reports.push(text),
	);
	await vi.waitFor(
		() => {
			if (!reports.length) throw new Error("the init has not begun to wait");
		},
		{ timeout: 10_000, interval: 20 },
	);
	change?.();
	holder.kill("SIGKILL");
	const result = await within(
		15_000,
		"the init, once its holder was killed,",
		pending,
	);
	expect(lock_free()).toBe(true);
	return result;
}

// Off Linux the gate takes no lock, so no call queues.
describe.skipIf(process.platform !== "linux")(
	"the directory of an init that waits for the pod's build lock",
	() => {
		// The fake build creates <dir>/.codegraph when it ends, as CodeGraph's init
		// creates the directory it is given.
		for (const [label, change] of [
			["moved away", moved],
			[
				"replaced by a new directory",
				(path: string) => {
					moved(path);
					mkdirSync(path);
				},
			],
			["left in place (control)", undefined],
		] as const)
			test(`given its directory ${label} during the wait: should ${change ? "refuse and create nothing" : "build in it"}`, async () => {
				const dir = fake_cli(BUILD_CLI);
				const [a] = checkouts(dir, "a") as [string];
				const result = await queued_init(
					dir,
					["init", a],
					change && (() => change(a)),
				);
				if (!change) {
					expect(result.exit_code).toBe(0);
					expect(edges(dir).map(({ edge }) => edge)).toEqual(["start", "end"]);
					return;
				}
				expect(result.exit_code).toBe(-1);
				expect(result.stdout_head).toContain(
					`CodeGraph did not run init: ${a} is no longer the directory this init began with`,
				);
				expect(edges(dir)).toEqual([]);
				expect(existsSync(join(a, ".codegraph"))).toBe(false);
				expect(existsSync(a)).toBe(label !== "moved away");
			}, 60_000);

		// The runner gives the CLI a linked worktree's physical root, while the
		// call names it through a link. A link re-pointed at the moved worktree
		// still names the same directory; the physical root names none.
		for (const repointed of [true, false])
			test(`given a linked worktree named through a link${repointed ? " that another process re-points at the moved worktree during the wait: should refuse and create nothing" : " (control): should build in the worktree"}`, async () => {
				const dir = fake_cli(BUILD_CLI);
				const worktree = join(dir, "worktree");
				const meta = join(dir, "git-meta");
				const link = join(dir, "link");
				mkdirSync(worktree);
				mkdirSync(meta);
				writeFileSync(join(meta, "commondir"), "../..\n");
				writeFileSync(join(worktree, ".git"), `gitdir: ${meta}\n`);
				symlinkSync(worktree, link);
				const result = await queued_init(
					dir,
					["init", link],
					repointed
						? () => {
								moved(worktree);
								unlinkSync(link);
								symlinkSync(`${worktree}-moved`, link);
							}
						: undefined,
				);
				if (!repointed) {
					expect(result.exit_code).toBe(0);
					expect(edges(dir).map(({ dir, edge }) => [dir, edge])).toEqual([
						[worktree, "start"],
						[worktree, "end"],
					]);
					return;
				}
				expect(result.exit_code).toBe(-1);
				expect(result.stdout_head).toContain(
					`CodeGraph did not run init: ${worktree} is no longer the directory this init began with`,
				);
				expect(edges(dir)).toEqual([]);
				expect(existsSync(worktree)).toBe(false);
				expect(readdirSync(`${worktree}-moved`).sort()).toEqual([".git"]);
			}, 60_000);
	},
);

test("given a path that is no directory when the call begins: should refuse and create nothing", async () => {
	const dir = fake_cli(BUILD_CLI);
	const missing = join(dir, "missing");
	const file = join(dir, "file");
	writeFileSync(file, "");
	for (const [action, path] of [
		["init", missing],
		["index", file],
	] as const) {
		const result = await run_codegraph([action, path], dir);
		expect(result.stdout_head).toBe(
			`CodeGraph did not run ${action}: ${path} is not an existing directory.`,
		);
	}
	expect(existsSync(missing)).toBe(false);
	expect(edges(dir)).toEqual([]);
});
