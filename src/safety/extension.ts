/**
 * Safety gate extension: registers a `tool_call` handler that blocks bash
 * commands the gate rules reject. Blocking returns an error to the agent so it
 * can pick a different approach. Blocked commands are recorded for the run record.
 */

import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { checkCommand } from "./gate.ts";

export interface SafetyGateState {
	/** Commands the gate blocked during this run. */
	blocked: string[];
}

/** Build the inline safety-gate extension. */
export function safetyGateExtension(state: SafetyGateState): InlineExtension {
	const factory = (pi: ExtensionAPI) => {
		pi.on("tool_call", (event) => {
			if (event.toolName !== "bash") return;
			// Tool input comes from the model, so treat it as untrusted here.
			const command = (event.input as { command?: unknown }).command;
			if (typeof command !== "string") return;
			const verdict = checkCommand(command);
			if (!verdict.blocked) return;
			state.blocked.push(command);
			return { block: true, reason: verdict.reason };
		});
	};
	return { name: "issuepilot-safety-gate", factory, hidden: true };
}
