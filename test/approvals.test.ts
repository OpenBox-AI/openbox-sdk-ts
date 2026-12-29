import { describe, expect, it } from "vitest";

import { CoreAdapter } from "../src/adapters/index.js";
import { ApprovalPoller, type ApprovalPollerOptions } from "../src/approvals/index.js";
import type { OpenBoxClient } from "../src/client/index.js";
import { ActivityContext } from "../src/contracts/context.js";
import { ApprovalResult, EvaluationResult, Verdict } from "../src/contracts/results.js";
import { ApprovalRejectedError, ApprovalTimeoutError, GovernanceRefusalError } from "../src/errors/index.js";

/** Fake client exposing only pollApproval — the sole surface ApprovalPoller uses. */
function fakeClient(
  pollApproval: (
    workflowId: string,
    runId: string,
    activityId: string,
    signal?: AbortSignal
  ) => Promise<ApprovalResult | null>
): OpenBoxClient {
  return { pollApproval } as unknown as OpenBoxClient;
}

const PENDING = ApprovalResult.fromDict({ verdict: "require_approval" });

describe("ApprovalPoller.waitForDecision", () => {
  it("returns the result once a terminal decision arrives", async () => {
    const poller = new ApprovalPoller(
      fakeClient(() => Promise.resolve(ApprovalResult.fromDict({ action: "allow" }))),
      { pollIntervalMs: 1 }
    );
    const result = await poller.waitForDecision("wf", "run", "act");
    expect(result.allowShaped).toBe(true);
  });

  it("a poll that throws (a Core refusal) ends the wait with that error at once, not as a failed poll", async () => {
    let polls = 0;
    const refusal = new GovernanceRefusalError("quota exceeded", {
      httpStatus: 402,
      refusalReason: "QUOTA_EXCEEDED",
      upgradeUrl: null
    });
    const poller = new ApprovalPoller(
      fakeClient(() => {
        polls += 1;
        return Promise.reject(refusal);
      }),
      { pollIntervalMs: 1, maxConsecutiveFailures: 1000 }
    );
    await expect(poller.waitForDecision("wf", "run", "act")).rejects.toBe(refusal);
    expect(polls).toBe(1);
  });

  it("raises ApprovalTimeoutError after N consecutive poll failures (Core unreachable)", async () => {
    const poller = new ApprovalPoller(fakeClient(() => Promise.resolve(null)), {
      pollIntervalMs: 1,
      maxConsecutiveFailures: 3
    });
    await expect(poller.waitForDecision("wf", "run", "act")).rejects.toBeInstanceOf(
      ApprovalTimeoutError
    );
  });

  it("raises ApprovalTimeoutError when the max-wait budget is exceeded while pending", async () => {
    const poller = new ApprovalPoller(
      fakeClient(() => Promise.resolve(ApprovalResult.fromDict({ verdict: "require_approval" }))),
      { pollIntervalMs: 2, maxWaitMs: 8 }
    );
    await expect(poller.waitForDecision("wf", "run", "act")).rejects.toBeInstanceOf(
      ApprovalTimeoutError
    );
  });
});

describe("ApprovalPoller.waitForDecision — abortSignal (shutdown cancellation)", () => {
  it("rejects immediately with the fail-safe ApprovalRejectedError when already aborted before the wait starts — no poll at all", async () => {
    const controller = new AbortController();
    controller.abort();
    let pollCount = 0;
    const poller = new ApprovalPoller(
      fakeClient(() => {
        pollCount += 1;
        return Promise.resolve(PENDING);
      }),
      { pollIntervalMs: 1, abortSignal: controller.signal }
    );

    await expect(poller.waitForDecision("wf", "run", "act")).rejects.toBeInstanceOf(
      ApprovalRejectedError
    );
    expect(pollCount).toBe(0);
  });

  it("aborts mid-wait (during sleep) and rejects promptly — the tool must not run", async () => {
    const controller = new AbortController();
    let pollCount = 0;
    const poller = new ApprovalPoller(
      // Always pending — the wait never settles on its own, so the only way
      // this promise resolves/rejects is the abort below (or a hang, if buggy).
      fakeClient(() => {
        pollCount += 1;
        return Promise.resolve(PENDING);
      }),
      { pollIntervalMs: 1000, abortSignal: controller.signal } // long interval: still asleep when we abort
    );

    const pending = poller.waitForDecision("wf", "run", "act");
    // Give the loop a moment to finish its first poll and settle into
    // `sleep(1000)` — 10ms is well inside that window, so the abort below
    // lands mid-sleep, not before the first poll.
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(ApprovalRejectedError);
    await expect(pending).rejects.toThrow(/approval wait aborted/);
    expect(pollCount).toBe(1); // no further poll is issued after the abort
  });
});

