/**
 * The pod's build gate on the shared path: an overlay init on a shared base
 * is not a full build, and every other init or index still passes the gate.
 */

import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { GENERATION, setup } from "../test/shared_index_fixture";
import { BUILD_GATE } from "./build_gate";
import { run_codegraph } from "./run";
import { hold_lock, reset_gate } from "./test_gate";

afterEach(reset_gate);

describe.skipIf(process.platform !== "linux")(
	"the build gate on the shared path",
	() => {
		test.each([
			{
				label: "another full build holding the pod's build lock",
				arrange: async () => {
					await hold_lock(60);
				},
			},
			{
				label: "less free memory than one full build needs",
				arrange: async () => {
					BUILD_GATE.poll_ms = 100;
					BUILD_GATE.headroom_bytes = 2 ** 60;
				},
			},
		])("given a shared checkout with no overlay and $label: should prepare and initialize its overlay on the base", async ({
			arrange,
		}) => {
			const ws = setup();
			ws.shared("not-initialized");
			BUILD_GATE.wait_ms = 2000;
			await arrange();
			expect({
				result: await ws.run({ action: "init" }),
				calls: ws.calls(),
			}).toEqual({
				result: { text: "Overlay initialized", exit: 0 },
				calls: [
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
					["init", ws.root, "--base", GENERATION],
				],
			});
		});

		// Without --base, the CLI builds a checkout in full if it is no longer
		// listed when the CLI reads the list.
		test.each([
			"init",
			"index",
		])("given a ready shared checkout and another full build holding the pod's build lock: should refuse its %s for the lock", async (action) => {
			const ws = setup();
			ws.shared("ready", GENERATION);
			BUILD_GATE.wait_ms = 2000;
			await hold_lock(60);
			const result = await ws.run({ action });
			expect({
				refused: result.text.startsWith(
					`CodeGraph did not start the ${action}: another full build held the pod's build lock`,
				),
				calls: ws.calls(),
			}).toEqual({
				refused: true,
				calls: [["status", ws.root, "--json"]],
			});
		});
	},
);

describe.skipIf(process.platform === "win32")(
	"the runner's directory check on the shared path",
	() => {
		test.each([
			"init",
			"index",
		])("given a shared configuration and a missing directory to %s: should refuse the call before any command runs", async (action) => {
			const ws = setup();
			const missing = join(ws.dir, "missing");
			expect({
				result: await run_codegraph([action, missing], ws.dir, ws.signal),
				calls: ws.calls(),
			}).toEqual({
				result: {
					stdout_head: `CodeGraph did not run ${action}: ${missing} is not an existing directory.`,
					stderr: "",
					exit_code: -1,
					temp_file_path: "",
				},
				calls: [],
			});
		});
	},
);
