import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

const FORK_REV = "7a44847343c899879c9aeee4b290c7c4208ea6c5";
const SOURCE_HASH =
	"73b66379c2b81fbbda72cbe24d08288527728e669f0bbfe3e7264a084389ab7f";
const HEADERS_HASH =
	"1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032";
const FLAGS = [
	"-std=c99",
	"-O2",
	"-ffp-contract=off",
	"-fPIC",
	"-fvisibility=hidden",
	"-Wall",
	"-Wextra",
	"-shared",
	"-Wl,--no-undefined",
];

declare module "vitest" {
	export interface ProvidedContext {
		guarded_vfs: string;
	}
}

function download(url: string, file: string, sha256: string) {
	execFileSync("curl", [
		"-fsSL",
		"--retry",
		"3",
		"--max-time",
		"60",
		"-o",
		file,
		url,
	]);
	if (
		createHash("sha256").update(readFileSync(file)).digest("hex") !== sha256
	) {
		throw new Error(`Unexpected SHA-256 for ${url}`);
	}
}

export function setup(project: TestProject) {
	if (process.platform !== "linux") return;
	const key = createHash("sha256")
		.update(JSON.stringify([SOURCE_HASH, HEADERS_HASH, process.arch, FLAGS]))
		.digest("hex");
	const cache = join(tmpdir(), `pi-codegraph-test-vfs-${process.getuid?.()}`);
	mkdirSync(cache, { recursive: true, mode: 0o700 });
	const extension = join(cache, `${key}.so`);
	if (!existsSync(extension)) {
		const work = mkdtempSync(join(cache, "build-"));
		try {
			const source = join(work, "fts-scorer.c");
			const archive = join(work, "sqlite-amalgamation-3500400.zip");
			download(
				`https://raw.githubusercontent.com/sjawhar/codegraph/${FORK_REV}/src/db/fts-scorer.c`,
				source,
				SOURCE_HASH,
			);
			download(
				"https://www.sqlite.org/2025/sqlite-amalgamation-3500400.zip",
				archive,
				HEADERS_HASH,
			);
			execFileSync("unzip", [
				"-jq",
				archive,
				"*/sqlite3.h",
				"*/sqlite3ext.h",
				"-d",
				work,
			]);
			const build = join(work, "codegraph-fts-scorer.so");
			execFileSync("cc", [...FLAGS, "-I", work, source, "-lm", "-o", build]);
			renameSync(build, extension);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}
	project.provide("guarded_vfs", extension);
}
