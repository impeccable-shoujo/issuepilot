import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("cli entry", () => {
	it("maps npm start and the bin field to the CLI entry point", async () => {
		const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
			scripts: Record<string, string>;
			bin: Record<string, string>;
		};
		expect(pkg.scripts.start).toBe("node src/cli.ts");
		expect(pkg.bin.issuepilot).toBe("src/cli.ts");
	});

	it("carries a shebang so the bin entry is executable on unix", async () => {
		const entry = await readFile(join(root, "src", "cli.ts"), "utf8");
		expect(entry.startsWith("#!/usr/bin/env node")).toBe(true);
	});

	// Spawning `node src/cli.ts` loads the whole worker graph (pi SDK); under
	// full-suite parallel load the cold start can far exceed the global 30s.
	it("is directly runnable and prints usage on --help", async () => {
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			// Usage goes to stderr; exit code 0 for --help.
			const _child = execFile("node", ["src/cli.ts", "--help"], { cwd: root, windowsHide: true }, (error, _stdout, stderr) => {
				resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
			});
		});
		expect(code).toBe(0);
		expect(stderr).toContain("Usage:");
		expect(stderr).toContain("issuepilot run owner/repo#42");
	}, 120_000);

	// Spawning `node src/cli.ts` loads the whole worker graph (pi SDK); under
	// full-suite parallel load the cold start can far exceed the global 30s.
	it("rejects unknown flags with a nonzero exit code", async () => {
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			const _child = execFile("node", ["src/cli.ts", "run", "owner/repo#42", "--bogus"], { cwd: root, windowsHide: true }, (error, _stdout, stderr) => {
				resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
			});
		});
		expect(code).toBe(1);
		expect(stderr).toContain("unknown flag: --bogus");
	}, 120_000);

	it("refuses a run without a container image unless host execution is opted in", async () => {
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			const env = { ...process.env, ISSUEPILOT_EXEC_IMAGE: "", ISSUEPILOT_ALLOW_HOST_EXEC: "" };
			const _child = execFile("node", ["src/cli.ts", "run", "owner/repo#42"], { cwd: root, env, windowsHide: true }, (error, _stdout, stderr) => {
				resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
			});
		});
		expect(code).toBe(1);
		expect(stderr).toContain("ISSUEPILOT_EXEC_IMAGE is required");
	}, 120_000);
});
