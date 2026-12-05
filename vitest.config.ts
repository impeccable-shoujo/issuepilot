import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
		// Integration tests shell out to git and npm; under full-suite parallel
		// load a 30s cap made them flaky. Individual fast tests still finish in
		// milliseconds — this cap only bounds the slowest integration cases.
		testTimeout: 120_000,
	},
});