describe("ApprovalPoller.waitForDecision — per-call signal", () => {
  it("cancels only the wait it was passed to, failing safe; the poller's other waits go on", async () => {
    let polls = 0;
    const poller = new ApprovalPoller(
      fakeClient(() => {
        polls += 1;
        return Promise.resolve(polls < 6 ? PENDING : ApprovalResult.fromDict({ action: "allow" }));
      }),
      { pollIntervalMs: 20 }
    );
    const controller = new AbortController();
    const cancelled = poller.waitForDecision("wf", "run", "act-1", null, controller.signal);
    const other = poller.waitForDecision("wf", "run", "act-2");
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();

    await expect(cancelled).rejects.toBeInstanceOf(ApprovalRejectedError);
    await expect(other).resolves.toMatchObject({ allowShaped: true });
  });
});

describe("ApprovalPoller.waitForDecision — the approval's own expiry is the default bound", () => {
  const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
  const pendingUntil = (iso: string): ApprovalResult =>
    ApprovalResult.fromDict({ action: "require-approval", approval_expiration_time: iso });

  it("keeps waiting past the fallback limit while Core's expiry is still ahead, then returns the decision", async () => {
    const expiry = inMs(60_000);
    let polls = 0;
    const poller = new ApprovalPoller(
      fakeClient(() => {
        polls += 1;
        // Still pending well past the 5 ms fallback, then approved.
        return Promise.resolve(
          polls < 15 ? pendingUntil(expiry) : ApprovalResult.fromDict({ action: "allow" })
        );
      }),
      { pollIntervalMs: 1, fallbackMaxWaitMs: 5 }
    );
    const result = await poller.waitForDecision("wf", "run", "act", expiry);
    expect(result.allowShaped).toBe(true);
    expect(polls).toBe(15);
  });

  it("ends as EXPIRED (not a client timeout) when Core's expiry passes and polls keep failing", async () => {
    const poller = new ApprovalPoller(fakeClient(() => Promise.resolve(null)), {
      pollIntervalMs: 2,
      fallbackMaxWaitMs: 5,
      maxConsecutiveFailures: 1000
    });
    const result = await poller.waitForDecision("wf", "run", "act", inMs(20));
    expect(result.expired).toBe(true);
    expect(result.isPending()).toBe(false);
    expect(result.allowShaped).toBe(false);
  });

  it("applies the fallback limit only when Core reported no expiry", async () => {
    const poller = new ApprovalPoller(fakeClient(() => Promise.resolve(PENDING)), {
      pollIntervalMs: 1,
      fallbackMaxWaitMs: 5
    });
    await expect(poller.waitForDecision("wf", "run", "act", null)).rejects.toBeInstanceOf(
      ApprovalTimeoutError
    );
  });

  it("a poll that moves the expiry later keeps the wait alive past the verdict's original expiry", async () => {
    let polls = 0;
    const poller = new ApprovalPoller(
      fakeClient(() => {
        polls += 1;
        // The first poll pushes the expiry a minute out; the decision arrives
        // well after the verdict's own 30 ms expiry has passed.
        if (polls === 1) return Promise.resolve(pendingUntil(inMs(60_000)));
        return Promise.resolve(polls < 25 ? PENDING : ApprovalResult.fromDict({ action: "allow" }));
      }),
      { pollIntervalMs: 5 }
    );
    const result = await poller.waitForDecision("wf", "run", "act", inMs(30));
    expect(result.allowShaped).toBe(true);
    expect(polls).toBe(25);
  });

  it("a caller-set limit wins over a later expiry and says the approval is still pending", async () => {
    const poller = new ApprovalPoller(
      fakeClient(() => Promise.resolve(pendingUntil(inMs(60_000)))),
      { pollIntervalMs: 1, maxWaitMs: 10 }
    );
    const error = await poller.waitForDecision("wf", "run", "act", inMs(60_000)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApprovalTimeoutError);
    expect((error as ApprovalTimeoutError).maxWaitMs).toBe(10);
    expect((error as Error).message).toContain("still pending on the OpenBox platform");
  });
});

