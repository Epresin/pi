// A wait observes the uncommitted queue rather than maintaining a second unread counter.
import { describe, expect, it, vi } from "vitest";
import { agentDepth, joinChildAgentPath, resolveAgentReference } from "../../src/extensions/subagents/agent-path.ts";
import { AgentMailbox, noticeFor } from "../../src/extensions/subagents/mailbox.ts";

describe("agent mail", () => {
	it("retains later mail when acknowledging a previous batch", async () => {
		const inbox = new AgentMailbox();
		const first = noticeFor("/root/first", "/root", "message", "one");
		const second = noticeFor("/root/second", "/root", "final_answer", "two");
		const wait = inbox.wait();
		inbox.enqueue(first);
		expect((await wait).senders).toEqual(["/root/first"]);
		expect(inbox.wakesRoot).toBe(false);
		const batch = inbox.message();
		inbox.enqueue(second);
		expect(inbox.wakesRoot).toBe(true);
		inbox.acknowledge(batch.details.notices.map((n) => n.key));
		expect((await inbox.wait()).senders).toEqual(["/root/second"]);
		inbox.acknowledge([second.key]);
		expect(inbox.messages).toHaveLength(0);
	});
	it("handles a cancelled wait without losing the next notification", async () => {
		const inbox = new AgentMailbox();
		const abort = new AbortController();
		const first = inbox.wait(10000, abort.signal);
		const other = inbox.wait();
		abort.abort();
		inbox.enqueue(noticeFor("/root", "/root/test", "message", "news"));
		expect((await first).status).toBe("interrupted");
		expect((await other).status).toBe("updated");
	});
	it("preserves timeout clamping and limits", async () => {
		vi.useFakeTimers();
		try {
			const inbox = new AgentMailbox();
			const wait = inbox.wait(1);
			await vi.advanceTimersByTimeAsync(10000);
			expect(await wait).toMatchObject({
				status: "timeout",
				timed_out: true,
				message: expect.stringContaining("minimum"),
			});
			await expect(inbox.wait(0)).rejects.toThrow("positive integer");
			await expect(inbox.wait(3600001)).rejects.toThrow("maximum");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("agent addressing", () => {
	it("resolves relative and absolute tasks without escaping the tree", () => {
		expect(joinChildAgentPath("/root", "a")).toBe("/root/a");
		expect(resolveAgentReference("/root/a", "b")).toBe("/root/a/b");
		expect(resolveAgentReference("/root/a", "/root/b")).toBe("/root/b");
		expect(agentDepth("/root/a/b")).toBe(2);
		for (const name of ["", "../b", "/other", "a/", "root"])
			expect(() => resolveAgentReference("/root", name)).toThrow();
	});
});
