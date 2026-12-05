/**
 * Container-backed file operations for the agent's read/edit/write/grep tools.
 * When a per-run container is active, every file the session touches is read
 * or written through `docker exec` against the `/work` mount — the host worker
 * process never opens repo files, so untrusted repo content (symlinks, large
 * files, weird encodings) is only ever seen by the container.
 *
 * Grep gets a dedicated tool instead of the SDK's built-in one: the built-in
 * grep always spawns ripgrep on the host regardless of injected operations,
 * which would follow agent-created symlinks out of the worktree. This tool
 * runs `rg` (or `grep`) inside the container with the pattern passed as raw
 * argv — never through a shell, so patterns cannot inject.
 */

import path from "node:path";
import type { EditOperations, GrepToolDetails, ReadOperations, ToolDefinition, TruncationResult, WriteOperations } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ContainerRun, RunningContainer } from "./container.ts";

/**
 * The container surface the file tools need: the captured argv runner and the
 * image's search binary. A full RunningContainer satisfies this structurally.
 */
export type ContainerFsSurface = Pick<RunningContainer, "searchTool"> & { run: ContainerRun };

/** Where the run's worktree is mounted inside the container. */
const WORK_MOUNT = "/work";
/** Long-line cap for grep output, matching the built-in grep's behavior. */
const GREP_MAX_LINE_LENGTH = 500;
/** One search must not stream more than this before results are cut. */
const GREP_MAX_BYTES = 2 * 1024 * 1024;
/** Byte cap for the formatted grep result, matching the built-in grep. */
const GREP_OUTPUT_MAX_BYTES = 50 * 1024;

/**
 * Truncate a single grep output line, mirroring the SDK's built-in grep
 * (`... [truncated]` suffix). Local copy so this module stays off the SDK's
 * main entry point — importing it would drag the whole pi dependency graph
 * into the fast test layer (see improvement item 8).
 */
function truncateLine(line: string, maxChars = GREP_MAX_LINE_LENGTH): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) return { text: line, wasTruncated: false };
	return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}

/**
 * Head truncation of the formatted grep output: complete lines within the
 * byte cap, same contract as the SDK's truncateHead with an unlimited line
 * count (the match limit caps rows already).
 */
function truncateGrepOutput(content: string): TruncationResult {
	const lines = content.length === 0 ? [] : content.split("\n");
	const totalBytes = Buffer.byteLength(content, "utf8");
	const totalLines = lines.length;
	if (totalBytes <= GREP_OUTPUT_MAX_BYTES) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines: Number.MAX_SAFE_INTEGER,
			maxBytes: GREP_OUTPUT_MAX_BYTES,
		};
	}
	const kept: string[] = [];
	let bytes = 0;
	for (let index = 0; index < lines.length; index++) {
		const lineBytes = Buffer.byteLength(lines[index], "utf8") + (index > 0 ? 1 : 0);
		if (bytes + lineBytes > GREP_OUTPUT_MAX_BYTES) break;
		kept.push(lines[index]);
		bytes += lineBytes;
	}
	const output = kept.join("\n");
	return {
		content: output,
		truncated: true,
		truncatedBy: "bytes",
		totalLines,
		totalBytes,
		outputLines: kept.length,
		outputBytes: Buffer.byteLength(output, "utf8"),
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines: Number.MAX_SAFE_INTEGER,
		maxBytes: GREP_OUTPUT_MAX_BYTES,
	};
}

/**
 * Translate a host-absolute path inside the run's worktree to its container
 * path. Rejects anything outside the worktree so a confused tool argument can
 * never address an unrelated host directory through the mount.
 */
export function toContainerPath(worktree: string, absolutePath: string): string {
	const rel = path.relative(path.resolve(worktree), path.resolve(absolutePath));
	if (rel === "") return WORK_MOUNT;
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		throw new Error(`path is outside the run's worktree: ${absolutePath}`);
	}
	return `${WORK_MOUNT}/${rel.split(path.sep).join("/")}`;
}

/**
 * Shell snippet + argv form used for every path-bearing operation: the path
 * travels as a positional parameter (`$1`), never interpolated into the
 * script text, so spaces, quotes, and globs in tool arguments stay inert.
 */
function scriptWithArg(script: string): { args: (firstArg: string) => string[] } {
	return { args: (firstArg) => ["sh", "-c", script, "sh", firstArg] };
}

function fail(stderr: string, label: string): Error {
	const detail = stderr.trim() || `command failed: ${label}`;
	return new Error(detail);
}

