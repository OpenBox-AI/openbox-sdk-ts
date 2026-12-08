import { describe, expect, it } from "vitest";

import { OpenBoxClient, checkExpiration } from "../src/client/index.js";
import { Verdict } from "../src/contracts/results.js";
import {
  GovernanceAPIError,
  GovernanceRefusalError,
  OpenBoxAuthError,
  OpenBoxNetworkError,
  OpenBoxSigningError
} from "../src/errors/index.js";
import { AgentIdentity } from "../src/identity/index.js";
import { serializeBody } from "../src/serialization/index.js";

const GOLDEN_DID = "did:aip:12345678-1234-5678-1234-567812345678";
const GOLDEN_SEED = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const silentLogger = { warn() {}, error() {}, info() {} };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function client(fetchImpl: typeof fetch, opts: Record<string, unknown> = {}): OpenBoxClient {
  return new OpenBoxClient("https://core.example.com", "obx_test_k", {
    fetchImpl,
    logger: silentLogger,
    ...opts
  });
}

describe("evaluate", () => {
  it("parses a governance verdict on success", async () => {
    const c = client(async () => jsonResponse({ verdict: "block", reason: "nope" }));
    const result = await c.evaluate({ event_type: "ActivityStarted" });
    expect(result.verdict).toBe(Verdict.BLOCK);
    expect(result.reason).toBe("nope");
  });

  it("sends the raw signed body bytes verbatim (never re-serialized)", async () => {
    let capturedBody: unknown;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = init?.body;
      return jsonResponse({ verdict: "allow" });
    }) as typeof fetch;
    const c = client(fetchImpl);
    const payload = { note: "café☕" };
    await c.evaluate(payload);
    expect(Buffer.from(capturedBody as Uint8Array).equals(serializeBody(payload))).toBe(true);
  });

  it("fail_open returns a fallbackUsed ALLOW on a network error", async () => {
    const c = client(() => Promise.reject(new Error("ECONNREFUSED")), { onApiError: "fail_open" });
    const result = await c.evaluate({});
    expect(result.verdict).toBe(Verdict.ALLOW);
    expect(result.fallbackUsed).toBe(true);
  });

  it("fail_closed throws GovernanceAPIError on a network error", async () => {
    const c = client(() => Promise.reject(new Error("down")), { onApiError: "fail_closed" });
    await expect(c.evaluate({})).rejects.toBeInstanceOf(GovernanceAPIError);
  });

  it("a 401 auth rejection NEVER fail-opens — it throws a refusal even under fail_open", async () => {
    const c = client(async () => jsonResponse({}, 401), { onApiError: "fail_open" });
    const error = await c.evaluate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceRefusalError);
    expect((error as GovernanceRefusalError).httpStatus).toBe(401);
    expect((error as Error).cause).toBeInstanceOf(GovernanceAPIError);
  });

  it("a signed 401 with a reason code surfaces an OpenBoxSigningError", async () => {
    const identity = AgentIdentity.fromPrivateKey(GOLDEN_DID, GOLDEN_SEED);
    const c = client(async () => jsonResponse({ reason_code: "signature_invalid" }, 401), {
      identity
    });
    const error = await c.evaluate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceRefusalError);
    expect((error as Error).cause).toBeInstanceOf(OpenBoxSigningError);
  });

  it("a 5xx is treated as an outage (fail-open), not an auth failure", async () => {
    const c = client(async () => jsonResponse({}, 503), { onApiError: "fail_open" });
    const result = await c.evaluate({});
    expect(result.fallbackUsed).toBe(true);
  });
});

describe("pollApproval", () => {
  it("returns a parsed ApprovalResult on 200", async () => {
    const c = client(async () => jsonResponse({ action: "allow", id: "appr-1" }));
    const result = await c.pollApproval("wf", "run", "act");
    expect(result?.verdict).toBe(Verdict.ALLOW);
    expect(result?.approvalId).toBe("appr-1");
  });

  it("returns null on a non-200 or a network failure (treated as still pending)", async () => {
    expect(await client(async () => jsonResponse({}, 500)).pollApproval("w", "r", "a")).toBeNull();
    expect(await client(() => Promise.reject(new Error("x"))).pollApproval("w", "r", "a")).toBeNull();
  });
});

