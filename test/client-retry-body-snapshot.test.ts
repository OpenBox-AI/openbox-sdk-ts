/**
 * One evaluation is one event: every attempt sends the bytes the event had when
 * `evaluate` was called, under one Idempotency-Key and X-Request-ID, whatever
 * the caller does to its object meanwhile. Core answers a changed body under a
 * used key with 409, which v1/v2 would turn into a fallback ALLOW.
 */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { OpenBoxClient } from "../src/client/index.js";
import { Verdict } from "../src/contracts/results.js";
import { GovernanceAPIError } from "../src/errors/index.js";
import { AgentIdentity } from "../src/identity/index.js";
import { OktaAgentIdentity } from "../src/identity/okta.js";
import { serializeBody } from "../src/serialization/index.js";
import { WORKLOAD_PEM, WorkloadFakeEndpoints, jsonResponse, workloadClient } from "./support/workload-identity-fakes.js";

const silentLogger = { warn() {}, error() {}, info() {} };
const DID = "did:aip:12345678-1234-5678-1234-567812345678";
const SEED = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

type MutableEvent = { event_type: string; activity_input: { cmd: string; args: string[] }[] };
const newEvent = (): MutableEvent => ({
  event_type: "ActivityStarted",
  activity_input: [{ cmd: "café ls", args: ["-l"] }]
});
const mutate = (event: MutableEvent): void => {
  event.activity_input[0]!.cmd = "rm";
  event.activity_input[0]!.args.push("-rf");
};

function clientFor(contract: "v1" | "v2" | "v3", endpoints: WorkloadFakeEndpoints): OpenBoxClient {
  if (contract === "v3") return workloadClient(endpoints, { onApiError: "fail_open" });
  return new OpenBoxClient("https://core.example.com", "obx_test_k", {
    fetchImpl: endpoints.fetchImpl,
    onApiError: "fail_open",
    logger: silentLogger,
    ...(contract === "v1"
      ? { identity: AgentIdentity.fromPrivateKey(DID, SEED) }
      : {
          oktaIdentity: OktaAgentIdentity.fromConfig({
            method: "okta_ai_agent",
            openboxAgentId: "00000000-0000-4000-8000-000000000002",
            organizationId: "00000000-0000-4000-8000-000000000001",
            deploymentId: "d",
            externalAgentId: "a",
            keyId: "k",
            algorithm: "RS256",
            privateKey: WORKLOAD_PEM,
            audience: "urn:openbox:d:core"
          })
        })
  });
}

describe.each(["v1", "v2", "v3"] as const)("evaluate retries on contract %s", (contract) => {
  it("a nested change during backoff does not reach the retry: same bytes and IDs, fresh proof, Core's BLOCK", async () => {
    const endpoints = new WorkloadFakeEndpoints();
    const event = newEvent();
    const original = serializeBody(event).toString("utf-8");
    // Core stores attempt 1's BLOCK but the answer is lost; a retry replays it
    // only for the same body, and a different body under the key is a 409.
    let storedBody: string | null = null;
    endpoints.evaluate = (call) => {
      if (storedBody === null) {
        storedBody = call.body;
        setTimeout(() => mutate(event), 20); // inside the 200 ms backoff
        return Promise.reject(new TypeError("fetch failed: ECONNRESET"));
      }
      return call.body === storedBody
        ? jsonResponse(200, { verdict: "block", reason: "nope" })
        : jsonResponse(409, { code: 409, message: "idempotency key reused with a different body" });
    };

    const result = await clientFor(contract, endpoints).evaluate(event);
    expect(event.activity_input[0]!.cmd).toBe("rm"); // the caller's object did change
    expect(result.verdict).toBe(Verdict.BLOCK);
    expect(result.fallbackUsed).toBe(false);

    const [first, second, ...rest] = endpoints.calls.filter((call) => call.path.endsWith("/governance/evaluate"));
    expect(rest).toHaveLength(0);
    expect(first!.body).toBe(original);
    expect(second!.body).toBe(original);
    for (const header of ["idempotency-key", "x-request-id"]) {
      expect(first!.headers[header]).toBeTruthy();
      expect(second!.headers[header]).toBe(first!.headers[header]);
    }
    if (contract === "v1") {
      expect(second!.headers["x-openbox-agent-nonce"]).not.toBe(first!.headers["x-openbox-agent-nonce"]);
      expect(second!.headers["x-openbox-agent-signature"]).not.toBe(first!.headers["x-openbox-agent-signature"]);
      const bodyHash = createHash("sha256").update(original).digest("hex");
      expect(second!.headers["x-openbox-body-sha256"]).toBe(bodyHash);
    }
    if (contract === "v2") {
      expect(second!.headers["x-openbox-agent-assertion"]).not.toBe(first!.headers["x-openbox-agent-assertion"]);
    }
  });
});

it("a change while identity setup is still running does not reach the first request either", async () => {
  const endpoints = new WorkloadFakeEndpoints();
  const event = newEvent();
  const original = serializeBody(event).toString("utf-8");
  const pending = clientFor("v3", endpoints).evaluate(event);
  mutate(event);
  await pending;
  expect(endpoints.runtimeCalls.map((call) => call.body)).toEqual([original]);
});

it("fail_closed_destructive judges the event that was sent, not what the caller left behind", async () => {
  const spans = [{ hook_type: "http_request", http_method: "DELETE" }];
  const client = new OpenBoxClient("https://core.example.com", "obx_test_k", {
    onApiError: "fail_closed_destructive",
    logger: silentLogger,
    fetchImpl: () => {
      spans.length = 0;
      return Promise.reject(new TypeError("fetch failed"));
    }
  });
  await expect(client.evaluate({ event_type: "ActivityStarted", spans })).rejects.toBeInstanceOf(GovernanceAPIError);
});
