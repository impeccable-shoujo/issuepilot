/**
 * TUI presentation for the fetch and search tools: one-line call renderers
 * (URL / query) and compact result summaries (status, content type, character
 * count for fetch; provider and result count for search).
 */

import type { ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";

export interface FetchDetails {
	status: number;
	contentType: string;
	title: string;
	charCount: number;
}

export interface SearchDetails {
	query: string;
	provider: string;
	resultCount: number;
}

interface RenderableResult<TDetails> {
	content: readonly { type: string; text?: string }[];
	details?: TDetails;
}

function resultText(result: RenderableResult<unknown>): string {
	return result.content.find((item) => item.type === "text")?.text ?? "";
}

function formatChars(count: number): string {
	return count >= 1000 ? `${(count / 1000).toFixed(1)}k chars` : `${count} chars`;
}

function reuseText(lastComponent: Component | undefined, text: string): Component {
	const component = (lastComponent as Text | undefined) ?? new Text("", 0, 0);
	component.setText(text);
	return component;
}

export const fetchRenderers: Pick<ToolDefinition<TSchema, FetchDetails | undefined>, "renderCall" | "renderResult"> = {
	renderCall(args, theme, context) {
		const url = (args as { url?: string } | undefined)?.url ?? "";
		return reuseText(
			context.lastComponent,
			`${theme.fg("toolTitle", theme.bold("Fetch"))} ${theme.fg("accent", url)}`,
		);
	},
	renderResult(result, options: ToolRenderResultOptions, theme, context) {
		if (context.isError) {
			return reuseText(context.lastComponent, theme.fg("error", resultText(result)));
		}
		const details = (result.details ?? {}) as Partial<FetchDetails>;
		const summary = `${details.status ?? "?"} ${details.contentType || "unknown"}  ${formatChars(details.charCount ?? 0)}`;
		const text = options.expanded && details.title ? `${summary}  ${theme.fg("dim", details.title)}` : summary;
		return reuseText(
			context.lastComponent,
			options.isPartial ? theme.fg("dim", text) : theme.fg("muted", text),
		);
	},
};

export const searchRenderers: Pick<ToolDefinition<TSchema, SearchDetails | undefined>, "renderCall" | "renderResult"> = {
	renderCall(args, theme, context) {
		const query = (args as { query?: string } | undefined)?.query ?? "";
		return reuseText(
			context.lastComponent,
			`${theme.fg("toolTitle", theme.bold("Search"))} ${theme.fg("accent", query)}`,
		);
	},
	renderResult(result, _options: ToolRenderResultOptions, theme, context) {
		if (context.isError) {
			return reuseText(context.lastComponent, theme.fg("error", resultText(result)));
		}
		const details = (result.details ?? {}) as Partial<SearchDetails>;
		const summary = `${details.resultCount ?? 0} results via ${details.provider ?? "web"}`;
		return reuseText(context.lastComponent, theme.fg("muted", summary));
	},
};
