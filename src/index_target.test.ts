import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	index_initialized,
	prepare_index_target,
	remove_index_alias,
} from "./index_target";
import { fixture_db, fixture_linked_checkout } from "./test_fixtures";

let fixture: string | undefined;
afterEach(() => {
	vi.unstubAllEnvs();
	if (fixture !== undefined) {
		rmSync(fixture, { recursive: true, force: true });
		fixture = undefined;
	}
});

const make_dir = () => {
	fixture = realpathSync(mkdtempSync(join(tmpdir(), "codegraph-target-")));
	vi.stubEnv("CODEGRAPH_DIR", undefined);
	vi.stubEnv("TMPDIR", fixture);
	return fixture;
};

/** A 4096-byte file that starts with `head`, zero-padded. */
const padded = (path: string, head: string) => {
	const bytes = Buffer.alloc(4096);
	bytes.write(head);
	writeFileSync(path, bytes);
};

const CONTAINER = "codegraph.db.cgcow-0123456789abcdef0123456789abcdef";

/**
 * An index directory in cgcow's cow mode: the pointer at `codegraph.db`, the
 * container it names beside it, the size mirror, and a hard link to the base.
 */
const cow_index = (directory: string, base: string) => {
	mkdirSync(directory, { recursive: true });
	padded(
		join(directory, "codegraph.db"),
		`CGCOW-POINTER-1\n${CONTAINER}\n${CONTAINER.slice(-32)}\n`,
	);
	padded(join(directory, CONTAINER), "CGCOW-CONTAINER1");
	writeFileSync(join(directory, "codegraph.db-wal"), "");
	linkSync(base, join(directory, `${CONTAINER}.base`));
};

describe("index_initialized()", () => {
	test("given a cgcow pointer in place of the database: should count the directory as initialized", async () => {
		const directory = join(make_dir(), ".codegraph");
		mkdirSync(directory);
		padded(join(directory, "codegraph.db"), "CGCOW-POINTER-1\n");
		expect(
			await index_initialized(directory, new AbortController().signal),
		).toBe(true);
	});

	test("given a file that is neither SQLite nor a cgcow pointer: should not count the directory as initialized", async () => {
		const directory = join(make_dir(), ".codegraph");
		mkdirSync(directory);
		padded(join(directory, "codegraph.db"), "CGCOW-POINTER-2\n");
		expect(
			await index_initialized(directory, new AbortController().signal),
		).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")(
	"prepare_index_target() in a linked worktree",
	() => {
		test("given a cow index with a hard-linked base beside a nested non-index: should select the cow index", async () => {
			const dir = make_dir();
			const linked = fixture_linked_checkout(dir);
			const base = join(dir, "store-base.db");
			fixture_db(base);
			cow_index(join(linked, ".codegraph"), base);
			const nested = join(linked, "sub");
			mkdirSync(join(nested, ".codegraph"), { recursive: true });
			padded(join(nested, ".codegraph", "codegraph.db"), "not an index");
			const target = await prepare_index_target(
				["sync", nested],
				dir,
				new AbortController().signal,
			);
			if (target.alias) await remove_index_alias(target.alias);
			expect(target.directory).toBe(join(linked, ".codegraph"));
		});

		test.each([
			{ part: "container", link: "hard", file: CONTAINER, share: linkSync },
			{
				part: "container",
				link: "symbolic",
				file: CONTAINER,
				share: symlinkSync,
			},
			{
				part: "container log",
				link: "symbolic",
				file: `${CONTAINER}-wal`,
				share: symlinkSync,
			},
		])("given a cow index whose $part is a $link link to another checkout's: should refuse it as a non-local file", async ({
			file,
			share,
		}) => {
			const dir = make_dir();
			const linked = fixture_linked_checkout(dir);
			const base = join(dir, "store-base.db");
			fixture_db(base);
			const index = join(linked, ".codegraph");
			cow_index(index, base);
			const other = join(dir, "other-checkout");
			mkdirSync(other);
			padded(join(other, file), "CGCOW-CONTAINER1");
			rmSync(join(index, file), { force: true });
			share(join(other, file), join(index, file));
			await expect(
				prepare_index_target(
					["sync", linked],
					dir,
					new AbortController().signal,
				),
			).rejects.toThrow(`non-local file: ${join(index, file)}.`);
		});
	},
);
