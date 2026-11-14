/** Tests for the dependency-free HTML to text conversion. */

import { describe, expect, it } from "vitest";
import { extractTitle, htmlToText } from "../src/web-tools/html-to-text.ts";

describe("extractTitle", () => {
	it("extracts and decodes the title", () => {
		expect(extractTitle("<html><head><title>Foo &amp; Bar</title></head></html>")).toBe("Foo & Bar");
	});

	it("collapses whitespace in the title", () => {
		expect(extractTitle("<title>  long\n  title </title>")).toBe("long title");
	});

	it("returns empty when there is no title", () => {
		expect(extractTitle("<p>no title</p>")).toBe("");
	});
});

describe("htmlToText", () => {
	it("removes script, style, noscript, and comments", () => {
		const text = htmlToText(
			`<html><head><style>.x{color:red}</style><script>var x = 1;</script></head>
			 <body><!-- hidden --><p>visible</p><noscript>no js</noscript></body></html>`,
		);
		expect(text).toBe("visible");
	});

	it("converts headings and paragraphs", () => {
		const text = htmlToText("<h1>Title</h1><p>Para one</p><h2>Sub</h2><p>Para two</p>");
		expect(text).toContain("# Title");
		expect(text).toContain("## Sub");
		expect(text).toContain("Para one");
		expect(text).toContain("Para two");
	});

	it("converts list items", () => {
		const text = htmlToText("<ul><li>first</li><li>second</li></ul>");
		expect(text).toBe("- first\n- second");
	});

	it("converts anchors to markdown links", () => {
		const text = htmlToText(`<p>See <a href="https://example.com/docs">the docs</a> for more.</p>`);
		expect(text).toContain("[the docs](https://example.com/docs)");
	});

	it("keeps alt text of images", () => {
		const text = htmlToText(`<p><img src="x.png" alt="logo"></p>`);
		expect(text).toContain("logo");
		expect(text).not.toContain("x.png");
	});

	it("fences pre blocks and keeps their formatting", () => {
		const text = htmlToText(
			"<p>before</p><pre><code>const x = 1;\nif (x &lt; 2) { run(x); }</code></pre><p>after</p>",
		);
		expect(text).toContain("```\nconst x = 1;\nif (x < 2) { run(x); }\n```");
		expect(text).toContain("before");
		expect(text).toContain("after");
	});

	it("decodes common entities in text", () => {
		const text = htmlToText("<p>a &lt; b &amp;&amp; c &gt; d &quot;e&quot; &#39;f&#39;</p>");
		expect(text).toBe(`a < b && c > d "e" 'f'`);
	});

	it("collapses runs of blank lines", () => {
		const text = htmlToText("<div>a</div><div><br><br><br></div><div>b</div>");
		expect(text).not.toMatch(/\n{3,}/);
		expect(text).toContain("a\n\nb");
	});

	it("converts br to line breaks", () => {
		const text = htmlToText("<p>line1<br>line2</p>");
		expect(text).toBe("line1\nline2");
	});
});