describe("evaluate — fail_closed_destructive outage policy", () => {
  const opts = { onApiError: "fail_closed_destructive" as const };
  const down = () => Promise.reject(new Error("down"));

  it("fails CLOSED (throws) on outage for a destructive db write", async () => {
    const c = client(down, opts);
    await expect(
      c.evaluate({ spans: [{ hook_type: "db_query", db_operation: "INSERT" }] })
    ).rejects.toBeInstanceOf(GovernanceAPIError);
  });

  it("fails CLOSED on a 5xx outage for a non-idempotent HTTP write", async () => {
    const c = client(async () => jsonResponse({}, 503), opts);
    await expect(
      c.evaluate({ spans: [{ hook_type: "http_request", http_method: "POST" }] })
    ).rejects.toBeInstanceOf(GovernanceAPIError);
  });

  it("fails OPEN on outage for a read/idempotent op (GET, SELECT)", async () => {
    const c = client(down, opts);
    expect((await c.evaluate({ spans: [{ hook_type: "http_request", http_method: "GET" }] })).fallbackUsed).toBe(true);
    expect((await c.evaluate({ spans: [{ hook_type: "db_query", db_operation: "SELECT" }] })).fallbackUsed).toBe(true);
  });

  it("fails OPEN on outage for a lifecycle event (no spans)", async () => {
    const c = client(down, opts);
    expect((await c.evaluate({ event_type: "ActivityStarted" })).fallbackUsed).toBe(true);
  });
});

describe("checkExpiration", () => {
  it("flags past timestamps, treats tz-naive values as UTC, and leaves future ones", () => {
    expect(checkExpiration({ approval_expiration_time: "2000-01-01T00:00:00Z" }).expired).toBe(true);
    // tz-naive → assumed UTC (not host-local).
    expect(checkExpiration({ approval_expiration_time: "2000-01-01T00:00:00" }).expired).toBe(true);
    expect(checkExpiration({ approval_expiration_time: "2999-01-01T00:00:00Z" }).expired).toBeUndefined();
    expect(checkExpiration({}).expired).toBeUndefined();
  });
});

describe("validateApiKey", () => {
  it("returns true on 200", async () => {
    expect(await client(async () => new Response("", { status: 200 })).validateApiKey()).toBe(true);
  });

  it("throws OpenBoxAuthError on an unsigned 401 and OpenBoxNetworkError on 5xx", async () => {
    await expect(client(async () => jsonResponse({}, 401)).validateApiKey()).rejects.toBeInstanceOf(
      OpenBoxAuthError
    );
    await expect(client(async () => jsonResponse({}, 500)).validateApiKey()).rejects.toBeInstanceOf(
      OpenBoxNetworkError
    );
  });

  it("maps a signed 401 reason code to OpenBoxSigningError", async () => {
    const identity = AgentIdentity.fromPrivateKey(GOLDEN_DID, GOLDEN_SEED);
    const c = client(async () => jsonResponse({ code: "nonce_replayed" }, 403), { identity });
    await expect(c.validateApiKey()).rejects.toBeInstanceOf(OpenBoxSigningError);
  });
});

describe("Core refusal contract — 401/402/403 or refusal: true always blocks", () => {
  const QUOTA_402 = {
    code: 402,
    message: "evaluation limit reached (1000/1000 this month). Visit Billing to activate your plan.",
    refusal: true,
    refusal_reason: "EVALUATION_CAP_REACHED",
    error: "quota_exceeded",
    current: 1000,
    limit: 1000,
    upgrade_url: "https://platform.openbox.ai/billing"
  };

  it("a 402 quota refusal blocks under fail_open: no fallback ALLOW, no retry, Core's message + reason + status", async () => {
    let calls = 0;
    const errors: string[] = [];
    const c = client(
      async () => {
        calls += 1;
        return jsonResponse(QUOTA_402, 402);
      },
      { onApiError: "fail_open", logger: {
        ...silentLogger,
        error: (m: string) => {
          errors.push(m);
        }
      } }
    );
    const error = await c.evaluate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceRefusalError);
    const refusal = error as GovernanceRefusalError;
    expect(refusal.httpStatus).toBe(402);
    expect(refusal.refusalReason).toBe("EVALUATION_CAP_REACHED");
    expect(refusal.upgradeUrl).toBe("https://platform.openbox.ai/billing");
    expect(refusal.verdict).toBe(Verdict.HALT);
    expect(refusal.reason).toContain("evaluation limit reached");
    expect(calls).toBe(1);
    expect(errors.some((m) => m.includes("EVALUATION_CAP_REACHED"))).toBe(true);
  });

  it("parses leniently: a 402 with a non-JSON body still blocks on the status", async () => {
    const c = client(async () => new Response("payment required", { status: 402 }), {
      onApiError: "fail_open"
    });
    const error = await c.evaluate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceRefusalError);
    expect((error as GovernanceRefusalError).refusalReason).toBeNull();
  });

  it("refusal: true wins over the status class (a 5xx carrying it is a refusal, not an outage)", async () => {
    let calls = 0;
    const c = client(
      async () => {
        calls += 1;
        return jsonResponse({ code: 503, message: "licence", refusal: true, refusal_reason: "LICENSE_INVALID" }, 503);
      },
      { onApiError: "fail_open" }
    );
    const error = await c.evaluate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceRefusalError);
    expect((error as GovernanceRefusalError).refusalReason).toBe("LICENSE_INVALID");
    expect(calls).toBe(1);
  });

  it("an approval poll refusal throws instead of reading as still pending", async () => {
    const c = client(async () => jsonResponse(QUOTA_402, 402));
    await expect(c.pollApproval("wf", "run", "act")).rejects.toBeInstanceOf(GovernanceRefusalError);
  });

  it("a 403 with Core's refusal body is a refusal under every outage policy", async () => {
    for (const onApiError of ["fail_open", "fail_closed", "fail_closed_destructive"]) {
      const c = client(
        async () => jsonResponse({ code: 403, message: "forbidden", refusal: true, refusal_reason: "AUTH_REJECTED" }, 403),
        { onApiError }
      );
      const error = await c.evaluate({}).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GovernanceRefusalError);
      expect((error as GovernanceRefusalError).refusalReason).toBe("AUTH_REJECTED");
    }
  });
});

