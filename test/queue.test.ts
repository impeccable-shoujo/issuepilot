import { describe, expect, it, vi } from "vitest";
import { TaskQueue } from "../src/queue.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((resolveIt) => {
		resolve = resolveIt;
	});
	return { promise, resolve };
}

describe("task queue", () => {
	it("runs tasks serially in enqueue order", async () => {
		const queue = new TaskQueue();
		const order: string[] = [];
		const release = deferred();
		queue.enqueue("a", async () => {
			order.push("a-start");
			await release.promise;
			order.push("a-end");
		});
		queue.enqueue("b", async () => {
			order.push("b");
		});
		release.resolve();
		await queue.idle();
		expect(order).toEqual(["a-start", "a-end", "b"]);
	});

	it("rejects a duplicate key while queued or running, then accepts it again once done", async () => {
		const queue = new TaskQueue();
		const release = deferred();
		expect(queue.enqueue("a", () => release.promise)).toBe("queued");
		expect(queue.enqueue("a", async () => undefined)).toBe("duplicate");
		expect(queue.active()).toEqual(["a"]);
		release.resolve();
		await queue.idle();
		expect(queue.active()).toEqual([]);
		expect(queue.enqueue("a", async () => undefined)).toBe("queued");
		await queue.idle();
	});

	it("keeps draining after a task throws and reports the error", async () => {
		const onError = vi.fn();
		const queue = new TaskQueue(onError);
		const ran: string[] = [];
		queue.enqueue("bad", async () => {
			throw new Error("boom");
		});
		queue.enqueue("good", async () => {
			ran.push("good");
		});
		await queue.idle();
		expect(ran).toEqual(["good"]);
		expect(onError).toHaveBeenCalledWith("bad", expect.any(Error));
	});

	it("reports queued and running keys in processing order", async () => {
		const queue = new TaskQueue();
		const release = deferred();
		queue.enqueue("first", () => release.promise);
		queue.enqueue("second", async () => undefined);
		expect(queue.active()).toEqual(["first", "second"]);
		release.resolve();
		await queue.idle();
		expect(queue.active()).toEqual([]);
	});

	it("rejects a new key when the pending backlog is at its cap", async () => {
		const release = deferred();
		const queue = new TaskQueue(undefined, 1);
		expect(queue.enqueue("a", () => release.promise)).toBe("queued");
		expect(queue.enqueue("b", async () => undefined)).toBe("queued");
		expect(queue.enqueue("c", async () => undefined)).toBe("full");
		release.resolve();
		await queue.idle();
		expect(queue.enqueue("c", async () => undefined)).toBe("queued");
		await queue.idle();
	});
});
