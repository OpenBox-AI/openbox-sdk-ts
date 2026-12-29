import { describe, expect, it, vi } from "vitest";

import { OpenBoxClient, checkExpiration } from "../src/client/index.js";
import { Verdict } from "../src/contracts/results.js";
import {
  ContractError,
  GovernanceAPIError,
  GovernanceRefusalError,
  OpenBoxAuthError,
  OpenBoxNetworkError,
  OpenBoxSigningError,
  isCoreRefusal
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

  it("a 401 auth rejection NEVER fail-opens — it throws GovernanceAPIError, as it always did, even under fail_open", async () => {
    const c = client(async () => jsonResponse({}, 401), { onApiError: "fail_open" });
    const error = await c.evaluate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceAPIError);
    expect(error).toMatchObject({ httpStatus: 401, refusalReason: null, upgradeUrl: null, coreMessage: "HTTP 401" });
  });

  it("a signed 401 with a reason code surfaces an OpenBoxSigningError", async () => {
    const identity = AgentIdentity.fromPrivateKey(GOLDEN_DID, GOLDEN_SEED);
    const c = client(async () => jsonResponse({ reason_code: "signature_invalid" }, 401), {
      identity
    });
    await expect(c.evaluate({})).rejects.toBeInstanceOf(OpenBoxSigningError);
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

  it("a 403 with Core's refusal body blocks under every outage policy, keeping the auth class plus Core's fields", async () => {
    for (const onApiError of ["fail_open", "fail_closed", "fail_closed_destructive"]) {
      const c = client(
        async () => jsonResponse({ code: 403, message: "forbidden", refusal: true, refusal_reason: "AUTH_REJECTED" }, 403),
        { onApiError }
      );
      const error = await c.evaluate({}).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GovernanceAPIError);
      expect(error).not.toBeInstanceOf(GovernanceRefusalError);
      expect(isCoreRefusal(error)).toBe(true);
      expect(error).toMatchObject({ httpStatus: 403, refusalReason: "AUTH_REJECTED", coreMessage: "forbidden" });
    }
  });

  it("a 200 carrying refusal: true is a refusal, even with an allow verdict in it", async () => {
    let calls = 0;
    const c = client(
      async () => {
        calls += 1;
        return jsonResponse({ verdict: "allow", refusal: true, refusal_reason: "LICENSE_INVALID", message: "licence expired" });
      },
      { onApiError: "fail_open" }
    );
    const error = await c.evaluate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceRefusalError);
    expect(error).toMatchObject({ httpStatus: 200, refusalReason: "LICENSE_INVALID", coreMessage: "licence expired" });
    expect(calls).toBe(1);
  });

  it("an approval poll answering 200 with refusal: true throws, even with an allow decision in it", async () => {
    const c = client(async () => jsonResponse({ action: "allow", refusal: true, refusal_reason: "LICENSE_INVALID" }));
    const error = await c.pollApproval("wf", "run", "act").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GovernanceRefusalError);
    expect((error as GovernanceRefusalError).refusalReason).toBe("LICENSE_INVALID");
  });

  it("caps Core's text at 500 characters, flattens control characters, and keeps only an http(s) upgrade_url", async () => {
    const answer = (upgradeUrl: string) =>
      client(async () =>
        jsonResponse({ code: 402, message: `quota\r\nFAKE LOG LINE ${"x".repeat(2000)}`, upgrade_url: upgradeUrl }, 402)
      );
    const refused = (await answer("javascript:alert(1)").evaluate({}).catch((e: unknown) => e)) as GovernanceRefusalError;
    expect(refused.coreMessage).not.toMatch(/[\r\n]/);
    expect(refused.coreMessage.length).toBeLessThanOrEqual(501);
    expect(refused.upgradeUrl).toBeNull();
    expect(refused.url).toBe("");
    for (const bad of ["https://evil.example/ \nVisit", "ftp://x.example/", "not a url"]) {
      expect(((await answer(bad).evaluate({}).catch((e: unknown) => e)) as GovernanceRefusalError).upgradeUrl).toBeNull();
    }
    const ok = (await answer("https://platform.openbox.ai/billing").evaluate({}).catch((e: unknown) => e)) as GovernanceRefusalError;
    expect(ok.upgradeUrl).toBe("https://platform.openbox.ai/billing");
  });

  it("flattens Unicode line separators, C1 controls (NEL) and bidi controls in Core's text, in the error and the log", async () => {
    // U+2028/U+2029 and U+0085 break a log line; U+202E/U+2066-U+2069/U+200F reorder what an operator reads.
    const sneaky = "quota\u2028FAKE\u2029LINE\u0085x\u202Eevil\u2066y\u2069\u200Fz\u061C";
    const logged: string[] = [];
    const logger = { ...silentLogger, error: (m: string) => void logged.push(m) };
    const c = client(async () => jsonResponse({ code: 402, message: sneaky, refusal_reason: "QUOTA\u202EX" }, 402), { logger });
    const refused = (await c.evaluate({}).catch((e: unknown) => e)) as GovernanceRefusalError;
    const unsafe = /[\u0080-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
    expect(refused.coreMessage).toBe("quota FAKE LINE x evil y z ");
    expect(refused.refusalReason).toBe("QUOTA X");
    expect(refused.message).not.toMatch(unsafe);
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toMatch(unsafe);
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

  it("every attempt of one evaluation sends the same X-Request-ID (Core meters by it); each evaluation gets its own", async () => {
    const requestIds: (string | null)[] = [];
    const idempotencyKeys: (string | null)[] = [];
    const answers = [
      jsonResponse({ code: 503, message: "busy" }, 503),
      jsonResponse({ verdict: "block", reason: "nope" }),
      jsonResponse({ verdict: "allow" })
    ];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requestIds.push(headers.get("X-Request-ID"));
      idempotencyKeys.push(headers.get("Idempotency-Key"));
      return answers.shift()!;
    }) as typeof fetch;
    const c = client(fetchImpl, { onApiError: "fail_open" });
    expect((await c.evaluate({})).verdict).toBe(Verdict.BLOCK); // 503, then the retry
    expect((await c.evaluate({})).verdict).toBe(Verdict.ALLOW); // a second evaluation
    expect(requestIds).toHaveLength(3);
    expect(requestIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIds[1]).toBe(requestIds[0]); // the retry
    expect(requestIds[2]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIds[2]).not.toBe(requestIds[0]); // the second evaluation
    expect(idempotencyKeys).toEqual(requestIds);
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

describe("the retry budget is capped by timeoutSeconds", () => {
  it("a retry only gets what attempt 1 left, so the whole call ends near timeoutSeconds", async () => {
    let calls = 0;
    // Attempt 1 fails fast-ish (503 after 50 ms, leaving more than twice the 200 ms backoff);
    // attempt 2 hangs until its own signal aborts.
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        calls += 1;
        if (calls === 1) {
          setTimeout(() => resolve(jsonResponse({ code: 503, message: "busy" }, 503)), 50);
          return;
        }
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
          { once: true }
        );
      })) as typeof fetch;
    const c = client(fetchImpl, { onApiError: "fail_open", timeoutSeconds: 0.5 });

    const started = performance.now();
    const result = await c.evaluate({});
    const elapsed = performance.now() - started;
    expect(calls).toBe(2);
    expect(result.fallbackUsed).toBe(true);
    // 50 ms + 200 ms backoff + the ~250 ms left. A retry with a fresh 500 ms would end near 750 ms.
    expect(elapsed).toBeLessThan(650);
  });

  it("no retry when less than twice the backoff is left: the retry would get less time than the wait before it", async () => {
    let calls = 0;
    // 503 at ~700 ms of a 1 s budget: ~300 ms left, backoff 200 ms, so a retry would get ~100 ms.
    const fetchImpl = (() =>
      new Promise<Response>((resolve) => {
        calls += 1;
        setTimeout(() => resolve(jsonResponse({ code: 503, message: "busy" }, 503)), 700);
      })) as typeof fetch;
    const result = await client(fetchImpl, { onApiError: "fail_open", timeoutSeconds: 1 }).evaluate({});
    expect(calls).toBe(1);
    expect(result.fallbackUsed).toBe(true);
    expect(result.reason).toBe("Governance API error: HTTP 503 busy");
  });
});

