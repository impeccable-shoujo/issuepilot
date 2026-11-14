/**
 * Agent session wiring: builds a fully controlled AgentSession for one run —
 * inline extensions (safety gate, web tools), a fixed tool set, the issue
 * system prompt, and the model/auth runtime.
 */

import { getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import type { RunConfig } from "../config.ts";
import { safetyGateExtension, type SafetyGateState } from "../safety/extension.ts";
import { webToolsExtension } from "../web-tools/index.ts";
import { buildSystemPrompt, type IssueInput } from "./prompt.ts";

export interface CreatedSession {
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	dispose: () => void;
}

const TOOL_SET = ["read", "bash", "edit", "write", "grep", "todo"] as const;

/** Parse a `provider/model-id` string. Returns undefined when unset. */
function resolveModel(spec: string | undefined) {
	if (!spec) return undefined;
	const slash = spec.indexOf("/");
	if (slash === -1) return undefined;
	const provider = spec.slice(0, slash);
	const id = spec.slice(slash + 1);
	// getModel keys on closed unions; the lookup itself validates the CLI-provided strings.
	const lookup = getModel as (provider: string, id: string) => ReturnType<typeof getModel>;
	const model = lookup(provider, id);
	if (!model) throw new Error(`Model not found in catalog: ${spec}`);
	return model;
}

/**
 * Create the fix agent session in `cwd` (the cloned repository checkout).
 * All resource discovery (skills, project extensions, context files) is
 * disabled: the run's behavior is fully determined by this repo.
 */
export async function createFixSession(options: {
	cwd: string;
	config: RunConfig;
	issue: IssueInput;
	gateState: SafetyGateState;
}): Promise<CreatedSession> {
	const { cwd, config, issue, gateState } = options;

	const extensions: InlineExtension[] = [safetyGateExtension(gateState), { name: "issuepilot-web-tools", factory: webToolsExtension, hidden: true }];

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: extensions,
		systemPrompt: buildSystemPrompt(issue),
	});
	await resourceLoader.reload();

	const model = resolveModel(config.model);
	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
	if (model && config.apiKey) {
		// The catalog stores provider ids as strings; setRuntimeApiKey narrows them to the known set.
		const providerId = model.provider as Parameters<ModelRuntime["setRuntimeApiKey"]>[0];
		await modelRuntime.setRuntimeApiKey(providerId, config.apiKey);
	}
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true },
		retry: { enabled: true, maxRetries: 2 },
	});

	const { session } = await createAgentSession({
		cwd,
		agentDir: getAgentDir(),
		model,
		modelRuntime,
		tools: [...TOOL_SET],
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
	});

	return {
		session,
		dispose: () => session.dispose(),
	};
}
