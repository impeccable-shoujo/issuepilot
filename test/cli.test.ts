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
		expect(stderr).toContain("issuepilot replay <run-id>");
	}, 120_000);

	// Spawning `node src/cli.ts` loads the whole worker graph (pi SDK); under
	// full-suite parallel load the cold start can far exceed the global 30s.
	it("rejects malformed run ids with a nonzero exit code", async () => {
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			const _child = execFile("node", ["src/cli.ts", "replay", "a..b"], { cwd: root, windowsHide: true }, (error, _stdout, stderr) => {
				resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
			});
		});
		expect(code).toBe(1);
		expect(stderr).toContain("invalid run id");
	}, 120_000);

	it("refuses to replay a record without a recorded base commit", async () => {
		const { mkdtemp, writeFile } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const runsDir = await mkdtemp(join(tmpdir(), "issuepilot-cli-replay-"));
		await writeFile(
			join(runsDir, "20261201-000000-issue1-nobase.json"),
			// schemaVersion skips the legacy migration, which requires a full record.
			JSON.stringify({ schemaVersion: 1, id: "20261201-000000-issue1-nobase", repo: "owner/repo", issue: 1, status: "failed" }),
			"utf8",
		);
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			const env = { ...process.env, ISSUEPILOT_RUNS_DIR: runsDir };
			const _child = execFile("node", ["src/cli.ts", "replay", "20261201-000000-issue1-nobase"], { cwd: root, env, windowsHide: true }, (error, _stdout, stderr) => {
				resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
			});
		});
		expect(code).toBe(1);
		expect(stderr).toContain("no recorded baseCommit");
	}, 120_000);

	it("does not treat run value-flag values as positional arguments", async () => {
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			const _child = execFile(
				"node",
				[
					"src/cli.ts",
					"run",
					"not-an-issue",
					"--model",
					"provider/model",
					"--budget-usd",
					"0.1",
					"--timeout-minutes",
					"5",
					"--exec-image",
					"node:24-slim",
				],
				{ cwd: root, windowsHide: true },
				(error, _stdout, stderr) => {
					resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
				},
			);
		});
		expect(code).toBe(1);
		expect(stderr).toContain("invalid issue reference");
		expect(stderr).not.toContain("expected exactly one issue reference");
	}, 120_000);

	it("does not treat replay value-flag values as positional arguments", async () => {
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			const _child = execFile(
				"node",
				[
					"src/cli.ts",
					"replay",
					"a..b",
					"--model",
					"provider/model",
					"--budget-usd",
					"0.1",
					"--timeout-minutes",
					"5",
					"--exec-image",
					"node:24-slim",
				],
				{ cwd: root, windowsHide: true },
				(error, _stdout, stderr) => {
					resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
				},
			);
		});
		expect(code).toBe(1);
		expect(stderr).toContain("invalid run id");
		expect(stderr).not.toContain("expected exactly one run id");
	}, 120_000);

	it("reports a missing run record with a nonzero exit code", async () => {
		const { mkdtemp } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const runsDir = await mkdtemp(join(tmpdir(), "issuepilot-cli-replay-"));
		const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
			const env = { ...process.env, ISSUEPILOT_RUNS_DIR: runsDir };
			const _child = execFile("node", ["src/cli.ts", "replay", "20261201-000000-issue1-none"], { cwd: root, env, windowsHide: true }, (error, _stdout, stderr) => {
				resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stderr });
			});
		});
		expect(code).toBe(1);
		expect(stderr).toContain("no run record");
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
