/** Where a CLI's output goes: a temp file for all of it, a bounded head in memory. */

import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { IndexAlias } from "./index_target";

/**
 * Maximum in-memory head bytes (~3x SDK truncation limit of 50KB).
 * The full output is always captured to the temp file.
 */
export const MAX_HEAD_BYTES = 150_000;

/** Bytes of randomness for temp-file name uniqueness. */
const RANDOM_BYTES_LENGTH = 4;

/** A new temp-file path for the full output of one `action`. */
export const temp_output_path = (action: string): string =>
	join(
		tmpdir(),
		`codegraph-${action}-${Date.now()}-${randomBytes(RANDOM_BYTES_LENGTH).toString("hex")}.txt`,
	);

// Keep just the suffix that could begin an alias split across two stream chunks.
export function output_text(alias: IndexAlias | undefined) {
	const decoder = new StringDecoder("utf8");
	let prefix = "";
	return (chunk?: Buffer): string => {
		if (!alias) return chunk?.toString("utf8") ?? "";
		const text = prefix + (chunk ? decoder.write(chunk) : decoder.end());
		let keep = chunk ? Math.min(text.length, alias.temporary.length - 1) : 0;
		while (keep > 0 && !text.endsWith(alias.temporary.slice(0, keep))) keep--;
		const boundary = text.length - keep;
		prefix = text.slice(boundary);
		return text.slice(0, boundary).replaceAll(alias.temporary, alias.root);
	};
}

/**
 * Appends `chunk` to `accum` without exceeding `max_bytes`.
 */
export const append_bounded = (
	accum: string,
	chunk: string,
	max_bytes: number,
): string => {
	const combined = accum + chunk;
	if (combined.length <= max_bytes) {
		return combined;
	}
	return combined.slice(0, max_bytes);
};
