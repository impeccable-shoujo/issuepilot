import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { RunConfig } from "../src/config.ts";
import { createServeServer, type ServeHandle } from "../src/serve.ts";

const SECRET = "hook-secret";
const SERVE = {
	port: 0,
	secret: SECRET,
	triggerLabel: "issuepilot",
	execImage: "node:24-slim",
	allowHostExec: false,
	allowedRepos: undefined,
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((resolveIt) => {
		resolve = resolveIt;
	});
	return { promise, resolve };
}

function issuePayload(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		action: "labeled",
		label: { name: "issuepilot" },
		issue: { number: 42, state: "open" },
		repository: { full_name: "owner/repo" },
		...overrides,
	});
}

function sign(body: string): string {
	return `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;
}

function triggerHeaders(body: string, delivery = "delivery-1"): Record<string, string> {
	return { "x-github-event": "issues", "x-hub-signature-256": sign(body), "x-github-delivery": delivery };
}

async function listen(handle: ServeHandle): Promise<number> {
	await new Promise<void>((resolve) => handle.server.listen(0, () => resolve()));
	return (handle.server.address() as AddressInfo).port;
}

async function post(port: number, path: string, body: string, headers: Record<string, string>): Promise<{ status: number; json: unknown }> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers, body });
	return { status: response.status, json: (await response.json()) as unknown };
}

describe("webhook server", () => {
	it("queues a run for a signed labeled-issue delivery and reports the queued key", async () => {
		const started = deferred();
		const finished = deferred();
		const calls: RunConfig[] = [];
		const handle = createServeServer(SERVE, {
			runIssue: async (config) => {
				calls.push(config);
				started.resolve();
				await finished.promise;
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const body = issuePayload();
		const result = await post(port, "/webhook", body, triggerHeaders(body));
		expect(result).toEqual({ status: 202, json: { status: "queued", key: "owner/repo#42" } });
		await started.promise;
		expect(calls).toHaveLength(1);
		expect(calls[0]?.repo).toBe("owner/repo");
		expect(calls[0]?.issue).toBe(42);
		expect(calls[0]?.execImage).toBe("node:24-slim");
		finished.resolve();
		await handle.queue.idle();
		handle.server.close();
	});

	it("passes the host-exec opt-in to each run without an exec image", async () => {
		const started = deferred();
		const finished = deferred();
		const calls: RunConfig[] = [];
		const handle = createServeServer(
			{ ...SERVE, execImage: undefined, allowHostExec: true },
			{
				runIssue: async (config) => {
					calls.push(config);
					started.resolve();
					await finished.promise;
				},
				log: () => {},
			},
		);
		const port = await new Promise<number>((resolve) => handle.server.listen(0, "127.0.0.1", () => resolve((handle.server.address() as AddressInfo).port)));
		const body = issuePayload();
		await post(port, "/webhook", body, triggerHeaders(body));
		await started.promise;
		expect(calls[0]?.execImage).toBeUndefined();
		expect(calls[0]?.allowHostExec).toBe(true);
		finished.resolve();
		await handle.queue.idle();
		handle.server.close();
	});

	it("deduplicates a trigger while the same issue is queued or running", async () => {
		const started = deferred();
		const finished = deferred();
		const handle = createServeServer(SERVE, {
			runIssue: async () => {
				started.resolve();
				await finished.promise;
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const body = issuePayload();
		await post(port, "/webhook", body, triggerHeaders(body, "delivery-first"));
		await started.promise;
		const duplicate = await post(port, "/webhook", body, triggerHeaders(body, "delivery-second"));
		expect(duplicate).toEqual({ status: 200, json: { status: "duplicate", key: "owner/repo#42" } });
		finished.resolve();
		await handle.queue.idle();
		handle.server.close();
	});

	it("rejects an invalid signature without running anything", async () => {
		const handle = createServeServer(SERVE, {
			runIssue: async () => {
				throw new Error("must not run");
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const result = await post(port, "/webhook", issuePayload(), {
			"x-github-event": "issues",
			"x-hub-signature-256": "sha256=deadbeef",
		});
		expect(result.status).toBe(401);
		await handle.queue.idle();
		handle.server.close();
	});

	it("ignores signed deliveries that do not match the trigger shape", async () => {
		const handle = createServeServer(SERVE, {
			runIssue: async () => {
				throw new Error("must not run");
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const body = issuePayload({ label: { name: "bug" } });
		const result = await post(port, "/webhook", body, triggerHeaders(body));
		expect(result.status).toBe(200);
		expect(result.json).toMatchObject({ status: "ignored" });
		await handle.queue.idle();
		handle.server.close();
	});

	it("reports the active run count on /healthz", async () => {
		const started = deferred();
		const finished = deferred();
		const handle = createServeServer(SERVE, {
			runIssue: async () => {
				started.resolve();
				await finished.promise;
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const body = issuePayload();
		await post(port, "/webhook", body, triggerHeaders(body));
		await started.promise;
		const health = await fetch(`http://127.0.0.1:${port}/healthz`);
		expect(health.status).toBe(200);
		expect((await health.json()) as unknown).toEqual({ status: "ok", active: 1 });
		finished.resolve();
		await handle.queue.idle();
		handle.server.close();
	});

	it("retains startup credentials for every sequential delivery", async () => {
		const previousToken = process.env.GITHUB_TOKEN;
		const previousKey = process.env.ISSUEPILOT_API_KEY;
		process.env.GITHUB_TOKEN = "serve-token";
		process.env.ISSUEPILOT_API_KEY = "serve-key";
		const configs: RunConfig[] = [];
		const handle = createServeServer(SERVE, {
			runIssue: async (config) => {
				configs.push(config);
			},
			log: () => undefined,
		});
		// The environment may no longer hold credentials when the second
		// delivery arrives; each run must still see the startup snapshot.
		delete process.env.GITHUB_TOKEN;
		delete process.env.ISSUEPILOT_API_KEY;
		try {
			const port = await listen(handle);
			const body = issuePayload();
			expect((await post(port, "/webhook", body, triggerHeaders(body, "delivery-a"))).status).toBe(202);
			await handle.queue.idle();
			expect((await post(port, "/webhook", body, triggerHeaders(body, "delivery-b"))).status).toBe(202);
			await handle.queue.idle();
			expect(configs).toHaveLength(2);
			for (const config of configs) {
				expect(config.repo).toBe("owner/repo");
				expect(config.issue).toBe(42);
				expect(config.githubToken).toBe("serve-token");
				expect(config.apiKey).toBe("serve-key");
			}
		} finally {
			handle.server.close();
			if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
			else process.env.GITHUB_TOKEN = previousToken;
			if (previousKey === undefined) delete process.env.ISSUEPILOT_API_KEY;
			else process.env.ISSUEPILOT_API_KEY = previousKey;
		}
	});

	it("ignores a redelivery of the same delivery ID after the run finished", async () => {
		const runs: RunConfig[] = [];
		const handle = createServeServer(SERVE, {
			runIssue: async (config) => {
				runs.push(config);
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const body = issuePayload();
		const headers = triggerHeaders(body, "delivery-redelivery");
		try {
			expect((await post(port, "/webhook", body, headers)).status).toBe(202);
			await handle.queue.idle();
			const repeated = await post(port, "/webhook", body, headers);
			expect(repeated).toEqual({ status: 200, json: { status: "duplicate", delivery: "delivery-redelivery" } });
			expect(runs).toHaveLength(1);
		} finally {
			handle.server.close();
		}
	});

	it("rejects a signed trigger without a delivery ID", async () => {
		const handle = createServeServer(SERVE, {
			runIssue: async () => {
				throw new Error("must not run");
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const body = issuePayload();
		const result = await post(port, "/webhook", body, {
			"x-github-event": "issues",
			"x-hub-signature-256": sign(body),
		});
		expect(result).toEqual({ status: 400, json: { error: "missing x-github-delivery header" } });
		handle.server.close();
	});

	it("ignores a signed trigger from a repository outside the allowlist", async () => {
		const handle = createServeServer(
			{ ...SERVE, allowedRepos: ["trusted/repo"] },
			{
				runIssue: async () => {
					throw new Error("must not run");
				},
				log: () => undefined,
			},
		);
		const port = await listen(handle);
		const body = issuePayload();
		const result = await post(port, "/webhook", body, triggerHeaders(body, "delivery-untrusted"));
		expect(result).toEqual({
			status: 200,
			json: { status: "ignored", reason: "repository owner/repo is not allowed" },
		});
		handle.server.close();
	});

	it("healthz reports a count, not repository or issue keys", async () => {
		const handle = createServeServer(SERVE, {
			runIssue: async () => {
				throw new Error("must not run");
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const response = await fetch(`http://127.0.0.1:${port}/healthz`);
		expect(await response.json()).toEqual({ status: "ok", active: 0 });
		handle.server.close();
	});

	it("refuses oversized payloads with 413", async () => {
		const handle = createServeServer(SERVE, {
			runIssue: async () => {
				throw new Error("must not run");
			},
			log: () => undefined,
		});
		const port = await listen(handle);
		const result = await post(port, "/webhook", issuePayload({ pad: "x".repeat(1024 * 1024 + 16) }), {});
		expect(result.status).toBe(413);
		handle.server.close();
	});
});
