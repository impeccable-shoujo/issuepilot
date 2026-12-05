/**
 * Safety gate rules: decides which bash commands the agent must not run.
 * Pure string analysis, no side effects, so the extension wrapper stays thin
 * and the rules are unit-testable.
 *
 * Best-effort by design: string matching cannot stop indirection — a script
 * written to disk and executed, interpreters like `node -e`, encoded
 * pipelines. The gate catches accidental damage, not a misbehaving model;
 * containing the latter is the job of container isolation (roadmap P2).
 */

export interface GateVerdict {
	blocked: boolean;
	/** Why the command was blocked; surfaced to the agent when blocked. */
	reason: string;
}

const ALLOW: GateVerdict = { blocked: false, reason: "" };

function blocked(reason: string): GateVerdict {
	return { blocked: true, reason };
}

/** True when the command deletes recursively outside the trivial cases (`node_modules` etc.). */
function isDestructiveRm(command: string): boolean {
	// `rm -rf` on anything except common build-artifact paths: the agent only
	// ever needs those, and everything else is too easy to get wrong.
	const match = /\brm\b[^|;&]*\s-(?:[a-z]*r[a-z]*f|f[a-z]*r[a-z]*)/.exec(command);
	if (!match) return false;
	const tail = command.slice(match.index);
	return !/\bnode_modules\b|\bdist\b|\bbuild\b|\b\.cache\b|\btmp\b|\btemp\b/.test(tail);
}

/** Check a bash command against the gate rules. */
export function checkCommand(command: string): GateVerdict {
	const cmd = command.trim();
	if (!cmd) return ALLOW;

	if (isDestructiveRm(cmd)) {
		return blocked(
			"Blocked by safety gate: recursive delete outside build artifacts. Clean specific build directories (node_modules, dist, build, .cache) instead.",
		);
	}
	if (/\bgit\s+push\b/.test(cmd) || /\bgit\b[^|;&]*\bpush\b/.test(cmd)) {
		return blocked(
			"Blocked by safety gate: the agent must never push. Commit on the current branch only; the worker delivers the branch and opens the PR.",
		);
	}
	if (/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/.test(cmd)) {
		return blocked("Blocked by safety gate: piping downloaded scripts into a shell is not allowed.");
	}
	if (/\bsudo\b/.test(cmd)) {
		return blocked("Blocked by safety gate: sudo is not available.");
	}
	if (/\bgh\b\s+(pr|issue|release|repo|api)\b/.test(cmd)) {
		return blocked(
			"Blocked by safety gate: the agent must not touch GitHub. The worker reports progress and opens the PR.",
		);
	}
	if (/\bmkfs\b/.test(cmd) || /\bdd\b\s+if=.*of=\/dev\//.test(cmd)) {
		return blocked("Blocked by safety gate: destructive disk operation.");
	}
	return ALLOW;
}