/** Magic-byte sniffing for the image types the read tool can render. */
function sniffImageMime(bytes: Buffer): string | null {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	const head6 = bytes.subarray(0, 6).toString("latin1");
	if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
		return "image/webp";
	}
	if (bytes.length >= 2 && bytes.subarray(0, 2).toString("latin1") === "BM") return "image/bmp";
	return null;
}

/** The read tool's operations: `cat` for bytes, `test -r` for access. */
export function createContainerReadOperations(container: ContainerFsSurface, worktree: string): ReadOperations {
	const readFile = async (absolutePath: string): Promise<Buffer> => {
		const result = await container.run(["cat", toContainerPath(worktree, absolutePath)]);
		if (result.exitCode !== 0) throw fail(result.stderr, "cat");
		return result.stdout;
	};
	return {
		readFile,
		access: async (absolutePath) => {
			const { args } = scriptWithArg('[ -r "$1" ]');
			const result = await container.run(args(toContainerPath(worktree, absolutePath)));
			if (result.exitCode !== 0) throw fail(result.stderr, "access");
		},
		detectImageMimeType: async (absolutePath) => sniffImageMime(await readFile(absolutePath)),
	};
}

/** The edit tool's operations: read, in-place rewrite via stdin, read+write access. */
export function createContainerEditOperations(container: ContainerFsSurface, worktree: string): EditOperations {
	return {
		readFile: async (absolutePath) => {
			const result = await container.run(["cat", toContainerPath(worktree, absolutePath)]);
			if (result.exitCode !== 0) throw fail(result.stderr, "cat");
			return result.stdout;
		},
		writeFile: async (absolutePath, content) => {
			const { args } = scriptWithArg('cat > "$1"');
			const result = await container.run(args(toContainerPath(worktree, absolutePath)), { input: content });
			if (result.exitCode !== 0) throw fail(result.stderr, "writeFile");
		},
		access: async (absolutePath) => {
			const { args } = scriptWithArg('[ -r "$1" ] && [ -w "$1" ]');
			const result = await container.run(args(toContainerPath(worktree, absolutePath)));
			if (result.exitCode !== 0) throw fail(result.stderr, "access");
		},
	};
}

