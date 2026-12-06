/**
 * Delivery quality guard: caps the change surface a fix may touch. A diff
 * beyond these caps is a design problem, not a mechanical repair — the run is
 * rejected as `diff_too_large` and a human designs the approach.
 */

export const DIFF_MAX_FILES = 5;
export const DIFF_MAX_LINES = 150;

/** The bot's own evidence directory; it is not part of the review surface. */
export const DIFF_EXCLUDED_PREFIX = ".issuepilot/";

export type DiffVerdict = { ok: true } | { ok: false; reason: string };

function pathOf(line: string): string {
	return line.slice(0, line.indexOf(" | ")).trim();
}

/** Check a `git diff --stat` summary against the change-surface caps. */
export function checkDiffSurface(stat: string): DiffVerdict {
	// File lines look like " src/x.ts | 12 +++---"; the summary line
	// ("N files changed, ...") has no pipe and is excluded by this filter.
	const allFileLines = stat.split("\n").filter((line) => line.includes(" | "));
	// The repro script is evidence, not production change: it must not consume
	// the review budget (a large repro would otherwise reject a tiny fix).
	const fileLines = allFileLines.filter((line) => !pathOf(line).startsWith(DIFF_EXCLUDED_PREFIX));
	if (fileLines.length === 0) {
		return { ok: false, reason: `no source changes outside ${DIFF_EXCLUDED_PREFIX} (the repro script alone is not a fix)` };
	}
	let lines = 0;
	for (const line of fileLines) {
		const match = /\|\s+(\d+)/.exec(line);
		// A binary blob has no line count and no place in a mechanical fix:
		// treat it as over the cap outright.
		lines += match ? Number(match[1]) : DIFF_MAX_LINES + 1;
	}
	if (fileLines.length > DIFF_MAX_FILES) {
		return { ok: false, reason: `${fileLines.length} files changed (cap ${DIFF_MAX_FILES})` };
	}
	if (lines > DIFF_MAX_LINES) {
		return { ok: false, reason: `${lines} changed lines (cap ${DIFF_MAX_LINES})` };
	}
	return { ok: true };
}
