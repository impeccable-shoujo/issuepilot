/**
 * Outcome the worker parses from the agent's final RESULT line. Pure string
 * analysis with no SDK or pipeline imports, so tests can use it without
 * loading the agent runtime.
 */

export type AgentOutcome =
	| { kind: "fixed"; summary: string }
	| { kind: "cannot_reproduce"; reason: string }
	| { kind: "blocked"; reason: string }
	| { kind: "no_result" };

/** Parse the RESULT marker from the agent's final message text. */
export function parseOutcome(lastAssistantText: string): AgentOutcome {
	const matches = [...lastAssistantText.matchAll(/^RESULT:\s*(FIXED|CANNOT_REPRODUCE|BLOCKED)\b[ \t]*(.*)$/gm)];
	const last = matches.at(-1);
	if (!last) return { kind: "no_result" };
	if (last[1] === "FIXED") return { kind: "fixed", summary: last[2]?.trim() || "fix applied" };
	if (last[1] === "CANNOT_REPRODUCE") return { kind: "cannot_reproduce", reason: last[2]?.trim() || "not reported" };
	return { kind: "blocked", reason: last[2]?.trim() || "not reported" };
}