describe("fallback reasons keep the prefixes downstream wrappers match (Mastra 2.0.0 evaluateMaxRetries)", () => {
  // Published Mastra 2.0.0 retries a fallback whose reason matches exactly these.
  const mastraRetryable = (reason: string) =>
    /^Governance API unreachable:/.test(reason) || /^Governance API error: HTTP (408|425|429|5\d\d)\b/.test(reason);

  it("a network outage: 'Governance API unreachable: ...'", async () => {
    const result = await client(() => Promise.reject(new TypeError("fetch failed"))).evaluate({});
    expect(result.reason).toMatch(/^Governance API unreachable: TypeError: fetch failed/);
    expect(mastraRetryable(result.reason ?? "")).toBe(true);
  });

  it("a 5xx after the retries and a 429: 'Governance API error: HTTP <status> ...'", async () => {
    const r503 = await client(async () => jsonResponse({ code: 503, message: "busy" }, 503)).evaluate({});
    expect(r503.reason).toMatch(/^Governance API error: HTTP 503 busy \(after 3 attempts\)$/);
    expect(mastraRetryable(r503.reason ?? "")).toBe(true);
    const r429 = await client(async () => jsonResponse({}, 429)).evaluate({});
    expect(r429.reason).toBe("Governance API error: HTTP 429");
    expect(mastraRetryable(r429.reason ?? "")).toBe(true);
  });

  it("a 400 is not retryable for them either", async () => {
    const r400 = await client(async () => jsonResponse({ code: 400, message: "bad" }, 400)).evaluate({});
    expect(r400.reason).toBe("Governance API error: HTTP 400 bad");
    expect(mastraRetryable(r400.reason ?? "")).toBe(false);
  });

  it("a 401/403 still matches the fail-closed class check published wrappers use", async () => {
    // Mastra 2.0.0 `isFailClosedGovernanceError`.
    const failsClosed = (e: unknown) =>
      e instanceof OpenBoxAuthError || e instanceof GovernanceAPIError || e instanceof ContractError;
    const identity = AgentIdentity.fromPrivateKey(GOLDEN_DID, GOLDEN_SEED);
    for (const [status, opts] of [
      [401, {}],
      [403, {}],
      [401, { identity }],
      [403, { identity }]
    ] as const) {
      const c = client(async () => jsonResponse({ reason_code: "signature_invalid", refusal: true }, status), {
        onApiError: "fail_open",
        ...opts
      });
      expect(failsClosed(await c.evaluate({}).catch((e: unknown) => e))).toBe(true);
    }
  });
});

