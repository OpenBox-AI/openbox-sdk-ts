/**
 * Approval polling orchestration on top of `OpenBoxClient.pollApproval`.
 *
 * Owns the poll loop (interval/backoff), timeout budget, and a consecutive-
 * failure ceiling — but imposes NO framework retry strategy: adapters that drive
 * their own approval UX call `client.pollApproval` directly and skip this module.
 *
 * How long it waits: until Core decides (approved / rejected) or the approval
 * expires. The approval's lifetime is Core's — the rule's approval timeout,
 * reported as `approval_expiration_time` on the evaluate verdict and on every
 * poll — so by default the client waits exactly that long. Core sets that
 * timeout per agent with no upper bound, and a poll may move it later, so
 * there is NO absolute ceiling unless the caller sets `maxWaitMs`;
 * `fallbackMaxWaitMs` bounds the wait only when Core reported no expiry at
 * all. A caller cancels one wait with the `signal` argument of
 * `waitForDecision` (or every wait with the `abortSignal` option).
 *
 * Terminal semantics:
 * - allow-shaped        → return the ApprovalResult (approved)
 * - blocking / expired  → return the ApprovalResult (caller inspects isBlocking/expired)
 * - Core's expiry passed with no terminal answer (poll failing, or the poll
 *   omitted the time) → return an `expired` ApprovalResult
 * - client limit hit    → throw ApprovalTimeoutError (the approval is STILL
 *   pending on the platform; fail closed — the operation does not run). The
 *   limit cuts short a sleep or a poll in flight, and like a cancel it wins
 *   over a decision that arrives after it. Core's expiry does not: a decision
 *   Core still returns after it is accepted while the client limit is open
 * - poll failure (null) → still pending; keep polling
 */

import { parseApprovalExpiration, type OpenBoxClient } from "../client/index.js";
import { ApprovalResult } from "../contracts/results.js";
import { ApprovalRejectedError, ApprovalTimeoutError } from "../errors/index.js";

export interface ApprovalPollerOptions {
  pollIntervalMs?: number;
  /**
   * Caller-set client-side wait limit. When reached while Core still reports
   * the approval pending, the wait throws `ApprovalTimeoutError` (fail closed);
   * no decision is accepted after it (`0` accepts none).
   * `null`/unset = no caller limit: wait for Core's decision or expiry, which
   * has no upper bound — this is the only absolute ceiling.
   */
  maxWaitMs?: number | null;
  /**
   * Limit applied only when `maxWaitMs` is unset AND Core reported no
   * `approval_expiration_time`, so an approval with no known lifetime cannot
   * hang the caller forever. An expiry reported by a poll that answers within
   * the limit lifts it. `null`/unset = none.
   */
  fallbackMaxWaitMs?: number | null;
  backoffMultiplier?: number; // 1.0 = constant interval
  maxIntervalMs?: number;
  maxConsecutiveFailures?: number;
  /**
   * Abort every in-flight wait (e.g., controller shutdown). One wait is
   * cancelled with `waitForDecision`'s `signal` argument instead; either one
   * aborts. Checked at the top of each poll loop iteration and threaded into
   * both `sleep` (interrupts a parked wait instead of waiting it out) and
   * `client.pollApproval` (aborts the in-flight fetch). Fails SAFE on abort —
   * throws `ApprovalRejectedError`, never treats the abort as a transient poll
   * failure to retry.
   */
  abortSignal?: AbortSignal;
}

/**
 * Keep the timer referenced while an operation awaits approval: a pending
 * Promise alone does not keep Node alive. An abort clears the timer and rejects
 * immediately instead of waiting out the full interval.
 */
