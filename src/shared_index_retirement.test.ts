import { linkSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	ANSWER,
	GENERATION,
	linked_checkout,
	OVERLAY,
	retirement_marker,
	setup,
} from "../test/shared_index_fixture";
import { call_context } from "./call_context";
import { prepare_index_target } from "./index_target";
import { run_codegraph } from "./run";

afterEach(() => {
	vi.unstubAllEnvs();
});

// The worktree index's isolated root: a temporary link to the checkout.
const ALIAS = expect.stringMatching(
	/pi-codegraph-root-[^/]+\/nested checkout$/,
);

const RETIRING = "retained-database";

// The legacy files a retirement keeps, with the extra links, and its marker
// unless the retirement has not published it yet or was cancelled.
function retirement_links(
	root: string,
	links: Record<string, string[]>,
	marker = true,
) {
	const index = join(root, ".codegraph");
	if (marker) retirement_marker(root);
	else mkdirSync(index);
	for (const [file, names] of Object.entries(links)) {
		writeFileSync(join(index, file), `fixture ${file}`);
		for (const name of names)
			linkSync(join(index, file), isAbsolute(name) ? name : join(index, name));
	}
	return index;
}

function unlisted_worktree() {
	const ws = setup();
	linked_checkout(ws.dir, ws.root);
	vi.stubEnv("CODEGRAPH_SHARED_CONFIG", undefined);
	return ws;
}

// The fork honours the retirement marker only on Linux.
describe.skipIf(process.platform !== "linux")(
	"CodeGraph tool execution",
	() => {
		test.each([
			{ state: "a pending retirement", links: [], marker: true },
			{
				state: "a pending retirement's database recovery link",
				links: [RETIRING],
				marker: true,
			},
			{
				state: "a database recovery link and no retirement marker",
				links: [RETIRING],
				marker: false,
			},
		])("given a ready overlay in a linked checkout whose index directory holds $state: should answer from the overlay", async ({
			links,
			marker,
		}) => {
			const ws = setup();
			linked_checkout(ws.dir, ws.root);
			ws.shared("ready", GENERATION);
			const index = retirement_links(
				ws.root,
				{ "codegraph.db": links },
				marker,
			);
			writeFileSync(join(index, OVERLAY), "fixture overlay");
			expect(await ws.run()).toEqual({ exit: 0, text: ANSWER });
		});

		test.each<{ recovery: string; links: Record<string, string[]> }>([
			{
				recovery: "the database's recovery link",
				links: { "codegraph.db": [RETIRING] },
			},
			{
				recovery: "recovery links for the database, its log and shared memory",
				links: {
					"codegraph.db": [RETIRING],
					"codegraph.db-wal": [`${RETIRING}-wal`],
					"codegraph.db-shm": [`${RETIRING}-shm`],
				},
			},
			{
				recovery: "a rollback's staged database",
				links: { "codegraph.db": [RETIRING, "staged-database"] },
			},
		])("given an unlisted linked worktree whose pending retirement keeps $recovery: should return the CLI's retirement diagnostic", async ({
			links,
		}) => {
			const ws = unlisted_worktree();
			const index = retirement_links(realpathSync(ws.root), links);
			const result = await run_codegraph(
				["query", "symbol"],
				ws.root,
				ws.signal,
			);
			expect({ result, calls: ws.calls() }).toEqual({
				result: {
					stdout_head: "",
					stderr: `✗ Search failed: Legacy CodeGraph database state is unknown at ${join(index, "codegraph.db")}: retirement rollback is incomplete\n`,
					exit_code: 1,
					temp_file_path: expect.any(String),
				},
				calls: [["query", "symbol", "--path", ALIAS]],
			});
		});

		test.each([
			{
				place: "a file outside the index directory",
				links: (dir: string) => [RETIRING, join(dir, "outside.db")],
				decoy: false,
				marker: true,
			},
			{
				place: "a file outside the index directory, with no retirement marker",
				links: (dir: string) => [RETIRING, join(dir, "outside.db")],
				decoy: false,
				marker: false,
			},
			{
				place: "an ancestor's index database",
				links: (dir: string) => [
					RETIRING,
					join(dir, ".codegraph", "codegraph.db"),
				],
				decoy: false,
				marker: true,
			},
			{
				place: "an ancestor's index under the recovery name",
				links: (dir: string) => [RETIRING, join(dir, ".codegraph", RETIRING)],
				decoy: false,
				marker: true,
			},
			{
				place: "a file outside while another file has the recovery name",
				links: (dir: string) => [join(dir, "outside.db")],
				decoy: true,
				marker: true,
			},
		])("given an unlisted linked worktree whose retained database is also linked to $place: should refuse it as non-local", async ({
			links,
			decoy,
			marker,
		}) => {
			const ws = unlisted_worktree();
			mkdirSync(join(ws.dir, ".codegraph"));
			const index = retirement_links(
				realpathSync(ws.root),
				{ "codegraph.db": links(ws.dir) },
				marker,
			);
			if (decoy) writeFileSync(join(index, RETIRING), "another file");
			const result = await run_codegraph(
				["query", "symbol"],
				ws.root,
				ws.signal,
			);
			expect({ result, calls: ws.calls() }).toEqual({
				result: {
					stdout_head: `Error: CodeGraph worktree index has a non-local file: ${join(index, "codegraph.db")}.`,
					stderr: "",
					exit_code: -1,
					temp_file_path: "",
				},
				calls: [],
			});
		});

		// The retirement tool links the files before it publishes the marker, and a
		// cancelled removal keeps the link: only CodeGraph knows whether it needs the
		// database.
		test("given an unlisted linked worktree whose database has its recovery link and no retirement marker: should return the CLI's own result", async () => {
			const ws = unlisted_worktree();
			retirement_links(
				realpathSync(ws.root),
				{ "codegraph.db": [RETIRING] },
				false,
			);
			const result = await run_codegraph(
				["query", "symbol"],
				ws.root,
				ws.signal,
			);
			expect({ result, calls: ws.calls() }).toEqual({
				result: {
					stdout_head: `${ANSWER}\n`,
					stderr: "",
					exit_code: 0,
					temp_file_path: expect.any(String),
				},
				calls: [["query", "symbol", "--path", ALIAS]],
			});
		});
	},
);

describe.skipIf(process.platform === "win32")("prepare_index_target()", () => {
	test.each([
		"darwin",
		"win32",
	])("given a linked worktree whose only index directory holds a retirement marker on %s: should report that CodeGraph is not initialized", async (platform) => {
		const ws = unlisted_worktree();
		const root = realpathSync(ws.root);
		retirement_marker(root);
		const args = ["query", "symbol"];
		const context = await call_context(args, ws.root, process.env, ws.signal);
		const original = process.platform;
		Object.defineProperty(process, "platform", { value: platform });
		try {
			await expect(
				prepare_index_target(args, context, ws.signal),
			).rejects.toThrow(
				`CodeGraph is not initialized in linked worktree ${root}.`,
			);
		} finally {
			Object.defineProperty(process, "platform", { value: original });
		}
	});
});
