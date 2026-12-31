import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { BUILD_GATE } from "./build_gate";

// Tests never queue behind, or block, a real build on this machine, and do
// not wait for memory they do not use. Gate tests set their own values.
const scratch = mkdtempSync(join(tmpdir(), "codegraph-gate-"));
BUILD_GATE.lock_path = join(scratch, "full-build.lock");
BUILD_GATE.headroom_bytes = 0;
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
