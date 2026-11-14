﻿/** Tests for the search tool: mocked provider responses, no network access. */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDuckDuckGoResults, resolveSearchProvider, searchTool } from "../src/web-tools/search.ts";

function textOf(result: AgentToolResult<unknown>): string {
	return result.content.find((item): item is TextContent => item.type === "text")?.text ?? "";
}

const ctx = {} as Parameters<typeof searchTool.execute>[4];

async function callSearch(params: { query: string; count?: number }) {
	return searchTool.execute("test-call", params, undefined, undefined, ctx);
}

const DDG_HTML = `<html><body><table>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Freact.dev%2Fblog%2Freact-19&rut=abc" class='result-link'>React 19 – React</a></td></tr>
<tr><td class="result-snippet">React 19 upgrades Actions for <b>forms</b>.</td></tr>
<tr><td><a rel="nofollow" href="https://example.com/react19" class='result-link'>What is new in React 19?</a></td></tr>
<tr><td class="result-snippet">A summary of new features.</td></tr>
</table></body></html>`;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("parseDuckDuckGoResults", () => {
	it("extracts titles, unwrapped URLs, and snippets", () => {
		const results = parseDuckDuckGoResults(DDG_HTML);
		expect(results).toEqual([
			{
				title: "React 19 – React",
				url: "https://react.dev/blog/react-19",
				snippet: "React 19 upgrades Actions for forms.",
			},
			{
				title: "What is new in React 19?",
				url: "https://example.com/react19",
				snippet: "A summary of new features.",
			},
		]);
	});
});

describe("resolveSearchProvider", () => {
	it("uses the explicit provider with its key variable", () => {
		expect(resolveSearchProvider({ WEB_SEARCH_PROVIDER: "bocha", BOCHA_API_KEY: "k" })).toEqual({
			name: "bocha",
			apiKey: "k",
		});
	});

	it("auto-detects the first provider that has an API key", () => {
		expect(resolveSearchProvider({ BRAVE_API_KEY: "k" })).toEqual({ name: "brave", apiKey: "k" });
		expect(resolveSearchProvider({ BRAVE_API_KEY: "k", BOCHA_API_KEY: "k2" })).toEqual({
			name: "bocha",
			apiKey: "k2",
		});
	});

	it("passes an optional key to Tavily when explicitly selected", () => {
		expect(resolveSearchProvider({ WEB_SEARCH_PROVIDER: "tavily" })).toEqual({ name: "tavily", apiKey: undefined });
		expect(resolveSearchProvider({ WEB_SEARCH_PROVIDER: "tavily", TAVILY_API_KEY: "k" })).toEqual({
			name: "tavily",
			apiKey: "k",
		});
	});

	it("falls back to keyless Tavily when no key is present", () => {
		expect(resolveSearchProvider({})).toEqual({ name: "tavily" });
	});
});

