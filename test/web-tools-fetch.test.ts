/** Tests for the fetch tool: mocked HTTP responses with SSRF checks active via mocked DNS. */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import { Agent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTool } from "../src/web-tools/fetch.ts";

// The tool must use undici's own fetch (the dispatcher is built from this
// package's Agent). Mocking the package export, rather than globalThis.fetch,
// keeps the test honest: a regression back to the global fetch would hit the
// network instead of these fakes.
const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("undici", async (importOriginal) => {
	const actual = await importOriginal<typeof import("undici")>();
	return { ...actual, fetch: fetchMock };
});

function textOf(result: AgentToolResult<unknown>): string {
	return result.content.find((item): item is TextContent => item.type === "text")?.text ?? "";
}

vi.mock("node:dns/promises", () => ({
	lookup: vi.fn(async (hostname: string) => {
		if (hostname.includes("private")) {
			return [{ address: "10.0.0.5", family: 4 }];
		}
		return [{ address: "93.184.216.34", family: 4 }];
	}),
}));

const encoder = new TextEncoder();

interface FakeResponseOptions {
	status?: number;
	statusText?: string;
	headers?: Record<string, string>;
	location?: string;
	url?: string;
}

function makeResponse(body: string, options: FakeResponseOptions = {}): Response {
	const { status = 200, statusText = "OK", headers = {}, location, url = "" } = options;
	const bytes = encoder.encode(body);
	let sent = false;
	const allHeaders: Record<string, string> = { "content-type": "text/html; charset=utf-8", ...headers };
	if (location) allHeaders.location = location;
	return {
		ok: status >= 200 && status < 300,
		status,
		statusText,
		url,
		body: {
			getReader() {
				return {
					read: async () => {
						if (sent) return { done: true, value: undefined };
						sent = true;
						return { done: false, value: bytes };
					},
					cancel: async () => {},
				};
			},
			cancel: async () => {},
		},
		headers: new Headers(allHeaders),
	} as unknown as Response;
}

const ctx = {} as Parameters<typeof fetchTool.execute>[4];

async function callFetch(params: { url: string; maxChars?: number }) {
	return fetchTool.execute("test-call", params, undefined, undefined, ctx);
}

afterEach(() => {
	fetchMock.mockReset();
});

describe("fetch tool", () => {
	it("converts an HTML page to text with title metadata", async () => {
		fetchMock.mockResolvedValueOnce(
			makeResponse("<html><head><title>Docs</title></head><body><h1>Guide</h1><p>Hello world</p></body></html>"),
		);
		const result = await callFetch({ url: "https://example.com/docs" });
		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toContain("# Guide");
		expect(textOf(result)).toContain("Hello world");
		expect(result.structuredContent).toMatchObject({
			url: "https://example.com/docs",
			status: 200,
			title: "Docs",
			truncated: false,
		});
	});

	it("passes JSON through untouched and strips the BOM", async () => {
		fetchMock.mockResolvedValueOnce(makeResponse("\uFEFF{\"a\": 1}", { headers: { "content-type": "application/json" } }));
		const result = await callFetch({ url: "https://example.com/api" });
		expect(textOf(result)).toBe('{"a": 1}');
	});

	it("rejects binary content types", async () => {
		fetchMock.mockResolvedValueOnce(makeResponse("", { headers: { "content-type": "image/png" } }));
		const result = await callFetch({ url: "https://example.com/img.png" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Unsupported content type: image/png");
	});

	it("reports HTTP errors instead of retrying", async () => {
		fetchMock.mockResolvedValueOnce(makeResponse("nope", { status: 404, statusText: "Not Found" }));
		const result = await callFetch({ url: "https://example.com/missing" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe("HTTP 404 Not Found: https://example.com/missing");
	});

	it("truncates long text at maxChars with a notice", async () => {
		fetchMock.mockResolvedValueOnce(makeResponse("x".repeat(600), { headers: { "content-type": "text/plain" } }));
		const result = await callFetch({ url: "https://example.com/big", maxChars: 500 });
		const text = textOf(result);
		expect(result.structuredContent).toMatchObject({ truncated: true, charCount: 600 });
		expect(text).toContain("[Truncated at 500 chars, total 600]");
		expect(text.startsWith("x".repeat(500))).toBe(true);
	});

	it("follows redirects and checks each hop for private addresses", async () => {
		fetchMock.mockResolvedValueOnce(
			makeResponse("", {
				status: 302,
				statusText: "Found",
				location: "https://private.example.com/secret",
				url: "https://example.com/redirect",
			}),
		);
		const result = await callFetch({ url: "https://example.com/redirect" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("private or reserved");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("follows safe redirects to the final content", async () => {
		fetchMock
			.mockResolvedValueOnce(
				makeResponse("", {
					status: 301,
					statusText: "Moved Permanently",
					location: "/final",
					url: "https://example.com/moved",
				}),
			)
			.mockResolvedValueOnce(makeResponse("<p>arrived</p>", { url: "https://example.com/final" }));
		const result = await callFetch({ url: "https://example.com/moved" });
		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toContain("arrived");
		expect(result.structuredContent).toMatchObject({ finalUrl: "https://example.com/final" });
	});

	it("rejects bodies larger than the size limit declared by Content-Length", async () => {
		fetchMock.mockResolvedValueOnce(
			makeResponse("x", {
				headers: { "content-type": "text/plain", "content-length": String(6 * 1024 * 1024) },
			}),
		);
		const result = await callFetch({ url: "https://example.com/huge" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Response body too large");
	});

	it("blocks requests to private network addresses before any HTTP call", async () => {
		const result = await callFetch({ url: "http://127.0.0.1:8080/admin" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("private or reserved");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("hands every HTTP call a dispatcher pinned to the verified addresses", async () => {
		fetchMock.mockResolvedValueOnce(makeResponse("<p>ok</p>"));
		const result = await callFetch({ url: "https://example.com/page" });
		expect(result.isError).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		// The dispatcher pins the resolution result the guard validated, so a
		// post-check rebind of the hostname cannot move the socket elsewhere.
		const init = fetchMock.mock.calls[0]?.[1] as { dispatcher?: { connect: { lookup: unknown } } };
		expect(init.dispatcher).toBeInstanceOf(Agent);
	});
});