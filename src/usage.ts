/**
 * Usage accounting for the worker: incremental token totals across session
 * messages, USD cost estimated from catalog rates, and the rate extraction
 * from a pi model's cost entry. The provider-reported cost is carried as a
 * cross-check value only — the budget gate never depends on it (many custom
 * models.json entries have no pricing, which would make the gate dead).
 */

/** Token counters as reported per assistant message. */
export interface UsageMessage {
	role: string;
	usage?: {
		cost?: { total?: number };
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
}

export interface UsageTotals {
	/** Sum of provider-reported billed cost; cross-check only, never gated on. */
	costUsd: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** Token prices in USD per million tokens. */
export interface TokenRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * Rates from a pi model's catalog cost entry ($/Mtok). Undefined when the
 * entry is absent or all zeros — the model has no usable pricing.
 */
export function ratesFromModelCost(
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined,
): TokenRates | undefined {
	if (!cost) return undefined;
	const rates = { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite };
	const sum = rates.input + rates.output + rates.cacheRead + rates.cacheWrite;
	return Number.isFinite(sum) && sum > 0 ? rates : undefined;
}

/** USD cost for token totals at the given rates. */
export function estimateCostUsd(totals: UsageTotals, rates: TokenRates): number {
	return (
		(totals.input * rates.input +
			totals.output * rates.output +
			totals.cacheRead * rates.cacheRead +
			totals.cacheWrite * rates.cacheWrite) /
		1_000_000
	);
}

/** All tokens that were billed or processed, for pricing-free budget caps. */
export function totalTokens(totals: UsageTotals): number {
	return totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
}

/**
 * Folds usage incrementally: each call processes only the messages appended
 * since the previous call, so per-event accounting stays O(1) regardless of
 * conversation length.
 */
export class UsageTracker {
	private nextIndex = 0;
	private totals: UsageTotals = { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	/** Index of the next message to fold into the totals. */
	get processedCount(): number {
		return this.nextIndex;
	}

	/** Fold in only the new messages and return the cumulative totals. */
	update(messages: readonly UsageMessage[]): UsageTotals {
		// A shorter array means the session was rebuilt (compaction): messages
		// that were already counted are gone. Keep the cumulative totals and
		// skip the rebuilt prefix instead of resetting — resetting would forget
		// spend and relax the budget gate. The prefix is skipped because it may
		// contain messages already counted before the rebuild.
		if (messages.length < this.nextIndex) {
			this.nextIndex = messages.length;
		}
		while (this.nextIndex < messages.length) {
			const message = messages[this.nextIndex];
			this.nextIndex++;
			if (message.role !== "assistant") continue;
			const usage = message.usage;
			if (!usage) continue;
			this.totals.costUsd += usage.cost?.total ?? 0;
			this.totals.input += usage.input ?? 0;
			this.totals.output += usage.output ?? 0;
			this.totals.cacheRead += usage.cacheRead ?? 0;
			this.totals.cacheWrite += usage.cacheWrite ?? 0;
		}
		return { ...this.totals };
	}
}
