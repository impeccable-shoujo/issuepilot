/**
 * Agent session wiring: builds a fully controlled AgentSession for one run —
 * inline extensions (safety gate, web tools), a fixed tool set, the issue
 * system prompt, and the model/auth runtime.
 */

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
import type { TokenRates } from "../usage.ts";
import { ratesFromModelCost } from "../usage.ts";
import { webToolsExtension } from "../web-tools/index.ts";
import { buildSystemPrompt, type IssueInput } from "./prompt.ts";

export interface CreatedSession {
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	/** Catalog rates for the resolved model, $/Mtok; undefined when the model has no pricing. */
	rates: TokenRates | undefined;
	dispose: () => void;
}

const TOOL_SET = ["read", "bash", "edit", "write", "grep", "todo"] as const;

/** Parse a `provider/model-id` string into provider and id. */
function splitModelSpec(spec: string): { provider: string; id: string } | undefined {
	const slash = spec.indexOf("/");
	if (slash === -1) return undefined;
	return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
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

	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: config.modelsFile });
	let model: ReturnType<ModelRuntime["getModel"]> | undefined;
	if (config.model) {
		const spec = splitModelSpec(config.model);
		if (!spec) throw new Error(`Invalid model spec: ${config.model}, expected provider/model-id`);
		// Resolve through the runtime so custom providers from ~/.pi/agent/models.json work.
		model = modelRuntime.getModel(spec.provider, spec.id);
		if (!model) throw new Error(`Model not found: ${config.model}`);
	}
	if (model && config.apiKey) {
		await modelRuntime.setRuntimeApiKey(model.provider, config.apiKey);
	}
	// The agent's bash tool inherits this process environment; the worker's
	// API key has been handed to the runtime, so it must not stay visible.
	delete process.env.ISSUEPILOT_API_KEY;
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
		thinkingLevel: config.thinkingLevel,
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
	});

	return {
		session,
		rates: ratesFromModelCost(model?.cost),
		dispose: () => session.dispose(),
	};
}
