import { describe, it, expect, vi } from "vitest";
import {
  mempoolMember,
  mempoolMemberOnNode,
  mempoolStatus,
  mempoolStatusOnNode,
} from "./mempool.js";
import { PythiaValidationError, PythiaPoolExhaustedError } from "../dial/index.js";
import { PythiaUpstreamError } from "../reads/errors.js";
import type { SourceConfig } from "../config/index.js";

const primary: SourceConfig = {
  id: "stoachain-primary",
  url: "https://primary.example",
  role: "primary",
  chain: "stoachain",
};
const fallback: SourceConfig = {
  id: "stoachain-fallback",
  url: "https://fallback.example",
  role: "fallback",
  chain: "stoachain",
};

const KEY_A = "reqkey-a";
const KEY_B = "reqkey-b";
const KEY_C = "reqkey-c";

/** A 200 JSON body exactly as the node serializes it — key insertion order is
 * preserved through JSON.stringify/parse, which is what lets the order test
 * below make a real claim about the wire. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A non-JSON body (node plain-text error, proxy HTML page). */
function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

const deps = (fetchImpl: unknown) => ({
  primary,
  fallback,
  fetchImpl: fetchImpl as never,
});

describe("mempoolMember", () => {
  it("maps each membership by REQUEST KEY even when the node answers in reverse order", async () => {
    // The node does not guarantee answer order. Position-keyed parsing would
    // give KEY_A the answer meant for KEY_C — i.e. report a pending transaction
    // as badlisted and stop re-offering it, or the inverse: re-offer a
    // transaction the node is holding. The fixture answers C,B,A for a request
    // of A,B,C, so any positional read is wrong on every key.
    const body = { [KEY_C]: "badlisted", [KEY_B]: "unknown", [KEY_A]: "pending" };
    expect(Object.keys(body)).toEqual([KEY_C, KEY_B, KEY_A]);
    const fetchImpl = vi.fn(async () => json(body));

    const out = await mempoolMember([KEY_A, KEY_B, KEY_C], 0, deps(fetchImpl));

    expect(out.get(KEY_A)).toBe("pending");
    expect(out.get(KEY_B)).toBe("unknown");
    expect(out.get(KEY_C)).toBe("badlisted");
  });

  it("maps a key the node omitted from the answer to 'unknown'", async () => {
    // A key absent from the response is NOT a missing map entry the caller has
    // to special-case: `unknown` already means "we cannot tell you". A caller
    // reading `undefined` could just as easily read it as "gone".
    const fetchImpl = vi.fn(async () => json({ [KEY_A]: "pending" }));

    const out = await mempoolMember([KEY_A, KEY_B], 0, deps(fetchImpl));

    expect(out.get(KEY_B)).toBe("unknown");
    expect(out.size).toBe(2);
  });

  it.each([
    ["an unrecognised string", "weird"],
    ["a number", 42],
    ["null", null],
    ["a boolean (the shape we originally asked them for)", true],
    ["a nested object", { held: true }],
  ])("maps %s membership value to 'unknown' without throwing", async (_label, value) => {
    // A future node value (or an older node's boolean) must degrade to the safe
    // value, never crash the parse — a throw here takes down the whole tick for
    // every key in the chunk.
    const fetchImpl = vi.fn(async () => json({ [KEY_A]: value }));

    const out = await mempoolMember([KEY_A], 0, deps(fetchImpl));

    expect(out.get(KEY_A)).toBe("unknown");
  });

  it("maps every key to 'unknown' when the 200 body is not an object at all", async () => {
    // JSON `null` parses fine and then kills any naive Object.entries() walk.
    const fetchImpl = vi.fn(async () => json(null));

    const out = await mempoolMember([KEY_A, KEY_B], 0, deps(fetchImpl));

    expect([...out.values()]).toEqual(["unknown", "unknown"]);
  });

  it("sends NO request at all for an empty requestKeys array", async () => {
    // Zero unresolved keys is the HEALTHY steady state of the observer loop.
    // Asking the node about nothing is a guaranteed-400 round trip, and the
    // governing rule is that no change may increase the requests a node sees.
    const fetchImpl = vi.fn(async () => json({}));

    const out = await mempoolMember([], 0, deps(fetchImpl));

    expect(out.size).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("POSTs {requestKeys} to the exact member path for the requested chain", async () => {
    // The path carries the network and chain segments; member answers for THIS
    // chain only, so a wrong chain segment is a wrong answer, not a 404.
    let url: string | undefined;
    let init: RequestInit | undefined;
    const fetchImpl = vi.fn(async (u: string, i?: RequestInit) => {
      url = u;
      init = i;
      return json({ [KEY_A]: "pending" });
    });

    await mempoolMember([KEY_A], 2, deps(fetchImpl));

    expect(url).toBe(
      "https://primary.example/chainweb/0.0/stoa/chain/2/pact/api/v1/mempool/member",
    );
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({ requestKeys: [KEY_A] });
  });

  it("rejects an out-of-range chainId with PythiaValidationError before any read", async () => {
    const fetchImpl = vi.fn(async () => json({}));

    await expect(
      mempoolMember([KEY_A], 99, deps(fetchImpl)),
    ).rejects.toBeInstanceOf(PythiaValidationError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails over to the fallback host when the primary's transport fails", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("primary")) throw new TypeError("fetch failed");
      return json({ [KEY_A]: "badlisted" });
    });

    const out = await mempoolMember([KEY_A], 0, deps(fetchImpl));

    expect(out.get(KEY_A)).toBe("badlisted");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("THROWS (never returns a map) when the whole request fails with a node error", async () => {
    // Deliberate: an unanswered request must be impossible to mistake for an
    // answer of all-unknown. A silent empty/all-unknown map lets the caller act
    // on "the node did not answer" as if it were data.
    const fetchImpl = vi.fn(async () => text("mempool/member unavailable", 503));

    await expect(
      mempoolMember([KEY_A], 0, deps(fetchImpl)),
    ).rejects.toBeInstanceOf(PythiaUpstreamError);
  });

  it("THROWS PythiaPoolExhaustedError when both hosts are down", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(
      mempoolMember([KEY_A, KEY_B], 0, deps(fetchImpl)),
    ).rejects.toBeInstanceOf(PythiaPoolExhaustedError);
  });
});

describe("mempoolStatus", () => {
  it("parses a well-formed {pending,capacity} body", async () => {
    const fetchImpl = vi.fn(async () => json({ pending: 1234, capacity: 10_000 }));

    const out = await mempoolStatus(0, deps(fetchImpl));

    expect(out).toEqual({ pending: 1234, capacity: 10_000 });
  });

  it("GETs the exact status path for the requested chain", async () => {
    let url: string | undefined;
    let init: RequestInit | undefined;
    const fetchImpl = vi.fn(async (u: string, i?: RequestInit) => {
      url = u;
      init = i;
      return json({ pending: 0, capacity: 10_000 });
    });

    await mempoolStatus(7, deps(fetchImpl));

    expect(url).toBe(
      "https://primary.example/chainweb/0.0/stoa/chain/7/pact/api/v1/mempool/status",
    );
    expect(init?.method).toBe("GET");
  });

  it.each([
    ["a non-2xx response", () => text("mempool status unavailable", 503)],
    ["a 200 that is not JSON (proxy page)", () => text("<html>502 Bad Gateway</html>")],
    ["a JSON null body", () => json(null)],
    ["both fields missing", () => json({})],
    ["capacity missing", () => json({ pending: 5 })],
    ["pending missing", () => json({ capacity: 10_000 })],
    ["string fields", () => json({ pending: "5", capacity: "10000" })],
    ["a negative pending", () => json({ pending: -1, capacity: 10_000 })],
    ["a capacity of 0", () => json({ pending: 0, capacity: 0 })],
    ["a fractional count", () => json({ pending: 1.5, capacity: 10_000 })],
  ])("returns null (never throws, never a partial object) for %s", async (_l, make) => {
    // Headroom falls back to NODE_MEMPOOL_CAPACITY on anything we did not fully
    // understand. A partially-parsed object (NaN/undefined capacity) would be
    // arithmetically poisonous downstream: a NaN headroom places nothing, or
    // places everything, depending on the comparison it lands in.
    const fetchImpl = vi.fn(async () => make());

    await expect(mempoolStatus(0, deps(fetchImpl))).resolves.toBeNull();
  });

  it("returns null when both hosts are down, instead of propagating PythiaPoolExhaustedError", async () => {
    // D5: headroom must never be a hard dependency on a reachable node.
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(mempoolStatus(0, deps(fetchImpl))).resolves.toBeNull();
  });

  it("fails over to the fallback host when the primary's transport fails", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("primary")) throw new TypeError("fetch failed");
      return json({ pending: 7, capacity: 10_000 });
    });

    const out = await mempoolStatus(0, deps(fetchImpl));

    expect(out).toEqual({ pending: 7, capacity: 10_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects an out-of-range chainId with PythiaValidationError before any read", async () => {
    // The never-throw guarantee covers NODE behaviour, not our own bad input: a
    // chainId outside 0-9 is a Pythia bug and is surfaced exactly as everywhere
    // else in the repo, before a request is built.
    const fetchImpl = vi.fn(async () => json({ pending: 0, capacity: 10_000 }));

    await expect(mempoolStatus(99, deps(fetchImpl))).rejects.toBeInstanceOf(
      PythiaValidationError,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------
// THE SINGLE-TARGET LANES. `BatchFiller` asks a target about ITS OWN mempool: "are you
// holding this key", "how full are you". No other host can answer either question, so
// there is nothing to fail over TO — `index.ts` expressed that by passing the same target
// as primary AND fallback, which `dial` reads as a two-entry list and walks twice.
//
// That doubling is free against a node that answers and against a node that refuses the
// connection, and ruinous against the case that actually matters: a node that ACCEPTS the
// connection and never responds, which is the shape of a node under memory pressure — the
// state we put a partner's node into. Each attempt then costs the dial's full 10s timeout
// before being classified as a transport failure, so the claimed T status GETs become 2T
// and the SEQUENTIAL member path becomes 5 chunks x 2 attempts x 10 s = 100 s added to one
// tick, every bit of it aimed at the node already struggling.
// ---------------------------------------------------------------------------------

const target = { id: "upload-sender-1", url: "https://target.example" };

/** What a HUNG host produces: the dial bounds every attempt with
 * `AbortSignal.timeout`, so a host that accepts the connection and never answers rejects
 * with this after `DEFAULT_DIAL_TIMEOUT_MS` — and `isTransportFailure` classifies it as
 * "that attempt never completed, try the next entry in the list". Modelled by its shape
 * rather than by a real 10s hang so the test stays hermetic and instant; the timeout
 * itself is `dial.test.ts`'s subject. */
function hungHost(): () => Promise<Response> {
  return async () => {
    throw Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    });
  };
}

describe("single-target mempool lanes", () => {
  it("dials a HUNG target exactly ONCE for a status read", async () => {
    const fetchImpl = vi.fn(hungHost());

    await expect(
      mempoolStatusOnNode(0, { node: target, fetchImpl: fetchImpl as never }),
    ).resolves.toBeNull();

    // Once. Not twice at 10s each against a node that is already failing to answer.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("dials a HUNG target exactly ONCE per member chunk", async () => {
    const fetchImpl = vi.fn(hungHost());

    await expect(
      mempoolMemberOnNode([KEY_A, KEY_B], 0, { node: target, fetchImpl: fetchImpl as never }),
    ).rejects.toBeInstanceOf(PythiaPoolExhaustedError);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // The two-host entry points still do what they say — one target passed as both primary
  // and fallback IS a two-entry list and is walked twice. Pinned so the cost of the old
  // wiring cannot quietly come back by someone "simplifying" `index.ts` to reuse them.
  it("the two-host entry points still attempt BOTH entries, which is why these exist", async () => {
    const statusFetch = vi.fn(hungHost());
    await expect(
      mempoolStatus(0, { primary: target, fallback: target, fetchImpl: statusFetch as never }),
    ).resolves.toBeNull();
    expect(statusFetch).toHaveBeenCalledTimes(2);

    const memberFetch = vi.fn(hungHost());
    await expect(
      mempoolMember([KEY_A], 0, { primary: target, fallback: target, fetchImpl: memberFetch as never }),
    ).rejects.toBeInstanceOf(PythiaPoolExhaustedError);
    expect(memberFetch).toHaveBeenCalledTimes(2);
  });

  it("asks the single target's own member and status paths for the requested chain", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      return json({ pending: 1, capacity: 10_000, [KEY_A]: "pending" });
    });

    const reading = await mempoolStatusOnNode(3, { node: target, fetchImpl: fetchImpl as never });
    const memberships = await mempoolMemberOnNode([KEY_A], 3, {
      node: target,
      fetchImpl: fetchImpl as never,
    });

    // Same parsing contract as the two-host pair — only the host list is different.
    expect(reading).toEqual({ pending: 1, capacity: 10_000 });
    expect(memberships.get(KEY_A)).toBe("pending");
    expect(urls).toEqual([
      "https://target.example/chainweb/0.0/stoa/chain/3/pact/api/v1/mempool/status",
      "https://target.example/chainweb/0.0/stoa/chain/3/pact/api/v1/mempool/member",
    ]);
  });
});
