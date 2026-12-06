import { describe, expect, it } from "vitest";
import { estimateCostUsd, ratesFromModelCost, totalTokens, type UsageMessage, UsageTracker } from "../src/usage.ts";

function assistantMessage(tokens: { input: number; output: number }): UsageMessage {
	return {
		role: "assistant",
		usage: { cost: { total: 0.01 }, input: tokens.input, output: tokens.output, cacheRead: 0, cacheWrite: 0 },
	};
}

function userMessage(): UsageMessage {
	return { role: "user" };
}

describe("usage accounting", () => {
	it("folds each message exactly once across repeated updates", () => {
		const tracker = new UsageTracker();
		const messages: UsageMessage[] = [];
		for (let i = 0; i < 1200; i++) messages.push(i % 2 === 0 ? assistantMessage({ input: 100, output: 20 }) : userMessage());

		let totals = tracker.update(messages.slice(0, 1));
		for (let end = 2; end <= messages.length; end++) {
			totals = tracker.update(messages.slice(0, end));
		}

		// Linear accumulation: 1200 messages processed, not one fold per event over the whole array.
		expect(tracker.processedCount).toBe(1200);
		expect(totals.input).toBe(600 * 100);
		expect(totals.output).toBe(600 * 20);
		expect(totals.costUsd).toBeCloseTo(600 * 0.01);
	});

	it("repeats totals for idempotent updates with an unchanged message list", () => {
		const tracker = new UsageTracker();
		const messages = [assistantMessage({ input: 100, output: 20 })];
		const first = tracker.update(messages);
		const second = tracker.update(messages);
		expect(tracker.processedCount).toBe(1);
		expect(second).toEqual(first);
	});

	it("keeps cumulative totals when compaction shrinks the message array", () => {
		const tracker = new UsageTracker();
		const before = tracker.update([assistantMessage({ input: 100, output: 20 }), assistantMessage({ input: 100, output: 20 })]);
		expect(before.input).toBe(200);

		// Compaction replaced the history with a shorter array: the spend already
		// observed must not be forgotten, or the budget gate would relax.
		const afterShrink = tracker.update([assistantMessage({ input: 50, output: 10 })]);
		expect(tracker.processedCount).toBe(1);
		expect(afterShrink.input).toBe(200);
		expect(afterShrink.output).toBe(40);

		// Messages appended after the rebuilt prefix are still counted.
		const afterAppend = tracker.update([assistantMessage({ input: 50, output: 10 }), assistantMessage({ input: 30, output: 5 })]);
		expect(afterAppend.input).toBe(230);
		expect(afterAppend.output).toBe(45);
	});

	it("estimates cost from rates in USD per million tokens", () => {
		const totals = { costUsd: 99, input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0 };
		expect(estimateCostUsd(totals, { input: 3, output: 12, cacheRead: 0, cacheWrite: 0 })).toBe(9);
		expect(totalTokens(totals)).toBe(1_500_000);
	});

	it("extracts rates only when the model cost entry is present and non-zero", () => {
		expect(ratesFromModelCost(undefined)).toBeUndefined();
		expect(ratesFromModelCost({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeUndefined();
		expect(ratesFromModelCost({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 3.75,
		});
	});
});
