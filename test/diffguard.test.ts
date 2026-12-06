import { describe, expect, it } from "vitest";
import { checkDiffSurface } from "../src/diffguard.ts";

function stat(files: Array<[path: string, lines: number]>): string {
	const body = files.map(([path, lines]) => ` ${path} | ${lines} ${"+".repeat(Math.min(lines, 10))}`).join("\n");
	const totalLines = files.reduce((sum, [, lines]) => sum + lines, 0);
	return `${body}\n ${files.length} files changed, ${totalLines} insertions(+)`;
}

describe("diff guard", () => {
	it("accepts a diff within the caps", () => {
		expect(checkDiffSurface(stat([["src/x.ts", 100], ["src/y.ts", 50]]))).toEqual({ ok: true });
		expect(checkDiffSurface(stat([["src/x.ts", 150]]))).toEqual({ ok: true });
		expect(checkDiffSurface(stat([["a.ts", 1], ["b.ts", 1], ["c.ts", 1], ["d.ts", 1], ["e.ts", 1]]))).toEqual({ ok: true });
	});

	it("rejects more than 5 changed files", () => {
		const verdict = checkDiffSurface(stat([["a.ts", 1], ["b.ts", 1], ["c.ts", 1], ["d.ts", 1], ["e.ts", 1], ["f.ts", 1]]));
		expect(verdict).toEqual({ ok: false, reason: "6 files changed (cap 5)" });
	});

	it("rejects more than 150 changed lines", () => {
		const verdict = checkDiffSurface(stat([["src/x.ts", 151]]));
		expect(verdict).toEqual({ ok: false, reason: "151 changed lines (cap 150)" });
	});

	it("treats a binary blob as over the cap", () => {
		const verdict = checkDiffSurface(" assets/logo.png | Bin 0 -> 4096 bytes\n 1 file changed, 0 insertions(+), 0 deletions(-)");
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) expect(verdict.reason).toContain("changed lines");
	});

	it("excludes the repro evidence directory from the caps", () => {
		const verdict = checkDiffSurface(stat([["src/x.ts", 150], [".issuepilot/repro.cjs", 80]]));
		expect(verdict).toEqual({ ok: true });
	});

	it("rejects a diff that only adds the repro script", () => {
		const verdict = checkDiffSurface(stat([[".issuepilot/repro.cjs", 10]]));
		expect(verdict).toMatchObject({ ok: false });
		if (!verdict.ok) expect(verdict.reason).toContain("repro script alone");
	});
});
