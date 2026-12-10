/**
 * Agent session wiring: builds a fully controlled AgentSession for one run —
 * inline extensions (safety gate, web tools), a fixed tool set, the issue
 * system prompt, and the model/auth runtime.
 */

import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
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
import type { RepoMap } from "../repo-map.ts";
import { createRepoMapTool, renderRepoMapBlock } from "../repo-map.ts";
import { type SafetyGateState, safetyGateExtension } from "../safety/extension.ts";
import type { TokenRates } from "../usage.ts";
import { ratesFromModelCost } from "../usage.ts";
import { webToolsExtension } from "../web-tools/index.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { createScratchpadTools, SCRATCHPAD_TOOL_NAMES } from "./scratchpad.ts";

export interface CreatedSession {
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	/** Catalog rates for the resolved model, $/Mtok; undefined when the model has no pricing. */
	rates: TokenRates | undefined;
	dispose: () => void;
}

const TOOL_SET = ["read", "bash", "edit", "write", "grep", "todo", "fetch", "search"] as const;

/**
 * Tool names the session may call. pi filters every registered tool — built-in
 * and extension-registered alike — through this allowlist, so optional tools
 * must be appended here exactly when their feature switch is on, or they are
 * silently dropped.
 */
export function resolveSessionToolNames(options: { tools: readonly string[]; scratchpad?: boolean; repoMapTool?: boolean }): string[] {
	const names = [...options.tools];
	if (options.scratchpad) names.push(...SCRATCHPAD_TOOL_NAMES);
	if (options.repoMapTool) names.push("repo_map");
	return names;
}

/**
 * Best bash for host-mode sessions on Windows, or undefined to let pi resolve.
 * pi's own search only knows Program Files and then takes whatever bash.exe is
 * first on PATH — on WSL machines that is the WindowsApps shim, and its UTF-16
 * diagnostics pollute every command's output. Prefer an explicit override, then
 * Git Bash in common install locations (including per-user installs and custom
 * drives derived from the Git on PATH), then a PATH bash.exe that is not a WSL shim.
 */
export function resolveHostShellPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (process.platform !== "win32") return undefined;
	const override = env.ISSUEPILOT_SHELL_PATH;
	if (override && existsSync(override)) return override;
	const bundledBash = (gitRoot: string) => join(gitRoot, "bin", "bash.exe");
	const roots: string[] = [];
	if (env.ProgramFiles) roots.push(env.ProgramFiles);
	if (env["ProgramFiles(x86)"]) roots.push(env["ProgramFiles(x86)"]);
	if (env.LocalAppData) roots.push(join(env.LocalAppData, "Programs"));
	for (const root of roots) {
		const candidate = bundledBash(join(root, "Git"));
		if (existsSync(candidate)) return candidate;
	}
	const pathDirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
	for (const dir of pathDirs) {
		if (!existsSync(join(dir, "git.exe"))) continue;
		const root = dir.toLowerCase().endsWith("\\cmd") ? dirname(dir) : dir;
		const candidate = bundledBash(root);
		if (existsSync(candidate)) return candidate;
	}
	for (const dir of pathDirs) {
		const lower = dir.toLowerCase();
		if (lower.includes("\\windows") || lower.includes("\\windowsapps")) continue;
		const candidate = join(dir, "bash.exe");
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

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
		const shellPath = resolveHostShellPath();
		const localBash = createLocalBashOperations(shellPath ? { shellPath } : undefined);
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
	gateState: SafetyGateState;
	/** Container-backed tool runtime; unset runs every tool against the local host. */
	containerRuntime?: ContainerRuntime;
	/** Prompt-ready project-context block (already delimited); unset embeds nothing. */
	projectContext?: string;
	/** Pre-generated repo map; delivered per `config.repoMapMode` (tool by default). */
	repoMap?: RepoMap;
}): Promise<CreatedSession> {
	const { cwd, config, gateState, containerRuntime, projectContext, repoMap } = options;

	const wiring = resolveToolWiring(cwd, containerRuntime);
	const extensions: InlineExtension[] = [
		safetyGateExtension(gateState),
		toolOverrideExtension(wiring.overrides),
		{ name: "issuepilot-web-tools", factory: webToolsExtension, hidden: true },
	];
	if (config.scratchpad) {
		extensions.push(toolOverrideExtension(createScratchpadTools(cwd)));
	}
	const repoMapTool = Boolean(repoMap) && config.repoMapMode === "tool";
	if (repoMap && repoMapTool) {
		extensions.push(toolOverrideExtension([createRepoMapTool(repoMap)]));
	}

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: extensions,
		systemPrompt: buildSystemPrompt({
			projectContext,
			scratchpad: config.scratchpad,
			repoMap: repoMap && !repoMapTool && repoMap.fileCount > 0 ? renderRepoMapBlock(repoMap) : undefined,
			repoMapToolHint: repoMapTool,
		}),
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
		tools: resolveSessionToolNames({ tools: wiring.tools, scratchpad: config.scratchpad, repoMapTool }),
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
