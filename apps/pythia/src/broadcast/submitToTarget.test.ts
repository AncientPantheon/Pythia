import { describe, it, expect, vi } from "vitest";
import { submitShardToTarget } from "./submitToTarget.js";

const TARGET = { id: "target-1", url: "https://t1.example" };

function nodeOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("submitShardToTarget", () => {
  it("returns {accepted: N, keys} when the target answers 2xx with a matching-length requestKeys array", async () => {
    const cmds = [{ cmd: "a" }, { cmd: "b" }];
    const fetchImpl = vi.fn(async () => nodeOk({ requestKeys: ["rk-0", "rk-1"] }));

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result).toEqual({ accepted: 2, keys: ["rk-0", "rk-1"] });
  });

  it("returns {accepted: 0, keys: null, failure} when the target answers non-2xx", async () => {
    const cmds = [{ cmd: "a" }];
    const fetchImpl = vi.fn(async () => nodeOk({ error: "nope" }, 500));

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result.accepted).toBe(0);
    expect(result.keys).toBeNull();
    expect(result.failure).toBeTruthy();
    expect(result.failure).toContain("500");
  });

  it("returns {accepted: 0, keys: null, failure} when the fetch itself rejects", async () => {
    const cmds = [{ cmd: "a" }];
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("network down");
    });

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result.accepted).toBe(0);
    expect(result.keys).toBeNull();
    expect(result.failure).toBe("network down");
  });

  it('returns {accepted: 0, keys: null, failure: "invalid response shape"} when a 2xx body is malformed or wrong-length', async () => {
    const cmds = [{ cmd: "a" }, { cmd: "b" }];
    // Wrong length: 1 key for 2 cmds.
    const fetchImpl = vi.fn(async () => nodeOk({ requestKeys: ["rk-0"] }));

    const result = await submitShardToTarget(TARGET, cmds, 0, fetchImpl as never);

    expect(result).toEqual({
      accepted: 0,
      keys: null,
      failure: "invalid response shape",
    });
  });
});