/** The write tool's operations: stdin-piped overwrite and `mkdir -p`. */
export function createContainerWriteOperations(container: ContainerFsSurface, worktree: string): WriteOperations {
	return {
		writeFile: async (absolutePath, content) => {
			const { args } = scriptWithArg('cat > "$1"');
			const result = await container.run(args(toContainerPath(worktree, absolutePath)), { input: content });
			if (result.exitCode !== 0) throw fail(result.stderr, "writeFile");
		},
		mkdir: async (dir) => {
			const { args } = scriptWithArg('mkdir -p "$1"');
			const result = await container.run(args(toContainerPath(worktree, dir)));
			if (result.exitCode !== 0) throw fail(result.stderr, "mkdir");
		},
	};
}

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
	glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" })),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" })),
	context: Type.Optional(Type.Number({ description: "Number of lines to show before and after each match (default: 0)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

const MATCH_LINE = /^(.+?):(\d+):(.*)$/;
const CONTEXT_LINE = /^(.+?):(\d+)-(.*)$/;

/**
 * Relativize a container output path against the search target. rg and grep
 * echo the target path as given (e.g. `/work/src/x.ts`), so stripping the
 * target prefix mirrors the built-in grep's `path.relative` display.
 */
function relativizeContainerPath(outputPath: string, containerTarget: string, isDirectory: boolean): string {
	if (!isDirectory) return path.posix.basename(outputPath);
	const prefix = containerTarget === WORK_MOUNT ? `${WORK_MOUNT}/` : `${containerTarget}/`;
	if (outputPath.startsWith(prefix)) return outputPath.slice(prefix.length);
	// The worktree mount itself: strip the /work prefix so paths read repo-relative.
	if (outputPath.startsWith(`${WORK_MOUNT}/`)) return outputPath.slice(WORK_MOUNT.length + 1);
	return outputPath;
}

/**
 * The grep tool twin: same schema and output contract as the built-in grep,
 * but the search binary runs inside the container via raw argv. Falls back
 * from rg to grep depending on what the image ships.
 */
export function createContainerGrepTool(container: ContainerFsSurface, worktree: string): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	return {
		name: "grep",
		label: "grep",
		description:
			"Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore (with ripgrep). Output is truncated to 100 matches or 50KB (whichever is hit first). Long lines are truncated to 500 chars.",
		promptSnippet: "Search file contents for patterns",
		parameters: grepSchema,
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("Operation aborted");
			const hostTarget = path.resolve(worktree, params.path ?? ".");
			const containerTarget = toContainerPath(worktree, hostTarget);
			const kind = await container.run(scriptWithArg('[ -e "$1" ] || exit 1; [ -d "$1" ] && echo dir || echo file').args(containerTarget));
			if (kind.exitCode !== 0) throw new Error(`Path not found: ${params.path ?? "."}`);
			const isDirectory = kind.stdout.toString("utf8").trim() === "dir";

			const useRipgrep = container.searchTool === "rg";
			const argv = useRipgrep
				? [
						"rg",
						"--no-config",
						"--line-number",
						"--color=never",
						"--hidden",
						...(params.ignoreCase ? ["--ignore-case"] : []),
						...(params.literal ? ["--fixed-strings"] : []),
						...(params.glob ? ["--glob", params.glob] : []),
						...(params.context && params.context > 0 ? ["-C", String(params.context)] : []),
						"--",
						params.pattern,
						containerTarget,
					]
				: [
						"grep",
						...(isDirectory ? ["-r"] : []),
						"-n",
						...(params.ignoreCase ? ["-i"] : []),
						...(params.literal ? ["-F"] : []),
						...(params.glob ? ["--include", params.glob] : []),
						...(params.context && params.context > 0 ? ["-C", String(params.context)] : []),
						"-e",
						params.pattern,
						containerTarget,
					];

			const result = await container.run(argv, { maxBytes: GREP_MAX_BYTES, signal });
			// rg and grep share the exit convention: 0 matches, 1 no match, 2 error.
			if (result.exitCode >= 2) throw new Error(result.stderr.trim() || `search failed with exit code ${result.exitCode}`);

			const outputLines: string[] = [];
			let matchCount = 0;
			let linesTruncated = false;
			const effectiveLimit = Math.max(1, params.limit ?? 100);
			for (const raw of result.stdout.toString("utf8").split("\n")) {
				if (raw === "") continue;
				if (raw === "--") {
					outputLines.push("--");
					continue;
				}
				const match = MATCH_LINE.exec(raw);
				const context = match ? undefined : CONTEXT_LINE.exec(raw);
				const found = match ?? context;
				if (!found) {
					// Binary-file notices and similar noise from grep are dropped.
					continue;
				}
				// exec() yields null on no-match, never undefined.
				const isMatchLine = match !== null;
				if (isMatchLine) {
					if (matchCount >= effectiveLimit) {
						return buildResult(outputLines, { limitReached: effectiveLimit, linesTruncated, result });
					}
					matchCount++;
				}
				const relPath = relativizeContainerPath(found[1], containerTarget, isDirectory);
				const { text, wasTruncated } = truncateLine(found[3]);
				linesTruncated = linesTruncated || wasTruncated;
				outputLines.push(isMatchLine ? `${relPath}:${found[2]}: ${text}` : `${relPath}-${found[2]}- ${text}`);
			}
			return buildResult(outputLines, { limitReached: undefined, linesTruncated, result });
		},
	};
}

/** Assemble the tool result with the built-in grep's truncation notices. */
function buildResult(
	outputLines: string[],
	meta: { limitReached: number | undefined; linesTruncated: boolean; result: { truncated?: boolean } },
): { content: Array<{ type: "text"; text: string }>; details: GrepToolDetails | undefined } {
	if (outputLines.length === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
	const truncation = truncateGrepOutput(outputLines.join("\n"));
	let text = truncation.content;
	const notices: string[] = [];
	const details: GrepToolDetails = {};
	if (meta.limitReached !== undefined) {
		notices.push(`${meta.limitReached} matches limit reached. Use limit=${meta.limitReached * 2} for more, or refine pattern`);
		details.matchLimitReached = meta.limitReached;
	}
	if (truncation.truncated) {
		notices.push("50KB limit reached");
		details.truncation = truncation;
	}
	if (meta.linesTruncated) {
		notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
		details.linesTruncated = true;
	}
	if (meta.result.truncated) {
		notices.push("search output cut by the container output cap; refine the pattern or narrow the path");
	}
	if (notices.length > 0) text += `\n\n[${notices.join(". ")}]`;
	return { content: [{ type: "text", text }], details: Object.keys(details).length > 0 ? details : undefined };
}

/** All file-tool operations for one container, ready for session wiring. */
export function createContainerFileTools(container: ContainerFsSurface, worktree: string) {
	return {
		readOperations: createContainerReadOperations(container, worktree),
		editOperations: createContainerEditOperations(container, worktree),
		writeOperations: createContainerWriteOperations(container, worktree),
		grepTool: createContainerGrepTool(container, worktree),
	};
}
