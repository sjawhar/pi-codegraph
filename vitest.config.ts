import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts"],
		globalSetup: ["./test/guarded_vfs_setup.ts"],
		setupFiles: ["./test/setup.ts"],
	},
});
