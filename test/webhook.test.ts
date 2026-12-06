import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDeliveryDeduper, decideWebhook, verifySignature } from "../src/webhook.ts";

const SECRET = "hook-secret";

function signed(body: string, secret = SECRET): string {
	return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

function issuePayload(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		action: "labeled",
		label: { name: "issuepilot" },
		issue: { number: 42, state: "open" },
		repository: { full_name: "owner/repo" },
		...overrides,
	});
}

describe("webhook signature verification", () => {
	it("accepts a valid sha256 signature", () => {
		const body = issuePayload();
		expect(verifySignature(body, signed(body), SECRET)).toBe(true);
	});

	it("verifies the raw bytes, not a decoded string", () => {
		const payload = Buffer.from('{"name":"caf\u00e9"}', "utf8");
		const signature = `sha256=${createHmac("sha256", SECRET).update(payload).digest("hex")}`;
		expect(verifySignature(payload, signature, SECRET)).toBe(true);
		expect(verifySignature(Buffer.from(payload).fill(0, 0, 1), signature, SECRET)).toBe(false);
	});

	it("rejects a signature computed over a different payload", () => {
		expect(verifySignature(issuePayload(), signed(issuePayload({ action: "closed" })), SECRET)).toBe(false);
	});

	it("rejects a signature from the wrong secret", () => {
		const body = issuePayload();
		expect(verifySignature(body, signed(body, "other-secret"), SECRET)).toBe(false);
	});

	it("rejects missing, malformed, and non-sha256 headers", () => {
		const body = issuePayload();
		expect(verifySignature(body, undefined, SECRET)).toBe(false);
		expect(verifySignature(body, "", SECRET)).toBe(false);
		expect(verifySignature(body, "sha256=deadbeef", SECRET)).toBe(false);
		expect(verifySignature(body, "sha1=abcdef", SECRET)).toBe(false);
		expect(verifySignature(body, "not-a-signature", SECRET)).toBe(false);
	});
});

describe("delivery deduplication", () => {
	it("accepts a new delivery ID once and rejects repeats", () => {
		const remember = createDeliveryDeduper();
		expect(remember("delivery-1")).toBe(true);
		expect(remember("delivery-1")).toBe(false);
		expect(remember("delivery-2")).toBe(true);
	});

	it("drops the oldest ID when the history limit is reached", () => {
		const remember = createDeliveryDeduper(2);
		expect(remember("a")).toBe(true);
		expect(remember("b")).toBe(true);
		expect(remember("c")).toBe(true);
		expect(remember("b")).toBe(false);
		expect(remember("a")).toBe(true);
	});

	it("rejects empty and oversized delivery IDs", () => {
		const remember = createDeliveryDeduper();
		expect(remember("")).toBe(false);
		expect(remember("x".repeat(201))).toBe(false);
	});
});

describe("webhook trigger decision", () => {
	it("triggers on issues.labeled with the trigger label on an open issue", () => {
		const decision = decideWebhook("issues", issuePayload(), "issuepilot");
		expect(decision).toEqual({ kind: "trigger", trigger: { repo: "owner/repo", issue: 42 } });
	});

	it("ignores a different label", () => {
		const decision = decideWebhook("issues", issuePayload({ label: { name: "bug" } }), "issuepilot");
		expect(decision).toMatchObject({ kind: "ignore" });
	});

	it("ignores non-labeled actions and non-issues events", () => {
		expect(decideWebhook("issues", issuePayload({ action: "opened" }), "issuepilot")).toMatchObject({ kind: "ignore" });
		expect(decideWebhook("issues", issuePayload({ action: "unlabeled" }), "issuepilot")).toMatchObject({ kind: "ignore" });
		expect(decideWebhook("push", issuePayload(), "issuepilot")).toMatchObject({ kind: "ignore" });
		expect(decideWebhook(undefined, issuePayload(), "issuepilot")).toMatchObject({ kind: "ignore" });
	});

	it("ignores ping and malformed payloads", () => {
		expect(decideWebhook("ping", issuePayload(), "issuepilot")).toMatchObject({ kind: "ignore", reason: "ping" });
		expect(decideWebhook("issues", "not json", "issuepilot")).toMatchObject({ kind: "ignore" });
	});

	it("honours an allowlist of repositories", () => {
		const body = issuePayload();
		expect(decideWebhook("issues", body, "issuepilot", ["owner/repo", "other/repo"])).toEqual({
			kind: "trigger",
			trigger: { repo: "owner/repo", issue: 42 },
		});
		expect(decideWebhook("issues", body, "issuepilot", ["trusted/repo"])).toEqual({
			kind: "ignore",
			reason: "repository owner/repo is not allowed",
		});
		expect(decideWebhook("issues", body, "issuepilot", [])).toMatchObject({ kind: "trigger" });
	});

	it("ignores closed issues and missing or malformed repository info", () => {
		expect(decideWebhook("issues", issuePayload({ issue: { number: 42, state: "closed" } }), "issuepilot")).toMatchObject({
			kind: "ignore",
		});
		expect(decideWebhook("issues", issuePayload({ issue: { state: "open" } }), "issuepilot")).toMatchObject({ kind: "ignore" });
		expect(decideWebhook("issues", issuePayload({ repository: { full_name: "not-a-repo-ref" } }), "issuepilot")).toMatchObject({
			kind: "ignore",
		});
		expect(decideWebhook("issues", issuePayload({ repository: undefined }), "issuepilot")).toMatchObject({ kind: "ignore" });
	});
});