describe("search tool", () => {
	it("returns numbered results from DuckDuckGo when explicitly selected", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "duckduckgo");
		const fetchMock = vi.fn(async () => new Response(DDG_HTML, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await callSearch({ query: "React 19 features" });
		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toContain("1. React 19 – React — https://react.dev/blog/react-19");
		expect(result.structuredContent).toMatchObject({
			query: "React 19 features",
			provider: "duckduckgo",
		});
		const call = (fetchMock.mock.calls as unknown as [string])[0];
		expect(call[0]).toContain("https://lite.duckduckgo.com/lite/?q=React%2019");
	});

	it("caps results at the requested count", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "duckduckgo");
		vi.stubGlobal("fetch", vi.fn(async () => new Response(DDG_HTML, { status: 200 })));
		const result = await callSearch({ query: "react", count: 1 });
		expect((result.structuredContent as { results: unknown[] }).results).toHaveLength(1);
	});

	it("reports zero results with clear text", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "duckduckgo");
		vi.stubGlobal("fetch", vi.fn(async () => new Response("<table></table>", { status: 200 })));
		const result = await callSearch({ query: "zzzqqq" });
		expect(textOf(result)).toContain('0 results for "zzzqqq"');
		expect((result.structuredContent as { results: unknown[] }).results).toEqual([]);
	});

	it("maps HTTP failures to error results", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "duckduckgo");
		vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 429 })));
		const result = await callSearch({ query: "react" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("DuckDuckGo search failed: HTTP 429");
	});

	it("uses Brave with an API key from the environment", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "brave");
		vi.stubEnv("BRAVE_API_KEY", "test-key");
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					web: {
						results: [
							{ title: "React 19", url: "https://react.dev", description: "The library for web UIs." },
						],
					},
				}),
				{ status: 200 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);
		const result = await callSearch({ query: "react" });
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent).toMatchObject({ provider: "brave" });
		const structured = result.structuredContent as { results: { title: string; url: string; snippet: string }[] };
		expect(structured.results[0]).toEqual({
			title: "React 19",
			url: "https://react.dev",
			snippet: "The library for web UIs.",
		});
		const init = (fetchMock.mock.calls as unknown as [string, RequestInit][])[0][1];
		expect((init.headers as Record<string, string>)["X-Subscription-Token"]).toBe("test-key");
	});

	it("fails with a clear message when Brave is selected without a key", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "brave");
		delete process.env.BRAVE_API_KEY;
		const result = await callSearch({ query: "react" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("BRAVE_API_KEY");
	});

	it("uses Baidu with its structured JSON response", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "baidu");
		vi.stubEnv("BAIDU_SEARCH_API_KEY", "test-key");
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					referencesList: [
						{ title: "React 19 更新", url: "https://react.dev/blog/react-19", content: "React 19 正式发布。" },
					],
				}),
				{ status: 200 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);
		const result = await callSearch({ query: "React 19" });
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent).toMatchObject({ provider: "baidu" });
		const structured = result.structuredContent as { results: { title: string; url: string; snippet: string }[] };
		expect(structured.results[0]).toEqual({
			title: "React 19 更新",
			url: "https://react.dev/blog/react-19",
			snippet: "React 19 正式发布。",
		});
		const [url, init] = (fetchMock.mock.calls as unknown as [string, RequestInit][])[0];
		expect(url).toBe("https://qianfan.baidubce.com/v2/ai_search/web_search");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
	});

	it("auto-detects Bocha when its key is set without an explicit provider", async () => {
		delete process.env.WEB_SEARCH_PROVIDER;
		vi.stubEnv("BOCHA_API_KEY", "test-key");
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					data: {
						webPages: {
							value: [{ name: "React 19", url: "https://react.dev", snippet: "The library for web UIs." }],
						},
					},
				}),
				{ status: 200 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);
		const result = await callSearch({ query: "react" });
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent).toMatchObject({ provider: "bocha" });
		const [url, init] = (fetchMock.mock.calls as unknown as [string, RequestInit][])[0];
		expect(url).toBe("https://api.bochaai.com/v1/web-search");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
	});

	it("uses keyless Tavily as the default fallback", async () => {
		delete process.env.WEB_SEARCH_PROVIDER;
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					results: [
						{ title: "Undici v7 is here", url: "https://blog.platformatic.dev/undici-v7-is-here", content: "Undici v7 release notes." },
					],
				}),
				{ status: 200 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);
		const result = await callSearch({ query: "undici 7" });
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent).toMatchObject({ provider: "tavily" });
		expect(textOf(result)).toContain("1. Undici v7 is here — https://blog.platformatic.dev/undici-v7-is-here");
		const [url, init] = (fetchMock.mock.calls as unknown as [string, RequestInit][])[0];
		expect(url).toBe("https://api.tavily.com/search");
		expect((init.headers as Record<string, string>)["X-Tavily-Access-Mode"]).toBe("keyless");
	});

	it("sends the Bearer key to Tavily when TAVILY_API_KEY is set", async () => {
		vi.stubEnv("WEB_SEARCH_PROVIDER", "tavily");
		vi.stubEnv("TAVILY_API_KEY", "tvly-test");
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await callSearch({ query: "react" });
		expect(result.isError).toBeUndefined();
		const [, init] = (fetchMock.mock.calls as unknown as [string, RequestInit][])[0];
		const headers = init.headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer tvly-test");
		expect(headers["X-Tavily-Access-Mode"]).toBeUndefined();
	});
});
