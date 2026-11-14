/**
 * `search` tool: web search for the agent. Providers are pluggable functions with
 * one shared signature; the provider is picked by WEB_SEARCH_PROVIDER when set,
 * otherwise the first provider with an API key in the environment, falling back
 * to keyless Tavily (no key needed) and then the keyless DuckDuckGo lite endpoint.
 * API keys only ever come from the environment.
 */

import { Type } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { decodeEntities } from "./html-to-text.ts";
import type { SearchDetails } from "./renderers.ts";
import { searchRenderers } from "./renderers.ts";

const REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_COUNT = 5;
const DUCKDUCKGO_ENDPOINT = "https://lite.duckduckgo.com/lite/";
const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
// Baidu AI Cloud Qianfan Web Search API.
const BAIDU_ENDPOINT = "https://qianfan.baidubce.com/v2/ai_search/web_search";
// Bocha AI web search (Bing-index based).
const BOCHA_ENDPOINT = "https://api.bochaai.com/v1/web-search";
// Tavily search: works keyless with the access-mode header, higher limits with a key.
const TAVILY_ENDPOINT = "https://api.tavily.com/search";
const USER_AGENT = "pi-web-tools/1.0";

// A type alias (not an interface) so results are assignable to JsonValue in structuredContent.
export type SearchResult = {
	title: string;
	url: string;
	snippet: string;
};

export type SearchProvider = "baidu" | "bocha" | "brave" | "tavily" | "duckduckgo";

// Providers that cannot work without an API key, in auto-detection order when
// WEB_SEARCH_PROVIDER is not set. Tavily (keyless) and DuckDuckGo are fallbacks.
const API_KEY_VARS: Readonly<Record<Exclude<SearchProvider, "tavily" | "duckduckgo">, string>> = {
	baidu: "BAIDU_SEARCH_API_KEY",
	bocha: "BOCHA_API_KEY",
	brave: "BRAVE_API_KEY",
};

const AUTO_DETECT_ORDER: readonly (Exclude<SearchProvider, "tavily" | "duckduckgo">)[] = ["baidu", "bocha", "brave"];

/** Pick the search provider: explicit wins, then any API key, then keyless Tavily, then DuckDuckGo. */
export function resolveSearchProvider(env: NodeJS.ProcessEnv = process.env): { name: SearchProvider; apiKey?: string } {
	const explicit = env.WEB_SEARCH_PROVIDER?.trim();
	if (explicit === "duckduckgo") return { name: "duckduckgo" };
	if (explicit === "tavily") return { name: "tavily", apiKey: env.TAVILY_API_KEY };
	if (explicit === "baidu" || explicit === "bocha" || explicit === "brave") {
		return { name: explicit, apiKey: env[API_KEY_VARS[explicit]] };
	}
	for (const name of AUTO_DETECT_ORDER) {
		const apiKey = env[API_KEY_VARS[name]];
		if (apiKey) return { name, apiKey };
	}
	return { name: "tavily" };
}

/** Strip residual tags and entities from an extracted HTML fragment. */
function cleanFragment(html: string): string {
	return decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

/** DuckDuckGo lite wraps some result links in a `?uddg=<encoded url>` redirect. */
function unwrapDuckDuckGoLink(href: string): string {
	if (!href.startsWith("//duckduckgo.com/l/") && !href.startsWith("https://duckduckgo.com/l/")) {
		return href.startsWith("//") ? `https:${href}` : href;
	}
	const uddg = new URLSearchParams(new URL(href.startsWith("//") ? `https:${href}` : href).search).get("uddg");
	return uddg ? decodeURIComponent(uddg) : href;
}

export function parseDuckDuckGoResults(html: string): SearchResult[] {
	const titles: { title: string; url: string }[] = [];
	for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
		const attrs = match[1];
		if (!attrs.includes("result-link")) continue;
		const href = /href=(["'])(.*?)\1/.exec(attrs)?.[2];
		if (!href) continue;
		titles.push({ title: cleanFragment(match[2]), url: unwrapDuckDuckGoLink(href) });
	}
	const snippets = [...html.matchAll(/<td[^>]*class=["']result-snippet["'][^>]*>([\s\S]*?)<\/td\s*>/gi)].map(
		(match) => cleanFragment(match[1]),
	);
	return titles.map((entry, index) => ({ ...entry, snippet: snippets[index] ?? "" }));
}

async function searchDuckDuckGo(query: string, count: number): Promise<SearchResult[]> {
	const response = await fetch(
		`${DUCKDUCKGO_ENDPOINT}?q=${encodeURIComponent(query)}`,
		{ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { "user-agent": USER_AGENT } },
	);
	if (!response.ok) {
		throw new Error(`DuckDuckGo search failed: HTTP ${response.status}`);
	}
	return parseDuckDuckGoResults(await response.text()).slice(0, count);
}

async function searchBrave(query: string, count: number, apiKey?: string): Promise<SearchResult[]> {
	const response = await fetch(
		`${BRAVE_ENDPOINT}?q=${encodeURIComponent(query)}&count=${count}`,
		{
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: { Accept: "application/json", "X-Subscription-Token": apiKey ?? "", "user-agent": USER_AGENT },
		},
	);
	if (!response.ok) {
		throw new Error(`Brave search failed: HTTP ${response.status}`);
	}
	const data = (await response.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } };
	return (data.web?.results ?? []).slice(0, count).map((entry) => ({
		title: entry.title ?? "",
		url: entry.url ?? "",
		snippet: entry.description ?? "",
	}));
}

async function searchBaidu(query: string, count: number, apiKey?: string): Promise<SearchResult[]> {
	const response = await fetch(BAIDU_ENDPOINT, {
		method: "POST",
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey ?? ""}`,
		},
		body: JSON.stringify({ messages: [{ role: "user", content: query }], search_source: "baidu_search_v2" }),
	});
	if (!response.ok) {
		throw new Error(`Baidu search failed: HTTP ${response.status}`);
	}
	const data = (await response.json()) as {
		referencesList?: { title?: string; url?: string; content?: string }[];
	};
	return (data.referencesList ?? []).slice(0, count).map((entry) => ({
		title: entry.title ?? "",
		url: entry.url ?? "",
		snippet: entry.content ?? "",
	}));
}

async function searchBocha(query: string, count: number, apiKey?: string): Promise<SearchResult[]> {
	const response = await fetch(BOCHA_ENDPOINT, {
		method: "POST",
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey ?? ""}`,
		},
		body: JSON.stringify({ query, count, summary: false }),
	});
	if (!response.ok) {
		throw new Error(`Bocha search failed: HTTP ${response.status}`);
	}
	const data = (await response.json()) as {
		data?: { webPages?: { value?: { name?: string; url?: string; snippet?: string }[] } };
	};
	return (data.data?.webPages?.value ?? []).slice(0, count).map((entry) => ({
		title: entry.name ?? "",
		url: entry.url ?? "",
		snippet: entry.snippet ?? "",
	}));
}

async function searchTavily(query: string, count: number, apiKey?: string): Promise<SearchResult[]> {
	// Keyless requests go through the access-mode header; a key takes precedence
	// and uses the account's quota.
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"user-agent": USER_AGENT,
	};
	if (apiKey) {
		headers["Authorization"] = `Bearer ${apiKey}`;
	} else {
		headers["X-Tavily-Access-Mode"] = "keyless";
	}
	const response = await fetch(TAVILY_ENDPOINT, {
		method: "POST",
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers,
		body: JSON.stringify({ query, max_results: count }),
	});
	if (!response.ok) {
		throw new Error(`Tavily search failed: HTTP ${response.status}`);
	}
	const data = (await response.json()) as { results?: { title?: string; url?: string; content?: string }[] };
	return (data.results ?? []).slice(0, count).map((entry) => ({
		title: entry.title ?? "",
		url: entry.url ?? "",
		snippet: entry.content ?? "",
	}));
}