describe("ApprovalPoller.waitForDecision — a decision after the client limit or a cancel never runs the operation", () => {
  const ALLOW = ApprovalResult.fromDict({ action: "allow" });
  const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  type Poll = (poll: number, signal: AbortSignal | undefined) => Promise<ApprovalResult | null>;

  /** Gate one operation through CoreAdapter, the way the runtime does, and count its executions. */
  async function gate(
    poll: Poll,
    options: ApprovalPollerOptions,
    { expiresAt = null, signal }: { expiresAt?: string | null; signal?: AbortSignal } = {}
  ): Promise<{ executions: number; polls: number; error: unknown; elapsedMs: number }> {
    let polls = 0;
    const poller = new ApprovalPoller(
      fakeClient((_workflowId, _runId, _activityId, pollSignal) => {
        polls += 1;
        return poll(polls, pollSignal);
      }),
      options
    );
    const verdict = new EvaluationResult();
    verdict.verdict = Verdict.REQUIRE_APPROVAL;
    verdict.approvalExpirationTime = expiresAt;
    const context = new ActivityContext({ workflowId: "wf", runId: "run", activityId: "act", activityType: "tool" });
    let executions = 0;
    let error: unknown = null;
    const started = performance.now();
    try {
      await new CoreAdapter({ approvalPoller: poller }).handleApproval(verdict, context, signal);
      executions += 1;
    } catch (e) {
      error = e;
    }
    return { executions, polls, error, elapsedMs: performance.now() - started };
  }

  /** Like the real client: the in-flight request rejects when its signal aborts. */
  const abortable = (ms: number, result: ApprovalResult, signal: AbortSignal | undefined): Promise<ApprovalResult> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(result), ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("This operation was aborted", "AbortError"));
      });
    });

  it.each([
    ["maxWaitMs", { maxWaitMs: 10 }],
    ["fallbackMaxWaitMs, no Core expiry", { fallbackMaxWaitMs: 10 }]
  ])("%s cuts the sleep short: an ALLOW waiting behind a long interval is not picked up", async (_name, limit) => {
    const run = await gate((n) => Promise.resolve(n === 1 ? PENDING : ALLOW), { pollIntervalMs: 400, ...limit });
    expect(run.executions).toBe(0);
    expect(run.error).toBeInstanceOf(ApprovalTimeoutError);
    expect((run.error as ApprovalTimeoutError).maxWaitMs).toBe(10);
    expect(run.elapsedMs).toBeLessThan(300);
  });

  it.each([
    ["maxWaitMs", { maxWaitMs: 10 }],
    ["fallbackMaxWaitMs, no Core expiry", { fallbackMaxWaitMs: 10 }]
  ])("%s aborts a poll in flight", async (_name, limit) => {
    const run = await gate((_n, signal) => abortable(400, ALLOW, signal), { pollIntervalMs: 1, ...limit });
    expect(run).toMatchObject({ executions: 0, polls: 1 });
    expect(run.error).toBeInstanceOf(ApprovalTimeoutError);
    expect(run.elapsedMs).toBeLessThan(300);
  });

  it("rejects an ALLOW that comes back after the limit even when the transport ignored the abort", async () => {
    const run = await gate(() => pause(40).then(() => ALLOW), { pollIntervalMs: 1, maxWaitMs: 10 });
    expect(run).toMatchObject({ executions: 0, polls: 1 });
    expect(run.error).toBeInstanceOf(ApprovalTimeoutError);
  });

  it("a cancel that lands while the poll completes wins over its ALLOW", async () => {
    const controller = new AbortController();
    const run = await gate(
      () => {
        controller.abort();
        return Promise.resolve(ALLOW);
      },
      { pollIntervalMs: 1 },
      { signal: controller.signal }
    );
    expect(run).toMatchObject({ executions: 0, polls: 1 });
    expect(run.error).toBeInstanceOf(ApprovalRejectedError);
    expect((run.error as Error).message).toMatch(/approval wait aborted/);
  });

  it("a cancel during a limited poll reports the cancel, not the limit", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const run = await gate(
      (_n, signal) => abortable(1000, ALLOW, signal),
      { pollIntervalMs: 1, maxWaitMs: 500 },
      { signal: controller.signal }
    );
    expect(run.executions).toBe(0);
    expect(run.error).toBeInstanceOf(ApprovalRejectedError);
  });

  it("an expiry reported by the first poll lifts the fallback limit for the sleep and every later poll", async () => {
    const run = await gate(
      (n, signal) =>
        n === 1
          ? Promise.resolve(ApprovalResult.fromDict({ action: "require_approval", approval_expiration_time: inMs(60_000) }))
          : abortable(60, ALLOW, signal),
      { pollIntervalMs: 60, fallbackMaxWaitMs: 40 }
    );
    expect(run).toMatchObject({ executions: 1, polls: 2, error: null });
    expect(run.elapsedMs).toBeGreaterThan(80);
  });

  it("accepts an ALLOW that arrives after Core's expiry while the caller's own limit is still open", async () => {
    const run = await gate(
      () => pause(40).then(() => ApprovalResult.fromDict({ action: "allow", expired: true })),
      { pollIntervalMs: 1, maxWaitMs: 5000 },
      { expiresAt: inMs(10) }
    );
    expect(run).toMatchObject({ executions: 1, polls: 1, error: null });
  });

  it("a limit beyond the largest timer delay does not abort the poll at once", async () => {
    for (const maxWaitMs of [2 ** 31, Number.POSITIVE_INFINITY]) {
      const run = await gate((_n, signal) => abortable(20, ALLOW, signal), { pollIntervalMs: 1, maxWaitMs });
      expect(run).toMatchObject({ executions: 1, error: null });
    }
  });
});
