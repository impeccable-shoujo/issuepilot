/**
 * Dependency-free HTML to text conversion for the fetch tool: strips scripts and
 * styles, converts common block elements to markdown-ish structure, and decodes
 * the most frequent entities. It is intentionally minimal — JS-rendered pages and
 * heavily nested markup come out readable but not perfectly formatted.
 */

const ENTITIES: readonly (readonly [string, string])[] = [
	["&lt;", "<"],
	["&gt;", ">"],
	["&quot;", '"'],
	["&#39;", "'"],
	["&nbsp;", " "],
	["&amp;", "&"],
];

/** Decode the minimal entity set the conversion promises to handle. */
export function decodeEntities(text: string): string {
	let result = text;
	for (const [entity, char] of ENTITIES) {
		result = result.replaceAll(entity, char);
	}
	return result;
}

/** Extract the contents of `<title>`, entity-decoded and whitespace-collapsed. */
export function extractTitle(html: string): string {
	const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	if (!match) return "";
	return decodeEntities(match[1].replace(/\s+/g, " ").trim());
}

function stripInvisible(html: string): string {
	return html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<script[\s\S]*?<\/script\s*>/gi, "")
		.replace(/<style[\s\S]*?<\/style\s*>/gi, "")
		.replace(/<noscript[\s\S]*?<\/noscript\s*>/gi, "");
}

function capturePreBlocks(html: string, preBlocks: string[]): string {
	return html.replace(/<pre[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_match, inner: string) => {
		preBlocks.push(inner.replace(/<\/?[a-z][^>]*>/gi, "").replace(/^\n|\n$/g, ""));
		return `\n\x00PRE${preBlocks.length - 1}\x00\n`;
	});
}

function convertAnchors(html: string): string {
	return html.replace(
		/<a\s[^>]*href=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a\s*>/gi,
		(_match, _quote, href: string, text: string) => {
			const label = text.replace(/\s+/g, " ").trim();
			return `[${label}](${href})`;
		},
	);
}

function convertImages(html: string): string {
	return html.replace(
		/<img\s[^>]*?alt=(["'])(.*?)\1[^>]*?\/?>/gi,
		(_match, _quote, alt: string) => ` ${alt} `,
	);
}

function convertHeadings(html: string): string {
	return html.replace(
		/<h([1-6])[^>]*>([\s\S]*?)<\/h\1\s*>/gi,
		(_match, level: string, text: string) =>
			`\n\n${"#".repeat(Number(level))} ${text.replace(/\s+/g, " ").trim()}\n\n`,
	);
}

function convertBlocks(html: string): string {
	return html
		.replace(/<li[^>]*>/gi, "\n- ")
		.replace(/<\/li\s*>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<hr\s*\/?>/gi, "\n\n---\n\n")
		.replace(
			/<\/?(?:p|div|tr|ul|ol|table|blockquote|section|article|header|footer|main|form|fieldset|dl|dt|dd|option|select|textarea|button|h[1-6])\b[^>]*>/gi,
			"\n",
		);
}

/**
 * Convert an HTML page to markdown-ish plain text: headings become `#` lines,
 * list items become `- ` lines, links become `[text](href)`, `<pre>` blocks
 * become fenced code, and everything else is stripped to its text.
 */
export function htmlToText(html: string): string {
	const preBlocks: string[] = [];
	let text = capturePreBlocks(stripInvisible(html), preBlocks);
	text = convertBlocks(convertHeadings(convertAnchors(convertImages(text))));
	// Drop whatever tags survived the block conversion, then decode entities.
	text = text.replace(/<[^>]*>/g, "");
	text = decodeEntities(text);
	text = text.replace(/\n{3,}/g, "\n\n").trim();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is the PRE placeholder sentinel and can never occur in HTML text.
	text = text.replace(/\x00PRE(\d+)\x00/g, (_match, index: string) => {
		const code = decodeEntities(preBlocks[Number(index)] ?? "");
		return `\n\`\`\`\n${code}\n\`\`\`\n`;
	});
	return text.replace(/\n{3,}/g, "\n\n").trim();
}
