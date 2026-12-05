/**
 * Agent session wiring: builds a fully controlled AgentSession for one run —
 * inline extensions (safety gate, web tools), a fixed tool set, the issue
 * system prompt, and the model/auth runtime.
 */

import type { BashOperations } from "@earendil-works/pi-coding-agent";
import {
	createAgentSession,
	createBashToolDefinition,
	DefaultResourceLoader,
	getAgentDir,
	type InlineExtension,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { RunConfig } from "../config.ts";
import { type SafetyGateState, safetyGateExtension } from "../safety/extension.ts";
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

/**
 * Tool wiring: when a container-backed executor is provided, the built-in bash
 * tool is swapped for one with the same schema but custom operations — the
 * agent sees an identical tool while its commands run inside the container.
 */
export function resolveToolWiring(
	cwd: string,
	bashOperations: BashOperations | undefined,
): { tools: string[]; excludeTools: string[] | undefined; customTools: ToolDefinition[] | undefined } {
	if (!bashOperations) return { tools: [...TOOL_SET], excludeTools: undefined, customTools: undefined };
	// The custom bash tool is the SDK's own definition; the loose ToolDefinition
	// shape only erases its concrete schema/details generics.
	const bash = createBashToolDefinition(cwd, { operations: bashOperations }) as unknown as ToolDefinition;
	return {
		tools: [...TOOL_SET],
		excludeTools: ["bash"],
		customTools: [bash],
	};
}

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
	/** Container-backed bash executor; unset uses pi's local shell. */
	bashOperations?: BashOperations;
}): Promise<CreatedSession> {
	const { cwd, config, issue, gateState, bashOperations } = options;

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

	const wiring = resolveToolWiring(cwd, bashOperations);
	const { session } = await createAgentSession({
		cwd,
		agentDir: getAgentDir(),
		model,
		modelRuntime,
		tools: wiring.tools,
		excludeTools: wiring.excludeTools,
		customTools: wiring.customTools,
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
