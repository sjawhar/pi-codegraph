import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

// A retirement that has not finished or rolled back leaves this beside the database.
const RETIREMENT_MARKER = "codegraph.db.retirement";

async function entry_at(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		return undefined;
	}
}

// The fork honours the marker only on Linux, where retirement runs.
export async function retirement_pending(directory: string) {
	return (
		process.platform === "linux" &&
		(await entry_at(join(directory, RETIREMENT_MARKER))) !== undefined
	);
}

// Every hard link must be in this directory. The CLI decides whether the
// database can still be opened while retirement is pending.
export async function retained_by_retirement(
	directory: string,
	file: string,
	entry: Stats,
) {
	const path = join(directory, file);
	const same_inode = (candidate: Stats | undefined): candidate is Stats =>
		candidate?.isFile() === true &&
		candidate.dev === entry.dev &&
		candidate.ino === entry.ino;
	let before = entry;
	for (let attempt = 0; attempt < 3; attempt++) {
		let links = 0;
		for (const name of await readdir(directory).catch((error) => {
			if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
			throw error;
		})) {
			if (same_inode(await entry_at(join(directory, name)))) links++;
		}
		const current = await entry_at(path);
		if (!same_inode(current)) return false;
		if (current.nlink === before.nlink && current.ctimeMs === before.ctimeMs)
			return links === current.nlink;
		before = current;
	}
	return false;
}