const PROVIDERS: Readonly<Record<SearchProvider, (query: string, count: number, apiKey?: string) => Promise<SearchResult[]>>> = {
	baidu: searchBaidu,
	bocha: searchBocha,
	brave: searchBrave,
	tavily: searchTavily,
	duckduckgo: searchDuckDuckGo,
};

function formatResults(query: string, results: SearchResult[]): string {
	if (results.length === 0) {
		return `0 results for "${query}". Try different keywords.`;
	}
	return results
		.map((entry, index) => `${index + 1}. ${entry.title} — ${entry.url}\n   ${entry.snippet}`)
		.join("\n");
}

export const searchTool = defineTool({
	name: "search",
	label: "Search",
	description:
		"Search the web and return result titles, URLs, and snippets. " +
		"Use it to find pages to read with fetch when the user asks about current information, " +
		"or when you need to locate documentation. " +
		"If there are no results, rephrase the query.",
	promptSnippet: "search(query, count?): search the web for result links",
	promptGuidelines: [
		"Use search to find URLs and facts, then fetch a result URL for the full page content.",
		"If search returns 0 results, try different keywords instead of repeating the same query.",
	],
	annotations: { readOnlyHint: true, openWorldHint: true },
	...searchRenderers,
	parameters: Type.Object({
		query: Type.String({ description: "Search query" }),
		count: Type.Optional(
			Type.Number({ description: "Results to return, 1-10. Default 5.", minimum: 1, maximum: 10 }),
		),
	}),
	outputSchema: Type.Object({
		query: Type.String({ description: "The search query" }),
		provider: Type.String({ description: "Search provider used" }),
		results: Type.Array(
			Type.Object({
				title: Type.String({ description: "Result title" }),
				url: Type.String({ description: "Result URL" }),
				snippet: Type.String({ description: "Result snippet" }),
			}),
			{ description: "Search results, at most count entries" },
		),
	}),

	async execute(_toolCallId, params) {
		const provider = resolveSearchProvider();
		const count = params.count ?? DEFAULT_COUNT;
		const missingKey =
			(provider.name === "baidu" || provider.name === "bocha" || provider.name === "brave") && !provider.apiKey
				? API_KEY_VARS[provider.name]
				: undefined;
		if (missingKey) {
			return {
				isError: true,
				content: [
					{ type: "text", text: `${provider.name} search requires the ${missingKey} environment variable.` },
				],
				details: { query: params.query, provider: provider.name, resultCount: 0 },
			};
		}
		try {
			const results = await PROVIDERS[provider.name](params.query, count, provider.apiKey);
			return {
				content: [{ type: "text", text: formatResults(params.query, results) }],
				details: { query: params.query, provider: provider.name, resultCount: results.length },
				structuredContent: { query: params.query, provider: provider.name, results },
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return {
				isError: true,
				content: [{ type: "text", text: `Search failed: ${message}` }],
				details: { query: params.query, provider: provider.name, resultCount: 0 },
			};
		}
	},
});
