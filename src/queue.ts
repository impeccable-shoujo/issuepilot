/**
 * In-process serial task queue for the webhook server: one fix run at a time,
 * duplicate triggers (same repo#issue already queued or running) rejected.
 * Pure task-orchestration logic — no I/O — so tests can drive it directly.
 */

export type EnqueueResult = "queued" | "duplicate" | "full";

/** Maximum number of tasks waiting behind the running one. */
export const DEFAULT_MAX_PENDING = 100;

export class TaskQueue {
	private readonly pending: Array<{ key: string; task: () => Promise<void> }> = [];
	private readonly activeKeys = new Set<string>();
	private runningKey: string | undefined;
	private draining = false;
	private waiters: Array<() => void> = [];
	private readonly onError: (key: string, error: unknown) => void;
	private readonly maxPending: number;

	/**
	 * @param onError called when a task throws; the queue keeps draining.
	 * @param maxPending cap on queued (not running) tasks; beyond it enqueue returns "full".
	 */
	constructor(onError: (key: string, error: unknown) => void = () => undefined, maxPending = DEFAULT_MAX_PENDING) {
		this.onError = onError;
		this.maxPending = maxPending;
	}

	/**
	 * Enqueue a task under `key`. Returns "duplicate" when a task with the same
	 * key is already queued or running, and "full" when the pending backlog is
	 * at its cap.
	 */
	enqueue(key: string, task: () => Promise<void>): EnqueueResult {
		if (this.activeKeys.has(key)) return "duplicate";
		if (this.pending.length >= this.maxPending) return "full";
		this.activeKeys.add(key);
		this.pending.push({ key, task });
		void this.drain();
		return "queued";
	}

	/** Keys of tasks that are queued or running right now, in processing order. */
	active(): string[] {
		return [...(this.runningKey !== undefined ? [this.runningKey] : []), ...this.pending.map((entry) => entry.key)];
	}

	/** Resolves when nothing is queued or running. */
	idle(): Promise<void> {
		if (this.pending.length === 0 && this.runningKey === undefined) return Promise.resolve();
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	private async drain(): Promise<void> {
		if (this.draining) return;
		this.draining = true;
		try {
			while (this.pending.length > 0) {
				const entry = this.pending.shift();
				if (!entry) break;
				this.runningKey = entry.key;
				try {
					await entry.task();
				} catch (error) {
					this.onError(entry.key, error);
				} finally {
					this.runningKey = undefined;
					this.activeKeys.delete(entry.key);
				}
			}
		} finally {
			this.draining = false;
			if (this.pending.length === 0 && this.runningKey === undefined) {
				for (const waiter of this.waiters.splice(0)) waiter();
			}
		}
	}
}
