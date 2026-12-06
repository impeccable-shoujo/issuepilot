/**
 * Real-transport test for the fetch tool: a local HTTP server, undici's own
 * fetch, and a dispatcher pinned to 127.0.0.1. This is the regression guard for
 * the class of bug where the tool mixes Node's bundled undici with the
 * package's own Agent (the two handler interfaces are not compatible).
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchTool } from "../src/web-tools/fetch.ts";

// The production guard blocks loopback addresses; here the transport is the
// subject, so allow the local test server and pin it explicitly.
vi.mock("../src/web-tools/ssrf-guard.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/web-tools/ssrf-guard.ts")>();
	return {
		...actual,
		assertSafeUrl: async (raw: string) => ({
			url: new URL(raw),
			addresses: [{ address: "127.0.0.1", family: 4 as const }],
		}),
	};
});

const ctx = {} as Parameters<typeof fetchTool.execute>[4];

let server: Server;
let origin: string;

beforeAll(async () => {
	server = createServer((request, response) => {
		if (request.url === "/redirect") {
			response.writeHead(302, { location: "/ok" });
			response.end();
			return;
		}
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end("<html><head><title>Socket page</title></head><body><h1>Hello over a real socket</h1></body></html>");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	// A hostname that cannot resolve: the pinned dispatcher must be what opens
	// the socket, which also proves the connection did not use real DNS.
	origin = `http://pinned-fetch.invalid:${address.port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

describe("fetch tool over a real socket", () => {
	it("returns the page through undici's fetch and a pinned dispatcher", async () => {
		const result = await fetchTool.execute("t1", { url: `${origin}/ok` }, undefined, undefined, ctx);
		const text = (result.content.find((item) => item.type === "text") as { text?: string } | undefined)?.text ?? "";

		expect(result.isError).toBeUndefined();
		expect(text).toContain("# Hello over a real socket");
		expect(result.structuredContent).toMatchObject({ status: 200, title: "Socket page" });
	});

	it("follows a redirect over the same pinned transport", async () => {
		const result = await fetchTool.execute("t2", { url: `${origin}/redirect` }, undefined, undefined, ctx);
		const text = (result.content.find((item) => item.type === "text") as { text?: string } | undefined)?.text ?? "";

		expect(result.isError).toBeUndefined();
		expect(text).toContain("Hello over a real socket");
		const structured = result.structuredContent as { finalUrl?: string } | undefined;
		expect(String(structured?.finalUrl)).toMatch(/\/ok$/);
	});
});