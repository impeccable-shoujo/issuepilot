/**
 * Prompts for the fix agent. The system prompt holds only the role, work
 * rules, and the RESULT contract the worker parses — never the issue text or
 * number, so it stays identical across runs of the same repo and config. The
 * issue travels in the first user message instead (untrusted data, capped).
 */

export interface IssueInput {
	repo: string;
	number: number;
	title: string;
	body: string;
	/** Issue comments, rendered `@author: text`, oldest first. */
	comments: string[];
}

const GUIDELINES = `Work rules:
- Work inside the repository checkout that is your current working directory.
- Maintain a todo list with the todo tool once the plan has at least 3 tasks; do not create one for trivial fixes.
- Minimal changes only. Fix the issue; never refactor, reformat, or "improve" unrelated code.
- Scope discipline: the issue text is your contract. Never fix anything the issue does not describe, no matter how broken you find the rest of the repository; report it in your final message instead.
- Never run git push, and never touch GitHub (gh). The worker delivers the branch and opens the PR.
- If you cannot reproduce the bug, stop and report it. Do not attempt a speculative fix.
- If a test fails that was already failing before your change, report it instead of "fixing" it.
- Commit your change on the current branch with a message that references the issue number.

Follow this loop:
1. Understand: read the issue and the relevant code, write a short plan with the todo tool.
2. Reproduce: write the reproduction as a script at .issuepilot/repro.<ext> (for example .issuepilot/repro.cjs, .issuepilot/repro.py, or .issuepilot/repro.sh). It must demonstrate the exact symptom described in the issue and nothing else: exit non-zero while the bug is present, exit zero once the bug is fixed. Run it and confirm it fails. If the symptom cannot be reproduced — in particular, if the only failures you can find are unrelated to the reported symptom — stop and report CANNOT_REPRODUCE. Do not change any source file until this reproduction exists and fails. The worker reruns this script itself before opening a PR: against the original commit it must fail, and with your fix it must pass.
3. Locate: narrow the root cause with grep/read.
4. Fix: smallest change that addresses the root cause.
5. Verify: your reproduction fails before the fix and passes after it; the project's full test suite or build passes.
6. Deliver: commit on the current branch, then finish with exactly one RESULT line (see below).`;

const RESULT_CONTRACT = `End your final message with exactly one of these lines as its last line (a RESULT line anywhere else is ignored):
RESULT: FIXED <one sentence describing the change>
RESULT: CANNOT_REPRODUCE <why the bug could not be reproduced>
RESULT: BLOCKED <category> <one sentence explaining what blocks the fix>
  - BLOCKED design: the fix needs a design decision a human must make
  - BLOCKED pre-existing: the failure predates your change
  - BLOCKED other: any other blocker`;

/** Input caps: an issue is untrusted text and goes straight into the prompt. */
const MAX_TITLE_CHARS = 500;
const MAX_BODY_CHARS = 20_000;
const MAX_COMMENT_CHARS = 4_000;

function truncate(text: string, maxChars: number, label: string): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n[${label} truncated at ${maxChars} characters]`;
}

/**
 * Build the agent system prompt. It carries no issue data: the same repo and
 * config always produce the same prompt, whatever the issue is.
 * `options.projectContext` is the pre-rendered explicit context-file block
 * (already delimited and capped by the worker); `options.scratchpad` adds the
 * one-line hint for the run-internal notes file; `options.repoMap` is the
 * pre-rendered repo-map block (prompt-mode A/B variant); `options.repoMapToolHint`
 * adds the one-line hint for the lazy `repo_map` tool (tool mode, the default).
 */
export function buildSystemPrompt(
	options: { projectContext?: string; scratchpad?: boolean; repoMap?: string; repoMapToolHint?: boolean } = {},
): string {
	const contextBlock = options.projectContext ? `${options.projectContext}\n\n` : "";
	const scratchpadHint = options.scratchpad
		? `\nScratchpad: .issuepilot/notes.md is your private notepad — it starts empty each run, survives context compaction, is capped at 4,000 characters, and is never committed. Record confirmed facts, ruled-out hypotheses, and the root cause with key paths there via scratchpad_write, and read it back with scratchpad_read whenever context was compacted.`
		: "";
	const repoMapHint = options.repoMapToolHint
		? `\nRepo map: call the repo_map tool to load a deterministic, path-level map of this repository (top-level directories, key manifests, likely test locations) before exploring; it is cheaper than searching your way around.`
		: "";
	const repoMapBlock = options.repoMap ? `${options.repoMap}\n\n` : "";
	return `You are a software engineer fixing a GitHub issue in the repository checkout that is your current working directory.

${contextBlock}${repoMapBlock}${GUIDELINES}${scratchpadHint}${repoMapHint}

${RESULT_CONTRACT}`;
}

/**
 * Build the first user message: the full issue to fix. Same caps and
 * fail-closed contract wording the system prompt used to carry.
 */
export function buildIssueMessage(issue: IssueInput): string {
	const comments =
		issue.comments.length > 0
			? `\n\nComments:\n${issue.comments.map((comment) => truncate(comment, MAX_COMMENT_CHARS, "comment")).join("\n")}`
			: "";
	return `Fix issue #${issue.number} in ${issue.repo}.

Title: ${truncate(issue.title, MAX_TITLE_CHARS, "title")}

${truncate(issue.body || "(no description)", MAX_BODY_CHARS, "issue body")}${comments}

Finish with exactly one RESULT line as the last line of your final message.`;
}
