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
 * poll — so by default the client waits exactly that long. A caller may set a
 * shorter client-side limit (`maxWaitMs`); `fallbackMaxWaitMs` bounds the wait
 * only when Core reported no expiry at all.
 *
 * Terminal semantics:
 * - allow-shaped        → return the ApprovalResult (approved)
 * - blocking / expired  → return the ApprovalResult (caller inspects isBlocking/expired)
 * - Core's expiry passed with no terminal answer (poll failing, or the poll
 *   omitted the time) → return an `expired` ApprovalResult
 * - client limit hit    → throw ApprovalTimeoutError (the approval is STILL
 *   pending on the platform; fail closed — the operation does not run)
 * - poll failure (null) → still pending; keep polling
 */

import { parseApprovalExpiration, type OpenBoxClient } from "../client/index.js";
import { ApprovalResult } from "../contracts/results.js";
import { ApprovalRejectedError, ApprovalTimeoutError } from "../errors/index.js";

export interface ApprovalPollerOptions {
  pollIntervalMs?: number;
  /**
   * Caller-set client-side wait limit. When reached while Core still reports
   * the approval pending, the wait throws `ApprovalTimeoutError` (fail closed).
   * `null`/unset = no caller limit: wait for Core's decision or expiry.
   */
  maxWaitMs?: number | null;
  /**
   * Limit applied only when `maxWaitMs` is unset AND Core reported no
   * `approval_expiration_time`, so an approval with no known lifetime cannot
   * hang the caller forever. `null`/unset = none.
   */
  fallbackMaxWaitMs?: number | null;
  backoffMultiplier?: number; // 1.0 = constant interval
  maxIntervalMs?: number;
  maxConsecutiveFailures?: number;
  /**
   * Abort an in-flight wait (e.g., controller shutdown). Constructor option
   * only, not a `waitForDecision` param — the stock `CoreAdapter` (which calls
   * `waitForDecision(wf, run, act)`) stays unchanged. Checked at the top of
   * each poll loop iteration and threaded into both `sleep` (interrupts a
   * parked wait instead of waiting it out) and `client.pollApproval` (aborts
   * the in-flight fetch). Fails SAFE on abort — throws `ApprovalRejectedError`,
   * never treats the abort as a transient poll failure to retry.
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
    return new ApprovalRejectedError("approval wait aborted (shutdown) — failing safe");
  }

  /** Throw the fail-safe abort rejection if `abortSignal` has already fired. */
  private throwIfAborted(): void {
    if (this.abortSignal?.aborted) throw ApprovalPoller.abortRejection();
  }

  /** Convert an abort-caused rejection to the fail-safe error; rethrow anything else unchanged. */
  private rejectIfAborted(error: unknown): never {
    if (this.abortSignal?.aborted) throw ApprovalPoller.abortRejection();
    throw error;
  }

  /**
   * Block until the approval is decided or expired, or a client-side limit
   * runs out. `expiresAt` is the evaluate verdict's `approval_expiration_time`
   * (optional; each poll response may carry a newer one).
   */
  async waitForDecision(
    workflowId: string,
    runId: string,
    activityId: string,
    expiresAt?: string | null
  ): Promise<ApprovalResult> {
    const startedAt = performance.now();
    let expiresAtMs = parseApprovalExpiration(expiresAt);
    let attempt = 0;
    let consecutiveFailures = 0;
    for (;;) {
      this.throwIfAborted();
      let result: ApprovalResult | null;
      try {
        result = await this.client.pollApproval(workflowId, runId, activityId, this.abortSignal);
      } catch (error) {
        this.rejectIfAborted(error);
      }
      if (ApprovalPoller.isTerminal(result)) return result as ApprovalResult;
      expiresAtMs = parseApprovalExpiration(result?.approvalExpirationTime) ?? expiresAtMs;
      // Core's own deadline passed but no poll said so (polls failing, or the
      // poll omitted the time): the approval is expired, not still pending.
      if (expiresAtMs !== null && Date.now() > expiresAtMs) {
        return ApprovalResult.fromDict({ ...(result?.raw ?? {}), expired: true });
      }
      consecutiveFailures = result === null ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= this.maxConsecutiveFailures) {
        throw new ApprovalTimeoutError();
      }
      const limitMs = this.limitMs(expiresAtMs);
      if (limitMs !== null && performance.now() - startedAt >= limitMs) {
        throw new ApprovalTimeoutError(Math.round(limitMs));
      }
      try {
        await sleep(this.nextInterval(attempt), this.abortSignal);
      } catch (error) {
        this.rejectIfAborted(error);
      }
      attempt += 1;
    }
  }
}
