import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TxSenderStore } from "../txsenders/store.js";
import { NodePool } from "../pool/nodePool.js";
import type { HubServiceClient, NodesFeed } from "../hub/serviceClient.js";
import { resolveBroadcastTargets, DEFAULT_GAS_LIMIT } from "./targets.js";

let dir: string;
const path = () => join(dir, "tx.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pythia-targets-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function stubClient(feed: NodesFeed): HubServiceClient {
  return { fetchNodes: async () => feed } as unknown as HubServiceClient;
}

function hubFeed(ids: string[]): NodesFeed {
  const slots = ids.map((id) => ({
    id,
    url: `https://${id}:1848`,
    networkId: "stoa",
    operator: null,
    atTip: true,
    height: 1,
  }));
  return { slots, advertised: slots, refreshAfter: 60 };
}

describe("resolveBroadcastTargets", () => {
  it("merges enabled Upload Pool senders (per-sender gasLimit, defaulted when absent) with every Observation Pool hub slot", async () => {
    // Seed the TxSenderStore file by hand (same pattern as store.test.ts's
    // "reads a hand-edited gasLimit" case) — one sender with an explicit
    // gasLimit, one without, so the resolver's `?? DEFAULT_GAS_LIMIT` fallback
    // is actually exercised rather than assumed. Both are tagged `seed: true`
    // so `list()` preserves this exact file order (non-seed entries are
    // returned newest-first by `list()` — orthogonal to what's under test here).
    writeFileSync(
      path(),
      JSON.stringify([
        {
          id: "s1",
          url: "https://gas-limited",
          label: "gas-limited",
          enabled: true,
          seed: true,
          addedAt: new Date().toISOString(),
          gasLimit: 1_800_000,
        },
        {
          id: "s2",
          url: "https://default-gas",
          label: "default-gas",
          enabled: true,
          seed: true,
          addedAt: new Date().toISOString(),
        },
      ]),
    );
    const txSenders = new TxSenderStore({ filePath: path() });

    const pool = new NodePool({ client: stubClient(hubFeed(["10.0.0.1", "10.0.0.2", "10.0.0.3"])) });
    await pool.refreshNow();

    const targets = resolveBroadcastTargets({ txSenders, pool });

    expect(targets).toHaveLength(5);
    const upload = targets.filter((t) => t.pool === "upload");
    const observation = targets.filter((t) => t.pool === "observation");
    expect(upload).toHaveLength(2);
    expect(observation).toHaveLength(3);
    expect(upload.map((t) => t.gasLimit)).toEqual([1_800_000, 2_000_000]);
    expect(observation.every((t) => t.gasLimit === DEFAULT_GAS_LIMIT)).toBe(true);
    expect(DEFAULT_GAS_LIMIT).toBe(2_000_000);
    // ordering: all upload targets before all observation targets
    expect(targets.map((t) => t.pool)).toEqual([
      "upload",
      "upload",
      "observation",
      "observation",
      "observation",
    ]);
  });

  it("excludes a disabled Upload Pool sender from the result", async () => {
    const txSenders = new TxSenderStore({ filePath: path() });
    const added = txSenders.add({ url: "https://disabled-me", label: "will-be-disabled" });
    txSenders.setEnabled(added.id, false);
    const pool = new NodePool({});

    const targets = resolveBroadcastTargets({ txSenders, pool });

    expect(targets.some((t) => t.url === "https://disabled-me")).toBe(false);
    expect(targets).toEqual([]);
  });

  it("returns [] for an empty TxSenderStore and a NodePool that was never refreshed", () => {
    const txSenders = new TxSenderStore({ filePath: path() });
    const pool = new NodePool({});

    expect(resolveBroadcastTargets({ txSenders, pool })).toEqual([]);
  });
});
