/**
 * GitHub webhook handling, pure logic: HMAC-SHA256 signature verification and
 * the trigger decision (issues event, labeled with the trigger label, on an
 * open issue). The HTTP server in serve.ts wires decisions to the task queue.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verify the `x-hub-signature-256` header against the raw payload using the
 * webhook secret (the trust anchor: only deliveries signed with it are
 * accepted). Constant-time comparison; any malformed header is rejected.
 */
export function verifySignature(payload: string | Buffer, signature: string | undefined, secret: string): boolean {
	if (!signature?.startsWith("sha256=")) return false;
	const received = signature.slice("sha256=".length);
	// HMAC the raw bytes exactly as received: decoding to a string first can
	// change the bytes for malformed or non-UTF-8 payloads.
	const expected = createHmac("sha256", secret).update(payload).digest("hex");
	if (received.length !== expected.length) return false;
	return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

export interface IssueTrigger {
	/** Repository in `owner/repo` form, from the delivery payload. */
	repo: string;
	issue: number;
}

/** Max remembered delivery IDs; older entries are dropped FIFO. */
const DELIVERY_HISTORY_LIMIT = 1024;
/** GitHub delivery IDs are UUIDs; cap the length so a signed payload cannot grow the cache without bound. */
const DELIVERY_ID_MAX_LENGTH = 200;

/**
 * Reject delivery IDs that have already been accepted. Bounded so a long-lived
 * `serve` process cannot grow this cache without limit; eviction means a redelivery
 * older than the last N IDs is no longer recognised, which the queue's own
 * in-flight dedup still covers for concurrent runs.
 */
export function createDeliveryDeduper(limit = DELIVERY_HISTORY_LIMIT): (id: string) => boolean {
	const seen = new Set<string>();
	const order: string[] = [];
	return (id: string): boolean => {
		if (id.length === 0 || id.length > DELIVERY_ID_MAX_LENGTH) return false;
		if (seen.has(id)) return false;
		seen.add(id);
		order.push(id);
		if (order.length > limit) {
			const oldest = order.shift();
			if (oldest !== undefined) seen.delete(oldest);
		}
		return true;
	};
}

export type WebhookDecision =
	| { kind: "trigger"; trigger: IssueTrigger }
	| { kind: "ignore"; reason: string };

/**
 * Decide what a webhook delivery means. Only one shape triggers a run: an
 * `issues` delivery with action `labeled`, where the added label is the
 * trigger label and the issue is open. The bot never adds labels itself, so
 * a re-label after a finished run is an intentional rerun.
 */
export function decideWebhook(
	event: string | undefined,
	body: string,
	triggerLabel: string,
	allowedRepos?: readonly string[],
): WebhookDecision {
	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		return { kind: "ignore", reason: "payload is not JSON" };
	}
	if (event === "ping") return { kind: "ignore", reason: "ping" };
	if (event !== "issues") return { kind: "ignore", reason: `event ${event ?? "(missing)"}` };
	const delivery = payload as {
		action?: string;
		label?: { name?: string };
		issue?: { number?: number; state?: string };
		repository?: { full_name?: string };
	};
	if (delivery.action !== "labeled") return { kind: "ignore", reason: `action ${delivery.action ?? "(missing)"}` };
	if (delivery.label?.name !== triggerLabel) {
		return { kind: "ignore", reason: `label ${delivery.label?.name ?? "(missing)"} is not "${triggerLabel}"` };
	}
	if (typeof delivery.issue?.number !== "number") return { kind: "ignore", reason: "no issue number" };
	if (delivery.issue.state !== "open") return { kind: "ignore", reason: `issue is ${delivery.issue.state ?? "unknown"}` };
	const repo = delivery.repository?.full_name;
	if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { kind: "ignore", reason: "no repository full_name" };
	if (allowedRepos && allowedRepos.length > 0 && !allowedRepos.includes(repo)) {
		return { kind: "ignore", reason: `repository ${repo} is not allowed` };
	}
	return { kind: "trigger", trigger: { repo, issue: delivery.issue.number } };
}