describe("a 200 that is not a verdict is a contract violation: it blocks under every policy and logs an ERROR", () => {
  it.each([
    ["{}", {}],
    ["null", null],
    ["[]", []],
    ['"ok"', "ok"],
    ["an unknown verdict", { verdict: "deny" }],
    ["a padded verdict", { verdict: " block " }],
    ["a numeric verdict, no action", { verdict: 3 }],
    ["a numeric verdict beside an allow action", { verdict: 3, action: "allow" }],
    ["a null verdict beside a continue action", { verdict: null, action: "continue" }],
    ["a blank verdict beside an action", { verdict: "", action: "stop" }],
    ["an unknown verdict beside an allow action", { verdict: "deny", action: "allow" }],
    ["a status object", { status: "ok" }],
    ["an unknown action", { action: "proceed" }],
    ["a prototype name as verdict", { verdict: "constructor" }],
    ["__proto__ as action", { action: "__proto__" }]
  ])("%s", async (_name, body) => {
    for (const onApiError of ["fail_open", "fail_closed", "fail_closed_destructive"]) {
      const errors: string[] = [];
      const c = client(async () => jsonResponse(body), {
        onApiError,
        logger: { ...silentLogger, error: (m: string) => errors.push(m) }
      });
      const error = await c.evaluate({ event_type: "ActivityStarted" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GovernanceAPIError);
      expect((error as Error).message).toContain("contract violation");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("without a known verdict");
    }
  });

  it("every known decision name still parses, v1.0 actions included", async () => {
    const cases: [unknown, Verdict][] = [
      [{ verdict: "constrain" }, Verdict.CONSTRAIN],
      [{ verdict: "REQUIRE-APPROVAL" }, Verdict.REQUIRE_APPROVAL],
      [{ verdict: "block", action: "continue" }, Verdict.BLOCK],
      [{ action: "stop" }, Verdict.HALT],
      [{ action: "continue" }, Verdict.ALLOW],
      [{ action: "request_approval" }, Verdict.REQUIRE_APPROVAL]
    ];
    for (const [body, verdict] of cases) {
      expect((await client(async () => jsonResponse(body)).evaluate({})).verdict).toBe(verdict);
    }
  });

  it.each([
    ["guardrails_result", "failed"],
    ["guardrails_result", ["failed"]],
    ["guardrails_result", 1],
    ["guardrails", "failed"]
  ])("an ALLOW with a non-object %s (%j) blocks: the guardrail outcome cannot be read", async (key, value) => {
    for (const onApiError of ["fail_open", "fail_closed"]) {
      const errors: string[] = [];
      const c = client(async () => jsonResponse({ verdict: "allow", [key]: value }), {
        onApiError,
        logger: { ...silentLogger, error: (m: string) => errors.push(m) }
      });
      const error = await c.evaluate({}).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GovernanceAPIError);
      expect((error as Error).message).toContain("contract violation");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("guardrails result");
    }
  });

  it("an absent, null or object guardrails result is a normal verdict", async () => {
    for (const extra of [{}, { guardrails_result: null }, { guardrails_result: { validation_passed: true } }]) {
      const result = await client(async () => jsonResponse({ verdict: "allow", ...extra })).evaluate({});
      expect(result.verdict).toBe(Verdict.ALLOW);
    }
  });

  it("a 200 that is not JSON, or is empty, blocks under fail_open too", async () => {
    for (const text of ["<html>proxy login</html>", ""]) {
      const error = await client(async () => new Response(text), { onApiError: "fail_open" })
        .evaluate({})
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GovernanceAPIError);
      expect((error as Error).message).toContain("not JSON");
    }
  });

  it("a 200 whose body breaks off while being read is an outage: retried, then onApiError", async () => {
    let calls = 0;
    const brokenBody = (async () => {
      calls += 1;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError("terminated: other side closed"));
          }
        })
      );
    }) as typeof fetch;
    const result = await client(brokenBody, { onApiError: "fail_open" }).evaluate({});
    expect(calls).toBe(3);
    expect(result.fallbackUsed).toBe(true);
    expect(result.reason).toMatch(/^Governance API unreachable: the HTTP 200 body could not be read/);
    await expect(client(brokenBody, { onApiError: "fail_closed" }).evaluate({})).rejects.toBeInstanceOf(
      GovernanceAPIError
    );
  });
});

describe("response bodies are read once", () => {
  it("no response is cloned to read it twice", async () => {
    const clone = vi.spyOn(Response.prototype, "clone");
    const identity = AgentIdentity.fromPrivateKey(GOLDEN_DID, GOLDEN_SEED);
    await client(async () => jsonResponse({ reason_code: "signature_invalid" }, 401), { identity })
      .evaluate({})
      .catch(() => undefined);
    await client(async () => jsonResponse({ code: 503 }, 503), { onApiError: "fail_open" }).evaluate({});
    await client(async () => jsonResponse({}, 500)).pollApproval("w", "r", "a");
    expect(clone).not.toHaveBeenCalled();
    clone.mockRestore();
  });
});