describe("outages retry inside the timeout budget; request errors do not; every fail-open logs at ERROR", () => {
  function recording(): { logger: { warn(): void; info(): void; error(m: string): void }; errors: string[] } {
    const errors: string[] = [];
    return { logger: {
        ...silentLogger,
        error: (m: string) => {
          errors.push(m);
        }
      }, errors };
  }

  it("a slow Core that answers within timeoutSeconds succeeds on the first attempt", async () => {
    let calls = 0;
    // Answers after 600 ms unless the request's own timeout aborts it first.
    const slow = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        calls += 1;
        const timer = setTimeout(() => resolve(jsonResponse({ verdict: "block", reason: "slow but in time" })), 600);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
          },
          { once: true }
        );
      })) as typeof fetch;
    const { logger, errors } = recording();
    const result = await client(slow, { onApiError: "fail_open", timeoutSeconds: 1, logger }).evaluate({});
    expect(result.verdict).toBe(Verdict.BLOCK);
    expect(result.fallbackUsed).toBe(false);
    expect(calls).toBe(1);
    expect(errors).toHaveLength(0);
  });

  it("a first attempt that times out uses the whole budget: no retry, fail_open allows and logs an ERROR", async () => {
    let calls = 0;
    const hang = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        calls += 1;
        const timedOut = () => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        init?.signal?.addEventListener("abort", timedOut, { once: true });
      })) as typeof fetch;
    const { logger, errors } = recording();
    const c = client(hang, { onApiError: "fail_open", timeoutSeconds: 0.5, logger });

    const started = performance.now();
    const result = await c.evaluate({});
    expect(performance.now() - started).toBeGreaterThanOrEqual(450); // the first attempt had the full timeout
    expect(performance.now() - started).toBeLessThan(900); // and nothing was spent past it
    expect(calls).toBe(1);
    expect(result.fallbackUsed).toBe(true);
    expect(result.verdict).toBe(Verdict.ALLOW);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("action allowed without policy evaluation (fail_open)");
    expect(errors[0]).toContain("TimeoutError");
  });

  it("a fast failure (connection reset) is retried with the budget it left", async () => {
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed: ECONNRESET");
      return jsonResponse({ verdict: "allow" });
    }) as typeof fetch;
    const result = await client(flaky, { onApiError: "fail_open" }).evaluate({});
    expect(result.fallbackUsed).toBe(false);
    expect(calls).toBe(2);
  });

  it("a 5xx is retried with the same Idempotency-Key and recovers on the next answer", async () => {
    const keys: (string | null)[] = [];
    const answers = [jsonResponse({ code: 503, message: "busy" }, 503), jsonResponse({ verdict: "block", reason: "nope" })];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get("Idempotency-Key"));
      return answers.shift()!;
    }) as typeof fetch;
    const result = await client(fetchImpl, { onApiError: "fail_open" }).evaluate({});
    expect(result.verdict).toBe(Verdict.BLOCK);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it("a persistent outage under fail_closed throws after the retries", async () => {
    let calls = 0;
    const c = client(
      async () => {
        calls += 1;
        return jsonResponse({ code: 502, message: "bad gateway" }, 502);
      },
      { onApiError: "fail_closed" }
    );
    await expect(c.evaluate({})).rejects.toBeInstanceOf(GovernanceAPIError);
    expect(calls).toBe(3);
  });

  it.each([400, 404, 409, 413, 422])(
    "a %i with no refusal is not retried and follows onApiError; the fail-open logs an ERROR with Core's message",
    async (status) => {
      let calls = 0;
      const answer = async () => {
        calls += 1;
        return jsonResponse({ code: status, message: "invalid event_type" }, status);
      };
      const { logger, errors } = recording();
      const result = await client(answer, { onApiError: "fail_open", logger }).evaluate({});
      expect(result.fallbackUsed).toBe(true);
      expect(calls).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`HTTP ${status} invalid event_type`);

      await expect(client(answer, { onApiError: "fail_closed" }).evaluate({})).rejects.toBeInstanceOf(
        GovernanceAPIError
      );
      expect(calls).toBe(2);
    }
  );
});
