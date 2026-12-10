/**
 * `issuepilot serve`: an HTTP server that receives GitHub webhooks and runs
 * the fix pipeline for issues labeled with the trigger label. Deliveries are
 * HMAC-verified against ISSUEPILOT_WEBHOOK_SECRET (the trust anchor), and
 * runs go through a serial in-process queue: one fix at a time, duplicate
 * triggers for the same issue deduplicated while queued or running.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type RunConfig, resolveConfig, type ServeConfig } from "./config.ts";
import { TaskQueue } from "./queue.ts";
import { createDeliveryDeduper, decideWebhook, verifySignature } from "./webhook.ts";
import { runIssue } from "./worker.ts";

/** GitHub issue deliveries are far smaller; anything bigger is refused unread. */
const MAX_BODY_BYTES = 1024 * 1024;

export interface ServeDeps {
	/** One fix run; injectable so tests never run the real pipeline. */
	runIssue: (config: RunConfig) => Promise<unknown>;
	log: (message: string) => void;
}

function headerValue(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

/** Read the request body; resolves null when it exceeds the size cap. */
function readBody(request: IncomingMessage): Promise<Buffer | null> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let exceeded = false;
		request.on("data", (chunk: Buffer) => {
			if (exceeded) return;
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				exceeded = true;
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => resolve(exceeded ? null : Buffer.concat(chunks)));
		request.on("error", () => resolve(null));
	});
}

function respond(response: ServerResponse, status: number, payload: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(payload));
}

export interface ServeHandle {
	server: Server;
	queue: TaskQueue;
}

/** Create (but do not start) the webhook server. */
export function createServeServer(serve: ServeConfig, deps: Partial<ServeDeps> = {}): ServeHandle {
	const run = deps.runIssue ?? ((config: RunConfig) => runIssue(config));
	const log = deps.log ?? ((message: string) => console.error(`[issuepilot] ${message}`));
	const queue = new TaskQueue((key, error) => log(`run ${key} crashed: ${error instanceof Error ? error.message : error}`));
	// Resolve once when the listener starts. A run must never depend on
	// process.env at execution time: earlier deliveries may have changed it,
	// and every delivery needs the same worker-held credentials.
	const baseConfig = resolveConfig({
		repo: "",
		issue: 0,
		execImage: serve.execImage,
		allowHostExec: serve.allowHostExec,
	});
	const rememberDelivery = createDeliveryDeduper();

	const server = createServer((request, response) => {
		handleRequest(request, response).catch((error: unknown) => {
			log(`request handler error: ${error instanceof Error ? error.message : error}`);
			if (!response.headersSent) respond(response, 500, { error: "internal" });
		});
	});

	async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method === "GET" && request.url === "/healthz") {
			// Count only: delivery keys (owner/repo#issue) stay out of an
			// unauthenticated endpoint.
			respond(response, 200, { status: "ok", active: queue.active().length });
			return;
		}
		if (request.method !== "POST" || request.url !== "/webhook") {
			respond(response, 404, { error: "not found" });
			return;
		}
		const body = await readBody(request);
		if (body === null) {
			respond(response, 413, { error: "payload too large" });
			return;
		}
		const raw = body.toString("utf8");
		if (!verifySignature(body, headerValue(request.headers["x-hub-signature-256"]), serve.secret)) {
			log("rejected webhook delivery: invalid signature");
			respond(response, 401, { error: "invalid signature" });
			return;
		}
		const delivery = headerValue(request.headers["x-github-delivery"]);
		if (!delivery) {
			respond(response, 400, { error: "missing x-github-delivery header" });
			return;
		}
		const decision = decideWebhook(
			headerValue(request.headers["x-github-event"]),
			raw,
			serve.triggerLabel,
			serve.allowedRepos,
		);
		if (decision.kind === "ignore") {
			log(`ignored webhook delivery: ${decision.reason}`);
			respond(response, 200, { status: "ignored", reason: decision.reason });
			return;
		}
		if (!rememberDelivery(delivery)) {
			log(`duplicate webhook delivery ${delivery} ignored`);
			respond(response, 200, { status: "duplicate", delivery });
			return;
		}
		const { repo, issue } = decision.trigger;
		const key = `${repo}#${issue}`;
		const enqueued = queue.enqueue(key, async () => {
			log(`run ${key} started`);
			await run({ ...baseConfig, repo, issue });
			log(`run ${key} finished`);
		});
		if (enqueued === "duplicate") {
			log(`duplicate trigger for ${key} ignored (already queued or running)`);
			respond(response, 200, { status: "duplicate", key });
			return;
		}
		if (enqueued === "full") {
			log(`queue full; rejected ${key}`);
			respond(response, 503, { status: "queue_full" });
			return;
		}
		respond(response, 202, { status: "queued", key });
	}

	return { server, queue };
}

/** Start the webhook server on `serve.port`. */
export async function startServe(serve: ServeConfig, deps?: Partial<ServeDeps>): Promise<ServeHandle> {
	const handle = createServeServer(serve, deps);
	await new Promise<void>((resolve, reject) => {
		handle.server.once("error", reject);
		handle.server.listen(serve.port, () => resolve());
	});
	return handle;
}
