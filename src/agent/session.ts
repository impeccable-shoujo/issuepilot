/**
 * Agent session wiring: builds a fully controlled AgentSession for one run —
 * inline extensions (safety gate, web tools), a fixed tool set, the issue
 * system prompt, and the model/auth runtime.
 */

import type { BashOperations } from "@earendil-works/pi-coding-agent";
import {
	createAgentSession,
	createBashToolDefinition,
	createEditToolDefinition,
	createLocalBashOperations,
	createReadToolDefinition,
	createWriteToolDefinition,
	DefaultResourceLoader,
	type ExtensionAPI,
	getAgentDir,
	type InlineExtension,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { agentSafeEnv, type RunConfig } from "../config.ts";
import type { ContainerRun } from "../container.ts";
import { createContainerFileTools } from "../container-fs.ts";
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
 * The container surface the session's tools run through. `exec` backs the
 * bash twin; `run` backs the file operations and search; `searchTool` says
 * which search binary the image ships.
 */
export interface ContainerRuntime {
	exec: BashOperations["exec"];
	run: ContainerRun;
	searchTool: "rg" | "grep";
}

/**
 * Tool wiring: twin tools with identical schemas whose operations execute in
 * the configured backend — the container when isolated, otherwise the host
 * shell with worker secrets stripped. The twins are registered through an
 * inline extension: pi overrides built-in tools when an extension registers
 * the same name, while `excludeTools` would filter the twins out too.
 */
export function resolveToolWiring(cwd: string, containerRuntime: ContainerRuntime | undefined): {
	tools: string[];
	overrides: ToolDefinition[];
} {
	if (!containerRuntime) {
		// Host mode uses the SDK's own shell backend, with worker secrets
		// stripped from the environment it hands to every command.
		const localBash = createLocalBashOperations();
		const exec: BashOperations["exec"] = (command, directory, options) =>
			localBash.exec(command, directory, { ...options, env: agentSafeEnv(options.env ?? process.env) });
		const bash = createBashToolDefinition(cwd, { operations: { exec } }) as unknown as ToolDefinition;
		return { tools: [...TOOL_SET], overrides: [bash] };
	}
	const fileTools = createContainerFileTools(containerRuntime, cwd);
	const bash = createBashToolDefinition(cwd, { operations: { exec: containerRuntime.exec } }) as unknown as ToolDefinition;
	const read = createReadToolDefinition(cwd, { operations: fileTools.readOperations }) as unknown as ToolDefinition;
	const edit = createEditToolDefinition(cwd, { operations: fileTools.editOperations }) as unknown as ToolDefinition;
	const write = createWriteToolDefinition(cwd, { operations: fileTools.writeOperations }) as unknown as ToolDefinition;
	return {
		tools: [...TOOL_SET],
		overrides: [bash, read, edit, write, fileTools.grepTool as unknown as ToolDefinition],
	};
}

/** Inline extension registering the tool twins; same-name registration overrides pi's built-ins. */
function toolOverrideExtension(overrides: ToolDefinition[]): InlineExtension {
	const factory = (pi: ExtensionAPI) => {
		for (const tool of overrides) pi.registerTool(tool);
	};
	return { name: "issuepilot-tool-overrides", factory, hidden: true };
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
	/** Container-backed tool runtime; unset runs every tool against the local host. */
	containerRuntime?: ContainerRuntime;
}): Promise<CreatedSession> {
	const { cwd, config, issue, gateState, containerRuntime } = options;

	const wiring = resolveToolWiring(cwd, containerRuntime);
	const extensions: InlineExtension[] = [
		safetyGateExtension(gateState),
		toolOverrideExtension(wiring.overrides),
		{ name: "issuepilot-web-tools", factory: webToolsExtension, hidden: true },
	];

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
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true },
		retry: { enabled: true, maxRetries: 2 },
	});

	const { session } = await createAgentSession({
		cwd,
		agentDir: getAgentDir(),
		model,
		modelRuntime,
		tools: wiring.tools,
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
