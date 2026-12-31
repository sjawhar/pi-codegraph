import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inject } from "vitest";

export const guarded_extension = () => inject("guarded_vfs");

export function install_test_cli(
	bundle: string,
	script: string,
	guarded = true,
) {
	const dist = join(bundle, "lib", "dist");
	const launcher = join(bundle, "bin", "codegraph");
	mkdirSync(dirname(launcher), { recursive: true });
	mkdirSync(join(dist, "bin"), { recursive: true });
	mkdirSync(join(dist, "db"), { recursive: true });
	symlinkSync(process.execPath, join(bundle, "node"));
	if (guarded)
		symlinkSync(
			guarded_extension(),
			join(dist, "db", "codegraph-fts-scorer.so"),
		);
	writeFileSync(join(dist, "bin", "codegraph.js"), script);
	writeFileSync(
		launcher,
		`#!/bin/sh
base="$(dirname "$0")/.."
exec "$base/node" "$base/lib/dist/bin/codegraph.js" "$@"
`,
		{ mode: 0o700 },
	);
	return launcher;
}
