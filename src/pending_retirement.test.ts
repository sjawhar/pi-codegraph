import {
	linkSync,
	lstatSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { setup } from "../test/shared_index_fixture";
import { retained_by_retirement } from "./pending_retirement";

afterEach(() => vi.unstubAllEnvs());

describe("retained_by_retirement()", () => {
	test("given a local link removed after the file was inspected: should use the current link count", async () => {
		const { root } = setup();
		const file = "codegraph.db";
		const db = join(root, file);
		const retained = join(root, "backup");
		writeFileSync(db, "fixture");
		linkSync(db, retained);
		const before = lstatSync(db);
		expect(before.nlink).toBe(2);
		unlinkSync(retained);
		const current = lstatSync(db);
		expect(current).toMatchObject({ ino: before.ino, nlink: 1 });
		expect(await retained_by_retirement(root, file, before)).toBe(true);
	});

	test("given another inode replaces the file: should refuse the stale inspection", async () => {
		const { root } = setup();
		const file = "codegraph.db";
		const db = join(root, file);
		const retained = join(root, "backup");
		const replacement = join(root, "replacement");
		writeFileSync(db, "fixture");
		linkSync(db, retained);
		const before = lstatSync(db);
		writeFileSync(replacement, "different fixture");
		renameSync(replacement, db);
		expect(lstatSync(db).ino).not.toBe(before.ino);
		expect(await retained_by_retirement(root, file, before)).toBe(false);
	});
});
