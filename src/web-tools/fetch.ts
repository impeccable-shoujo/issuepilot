/**
 * `fetch` tool: fetches a web page over http(s), converts HTML to text for the
 * model, enforces SSRF checks on every hop, caps body size and returned
 * characters, and reports metadata through structuredContent.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Agent, fetch as undiciFetch } from "undici";
import { extractTitle, htmlToText } from "./html-to-text.ts";
import type { FetchDetails } from "./renderers.ts";
import { fetchRenderers } from "./renderers.ts";
import { assertSafeUrl, MAX_REDIRECTS, pinnedLookup } from "./ssrf-guard.ts";

const DEFAULT_MAX_CHARS = 20000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const USER_AGENT = "pi-web-tools/1.0";

/** The response type of the undici fetch used here (not the global one). */
type FetchResponse = Awaited<ReturnType<typeof undiciFetch>>;

function isRedirect(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Follow redirects manually. Every hop revalidates the URL and pins the
 * verified DNS result into the connection (custom connect lookup), so the
 * address the guard checked is the address the socket opens — there is no
 * rebinding window between validation and connect.
 */
async function fetchFollowingRedirects(
	startUrl: URL,
	signal: AbortSignal,
): Promise<{ response: FetchResponse; dispatcher: Agent }> {
	let currentUrl = startUrl;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const target = await assertSafeUrl(currentUrl.href);
		const dispatcher = new Agent({ connect: { lookup: pinnedLookup(target.addresses) } });
		let response: FetchResponse;
		try {
			// undici's own fetch, not the global one: the dispatcher below is
			// built from this package's Agent, and mixing it with Node's bundled
			// undici rejects the handler interface (UND_ERR_INVALID_ARG).
			response = await undiciFetch(target.url, {
				redirect: "manual",
				signal,
				headers: { "user-agent": USER_AGENT },
				dispatcher,
			});
		} catch (err) {
			void dispatcher.close();
			throw err;
		}
		if (!isRedirect(response.status)) return { response, dispatcher };
		void response.body?.cancel();
		void dispatcher.close();
		const location = response.headers.get("location");
		if (!location) return { response, dispatcher };
		if (hop === MAX_REDIRECTS) {
			throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}) fetching ${startUrl.href}`);
		}
		currentUrl = new URL(location, currentUrl);
	}
	throw new Error("unreachable");
}

/** Read the response body as text, refusing bodies over MAX_BODY_BYTES. */
async function readBodyCapped(response: FetchResponse): Promise<string> {
	const contentLength = Number(response.headers.get("content-length") ?? "0");
	if (contentLength > MAX_BODY_BYTES) {
		throw new Error(
			`Response body too large: ${contentLength} bytes (limit ${MAX_BODY_BYTES} bytes)`,
		);
	}
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder("utf-8");
	let text = "";
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > MAX_BODY_BYTES) {
			void reader.cancel();
			throw new Error(
				`Response body too large: over ${MAX_BODY_BYTES} bytes while streaming (limit ${MAX_BODY_BYTES} bytes)`,
			);
		}
		text += decoder.decode(value, { stream: true });
	}
	return text;
}

function classifyContentType(contentType: string): "html" | "text" | "binary" {
	if (contentType.includes("text/html")) return "html";
	if (/^text\//.test(contentType) || contentType.includes("json") || contentType.includes("xml")) {
		return "text";
	}
	return "binary";
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	return {
		text: `${text.slice(0, maxChars)}\n\n[Truncated at ${maxChars} chars, total ${text.length}]`,
		truncated: true,
	};
}

export const fetchTool = defineTool({
	name: "fetch",
	label: "Fetch",
	description:
		"Fetch a web page over http(s) and return its content as plain text. " +
		"HTML pages are converted to markdown-ish text; JSON, XML, and other text formats are returned as-is. " +
		"Use it to read documentation, issues, changelogs, and other public pages. " +
		"Large pages are truncated to maxChars. " +
		"Requests to private or internal network addresses are blocked. " +
		"When a fetch fails with an HTTP error status, do not retry the same URL.",
	promptSnippet: "fetch(url, maxChars?): fetch a web page and return its content as text",
	promptGuidelines: [
		"Use fetch to read a specific URL the user mentioned or that search returned.",
		"If fetch returns an HTTP error, adjust the URL or use search instead of retrying the same URL.",
	],
	annotations: { readOnlyHint: true, openWorldHint: true },
	...fetchRenderers,
	parameters: Type.Object({
		url: Type.String({ description: "Absolute http(s) URL to fetch" }),
		maxChars: Type.Optional(
			Type.Number({
				description: "Max characters of extracted text returned to the model. Default 20000.",
				minimum: 500,
				maximum: 100000,
			}),
		),
	}),
	outputSchema: Type.Object({
		url: Type.String({ description: "Requested URL" }),
		finalUrl: Type.String({ description: "Final URL after redirects" }),
		status: Type.Number({ description: "HTTP status code" }),
		contentType: Type.String({ description: "Response content type" }),
		title: Type.String({ description: "Page title, empty for non-HTML" }),
		charCount: Type.Number({ description: "Extracted character count before truncation" }),
		truncated: Type.Boolean({ description: "Whether the text was truncated at maxChars" }),
	}),

	async execute(_toolCallId, params, signal) {
		const maxChars = params.maxChars ?? DEFAULT_MAX_CHARS;
		try {
			return await runFetch(params.url, maxChars, signal);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return {
				isError: true,
				content: [{ type: "text", text: `Fetch failed: ${message}` }],
				details: { status: 0, contentType: "", title: "", charCount: 0 },
			};
		}
	},
});

async function runFetch(
	rawUrl: string,
	maxChars: number,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<FetchDetails>> {
	const startUrl = await assertSafeUrl(rawUrl);
	// The timeout signal is per call; AbortSignal.any needs at least one signal.
	const signals = signal ? [signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)] : [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
	const { response, dispatcher } = await fetchFollowingRedirects(startUrl.url, AbortSignal.any(signals));
	try {
		const finalUrl = response.url || startUrl.url.href;
		const status = response.status;
		const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

		if (status < 200 || status >= 300) {
			return {
				isError: true,
				content: [{ type: "text", text: `HTTP ${status} ${response.statusText}: ${finalUrl}` }],
				details: { status, contentType, title: "", charCount: 0 },
			};
		}

		const kind = classifyContentType(contentType);
		if (kind === "binary") {
			return {
				isError: true,
				content: [
					{ type: "text", text: `Unsupported content type: ${contentType || "unknown"} at ${finalUrl}` },
				],
				details: { status, contentType, title: "", charCount: 0 },
			};
		}

		const body = (await readBodyCapped(response)).replace(/^\uFEFF/, "");
		const rawText = kind === "html" ? htmlToText(body) : body;
		const { text, truncated } = truncate(rawText, maxChars);
		const title = kind === "html" ? extractTitle(body) : "";

		return {
			content: [{ type: "text", text }],
			details: { status, contentType, title, charCount: rawText.length },
			structuredContent: {
				url: startUrl.url.href,
				finalUrl,
				status,
				contentType: contentType || "unknown",
				title,
				charCount: rawText.length,
				truncated,
			},
		};
	} finally {
		void dispatcher.close();
	}
}
