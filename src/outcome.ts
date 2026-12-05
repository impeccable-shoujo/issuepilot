/**
 * Outcome the worker parses from the agent's final RESULT line. Pure string
 * analysis with no SDK or pipeline imports, so tests can use it without
 * loading the agent runtime.
 *
 * Contract: the RESULT marker must be the last non-empty line of the final
 * message — RESULT lines anywhere else are ignored, so mid-message mentions
 * cannot be mistaken for the verdict. BLOCKED carries a machine-readable
 * category token (design | pre-existing | other) before the explanation.
 */

export type BlockedCategory = "needs_design_decision" | "pre_existing_failure" | "other";

export type AgentOutcome =
	| { kind: "fixed"; summary: string }
	| { kind: "cannot_reproduce"; reason: string }
	| { kind: "blocked"; reason: string; category: BlockedCategory }
	| { kind: "no_result" };

const BLOCKED_CATEGORIES: Record<string, BlockedCategory> = {
	design: "needs_design_decision",
	"pre-existing": "pre_existing_failure",
	preexisting: "pre_existing_failure",
	other: "other",
};

/** Parse the RESULT marker: only the final non-empty line of the message counts. */
export function parseOutcome(lastAssistantText: string): AgentOutcome {
	const lines = lastAssistantText
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const last = lines.at(-1);
	if (!last) return { kind: "no_result" };
	const match = /^RESULT:\s*(FIXED|CANNOT_REPRODUCE|BLOCKED)\b[ \t]*(.*)$/.exec(last);
	if (!match) return { kind: "no_result" };
	if (match[1] === "FIXED") return { kind: "fixed", summary: match[2]?.trim() || "fix applied" };
	if (match[1] === "CANNOT_REPRODUCE") return { kind: "cannot_reproduce", reason: match[2]?.trim() || "not reported" };

	// BLOCKED: "<category> <explanation>". An unrecognized or missing token
	// degrades to "other" with the full text as the reason — never silent.
	const rest = match[2]?.trim() ?? "";
	const tokenMatch = /^([\w-]+)\s*([\s\S]*)$/.exec(rest);
	const token = tokenMatch?.[1]?.toLowerCase() ?? "";
	const category = BLOCKED_CATEGORIES[token];
	if (category) {
		return { kind: "blocked", reason: tokenMatch?.[2]?.trim() || "not reported", category };
	}
	return { kind: "blocked", reason: rest || "not reported", category: "other" };
}
