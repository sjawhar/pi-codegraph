import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts"],
		globalSetup: ["./test/guarded_vfs_setup.ts"],
		setupFiles: ["./test/setup.ts", "src/test_setup.ts"],
		// Rows that start git and fake CLIs spend seconds in process spawns on a
		// loaded machine; a deadline is there to stop a hang, not to time them.
		testTimeout: 30_000,
	},
});
