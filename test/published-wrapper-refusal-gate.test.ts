/**
 * Published 2.x wrappers must keep blocking on a Core refusal when they pick up
 * a newer base SDK through their `^2.1.0` range. The gate below is copied from
 * published `@openbox-ai/openbox-mastra-sdk` 2.0.0 (`evaluateActivityEvent` and
 * `isFailClosedGovernanceError` in dist/governance/activity-runtime.js, the
 * retry predicate in dist/client/openbox-client.js): an error of any other
 * class becomes `null` under fail_open and the tool runs. The package itself is
 * not a devDependency: it would pull in all of Mastra and a second base SDK.
 */
import { describe, expect, it } from "vitest";

import { OpenBoxClient } from "../src/client/index.js";
import type { EvaluationResult, JsonValue } from "../src/contracts/results.js";
import {
  ContractError,
  GovernanceAPIError,
  GovernanceBlockedError,
  GovernanceRefusalError,
  OpenBoxAuthError,
  extractGovernanceError,
  isCoreRefusal
} from "../src/errors/index.js";
import { jsonResponse, WorkloadFakeEndpoints, workloadClient } from "./support/workload-identity-fakes.js";

async function evaluateActivityEvent(client: OpenBoxClient, payload: JsonValue): Promise<EvaluationResult | null> {
  try {
    return await client.evaluate(payload);
  } catch (error) {
    if (
      error instanceof OpenBoxAuthError ||
      error instanceof GovernanceAPIError ||
      error instanceof ContractError
    ) {
      throw error;
    }
    return null; // onApiError: "fail_open"
  }
}

const retriedByMastra = (error: unknown): boolean =>
  !(error instanceof OpenBoxAuthError) &&
  error instanceof GovernanceAPIError &&
  (/^Governance API unreachable:/.test(error.message) ||
    /^Governance API error: HTTP (408|425|429|5\d\d)\b/.test(error.message));

const REFUSALS = [
  [401, { code: 401, message: "no", refusal: true, refusal_reason: "AUTH_REJECTED" }],
  [402, { code: 402, message: "cap reached", refusal: true, refusal_reason: "EVALUATION_CAP_REACHED" }],
  [402, {}],
  [403, { code: 403, message: "no", refusal: true, refusal_reason: "AUTH_REJECTED" }],
  [422, { code: 422, message: "licence", refusal: true, refusal_reason: "LICENSE_INVALID" }],
  [503, { code: 503, message: "licence", refusal: true, refusal_reason: "LICENSE_INVALID" }]
] as const;

describe.each(["v1", "v3"] as const)("Mastra 2.0.0's gate on this base SDK, contract %s, fail_open", (contract) => {
  function setup(status: number, body: unknown): { client: OpenBoxClient; endpoints: WorkloadFakeEndpoints } {
    const endpoints = new WorkloadFakeEndpoints();
    endpoints.evaluate = () => jsonResponse(status, body);
    const client =
      contract === "v3"
        ? workloadClient(endpoints, { onApiError: "fail_open" })
        : new OpenBoxClient("https://core.example.com", "obx_test_k", {
            fetchImpl: endpoints.fetchImpl,
            onApiError: "fail_open",
            logger: { warn() {}, error() {}, info() {} }
          });
    return { client, endpoints };
  }

  async function runTool(client: OpenBoxClient): Promise<{ executions: number; error: unknown }> {
    let executions = 0;
    try {
      await evaluateActivityEvent(client, { event_type: "ActivityStarted" });
      executions += 1;
      return { executions, error: null };
    } catch (error) {
      return { executions, error };
    }
  }

  it.each(REFUSALS)("a %i refusal %j: the tool runs 0 times and nothing is retried", async (status, body) => {
    const { client, endpoints } = setup(status, body);
    const { executions, error } = await runTool(client);
    expect(executions).toBe(0);
    expect(isCoreRefusal(error)).toBe(true);
    expect(retriedByMastra(error)).toBe(false);
    expect(endpoints.calls.filter((call) => call.path.endsWith("/governance/evaluate"))).toHaveLength(1);
  });

  it("an ALLOW still runs the tool", async () => {
    const { client } = setup(200, { verdict: "allow" });
    expect(await runTool(client)).toEqual({ executions: 1, error: null });
  });
});

describe("GovernanceRefusalError", () => {
  const refusal = new GovernanceRefusalError("cap reached", {
    httpStatus: 402,
    refusalReason: "EVALUATION_CAP_REACHED",
    upgradeUrl: "https://platform.openbox.ai/billing"
  });

  it("is a GovernanceAPIError that carries the same fields as a HALT block", () => {
    expect(refusal).toBeInstanceOf(GovernanceAPIError);
    expect(refusal.name).toBe("GovernanceRefusalError");
    expect(refusal).toMatchObject({ verdict: "halt", url: "https://platform.openbox.ai/billing" });
    expect(refusal.message).toBe(new GovernanceBlockedError("halt", refusal.reason).message);
  });

  it("is still found through a framework's cause chain", () => {
    expect(extractGovernanceError(new Error("wrapped", { cause: refusal }))).toBe(refusal);
  });
});