function sleep(ms: number, abortSignal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new Error("sleep aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("sleep aborted"));
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The longest delay a Node timer holds; a larger one fires after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Whole ms left of `limitMs` counted from `startedAt` (never negative, always a valid timer delay). */
function remainingMs(limitMs: number, startedAt: number): number {
  return Math.min(Math.max(0, Math.ceil(startedAt + limitMs - performance.now())), MAX_TIMER_MS);
}

export class ApprovalPoller {
  private readonly client: OpenBoxClient;
  private readonly intervalMs: number;
  private readonly maxWaitMs: number | null;
  private readonly fallbackMaxWaitMs: number | null;
  private readonly backoff: number;
  private readonly maxIntervalMs: number;
  // A genuine PENDING may legitimately wait forever (maxWaitMs bounds it), but
  // an UNREACHABLE Core must not hang the governed thread indefinitely: N
  // consecutive poll failures raise ApprovalTimeoutError (fail-safe — the
  // operation does not run).
  private readonly maxConsecutiveFailures: number;
  private readonly abortSignal: AbortSignal | undefined;

  constructor(client: OpenBoxClient, options: ApprovalPollerOptions = {}) {
    this.client = client;
    this.intervalMs = options.pollIntervalMs ?? 5000;
    this.maxWaitMs = options.maxWaitMs ?? null;
    this.fallbackMaxWaitMs = options.fallbackMaxWaitMs ?? null;
    this.backoff = options.backoffMultiplier ?? 1.0;
    this.maxIntervalMs = options.maxIntervalMs ?? 60000;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 60;
    this.abortSignal = options.abortSignal;
  }

  private nextInterval(attempt: number): number {
    return Math.min(this.intervalMs * this.backoff ** attempt, this.maxIntervalMs);
  }

  /** The client-side limit in force: the caller's, else the fallback when Core gave no expiry. */
  private limitMs(expiresAt: number | null): number | null {
    if (this.maxWaitMs !== null) return this.maxWaitMs;
    return expiresAt === null ? this.fallbackMaxWaitMs : null;
  }

  private static isTerminal(result: ApprovalResult | null): boolean {
    return result !== null && !result.isPending();
  }

  /** Fail-safe rejection distinct from the poll-error→null→retry path — the operation must not run. */
  private static abortRejection(): ApprovalRejectedError {
    return new ApprovalRejectedError(
      "approval wait aborted (shutdown or cancelled) — failing safe, the operation did not run"
    );
  }

  /** Throw when the wait was cancelled or `limitMs` has run out; a cancel is reported first. */
  private static assertStillWaiting(
    abortSignal: AbortSignal | undefined,
    limitMs: number | null,
    startedAt: number
  ): void {
    if (abortSignal?.aborted) throw ApprovalPoller.abortRejection();
    if (limitMs !== null && performance.now() - startedAt >= limitMs) {
      throw new ApprovalTimeoutError(Math.round(limitMs));
    }
  }

  /**
   * Block until the approval is decided or expired, or a client-side limit
   * runs out. `expiresAt` is the evaluate verdict's `approval_expiration_time`
   * (optional; each poll response may carry a newer one). `signal` cancels
   * this wait only (fails safe with `ApprovalRejectedError`).
   */
  async waitForDecision(
    workflowId: string,
    runId: string,
    activityId: string,
    expiresAt?: string | null,
    signal?: AbortSignal
  ): Promise<ApprovalResult> {
    const abortSignal =
      signal && this.abortSignal ? AbortSignal.any([this.abortSignal, signal]) : (signal ?? this.abortSignal);
    const startedAt = performance.now();
    let expiresAtMs = parseApprovalExpiration(expiresAt);
    let attempt = 0;
    let consecutiveFailures = 0;
    for (;;) {
      const limitMs = this.limitMs(expiresAtMs);
      ApprovalPoller.assertStillWaiting(abortSignal, limitMs, startedAt);
      const result = await this.pollOnce([workflowId, runId, activityId], abortSignal, limitMs, startedAt);
      // Again before the answer counts: one that came back after a cancel or
      // after the limit this poll ran under must not let the operation run.
      ApprovalPoller.assertStillWaiting(abortSignal, limitMs, startedAt);
      if (ApprovalPoller.isTerminal(result)) return result as ApprovalResult;
      expiresAtMs = parseApprovalExpiration(result?.approvalExpirationTime) ?? expiresAtMs;
      // Core's own deadline passed but no poll said so (polls failing, or the
      // poll omitted the time): the approval is expired, not still pending.
      if (expiresAtMs !== null && Date.now() > expiresAtMs) {
        return ApprovalResult.fromDict({ ...(result?.raw ?? {}), expired: true });
      }
      consecutiveFailures = result === null ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= this.maxConsecutiveFailures) throw new ApprovalTimeoutError();
      // The limit is read again: this poll may have reported the expiry that
      // lifts the fallback one.
      await this.pause(attempt, abortSignal, this.limitMs(expiresAtMs), startedAt);
      attempt += 1;
    }
  }

  /** Sleep until the next poll is due, but not past `limitMs`. An abort fails safe. */
  private async pause(
    attempt: number,
    abortSignal: AbortSignal | undefined,
    limitMs: number | null,
    startedAt: number
  ): Promise<void> {
    const interval = this.nextInterval(attempt);
    try {
      await sleep(limitMs === null ? interval : Math.min(interval, remainingMs(limitMs, startedAt)), abortSignal);
    } catch (error) {
      if (abortSignal?.aborted) throw ApprovalPoller.abortRejection();
      throw error;
    }
  }

  /**
   * One poll, aborted when `limitMs` runs out; `null` is a failed poll
   * (retried). A cancel and the limit throw their own errors; others propagate.
   */
  private async pollOnce(
    ids: readonly [workflowId: string, runId: string, activityId: string],
    abortSignal: AbortSignal | undefined,
    limitMs: number | null,
    startedAt: number
  ): Promise<ApprovalResult | null> {
    // Not AbortSignal.timeout: each poll would leave a timer behind until the limit.
    const limit = new AbortController();
    const timer =
      limitMs === null ? undefined : setTimeout(() => { limit.abort(); }, remainingMs(limitMs, startedAt));
    try {
      const signal = abortSignal ? AbortSignal.any([abortSignal, limit.signal]) : limit.signal;
      return await this.client.pollApproval(...ids, signal);
    } catch (error) {
      if (abortSignal?.aborted) throw ApprovalPoller.abortRejection();
      if (limitMs !== null && limit.signal.aborted) throw new ApprovalTimeoutError(Math.round(limitMs));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
