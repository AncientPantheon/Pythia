import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { registerHealthz } from "./healthz.js";
import type { HealthSnapshot } from "../health/index.js";

function appWith(snapshot: HealthSnapshot): Hono {
  const app = new Hono();
  registerHealthz(app, { resolve: async () => snapshot });
  return app;
}

interface HealthzBody {
  service: string;
  active: { sourceId: string; url: string };
  routing: string;
  sources: { id: string; url: string; role: string; reachable: boolean }[];
}

async function healthzBody(app: Hono): Promise<{ res: Response; body: HealthzBody }> {
  const res = await app.request("/healthz");
  return { res, body: (await res.json()) as HealthzBody };
}

const GREEN: HealthSnapshot = {
  active: { sourceId: "stoachain-primary", url: "https://primary.example" },
  routing: "primary",
  sources: [
    { id: "stoachain-primary", url: "https://primary.example", role: "primary", reachable: true },
    { id: "stoachain-fallback", url: "https://fallback.example", role: "fallback", reachable: true },
  ],
};

const AMBER: HealthSnapshot = {
  active: { sourceId: "stoachain-fallback", url: "https://fallback.example" },
  routing: "fallback",
  sources: [
    { id: "stoachain-primary", url: "https://primary.example", role: "primary", reachable: false },
    { id: "stoachain-fallback", url: "https://fallback.example", role: "fallback", reachable: true },
  ],
};

const RED: HealthSnapshot = {
  active: { sourceId: "stoachain-primary", url: "https://primary.example" },
  routing: "unreachable",
  sources: [
    { id: "stoachain-primary", url: "https://primary.example", role: "primary", reachable: false },
    { id: "stoachain-fallback", url: "https://fallback.example", role: "fallback", reachable: false },
  ],
};

describe("GET /healthz", () => {
  it("reports GREEN backing — routing 'primary', both sources reachable, HTTP 200", async () => {
    const { res, body } = await healthzBody(appWith(GREEN));
    expect(res.status).toBe(200);
    expect(body.service).toBe("ok");
    expect(body.routing).toBe("primary");
    expect(body.active).toEqual({
      sourceId: "stoachain-primary",
      url: "https://primary.example",
    });
    expect(body.sources).toEqual(GREEN.sources);
  });

  it("reports AMBER backing — routing 'fallback', primary unreachable / fallback reachable", async () => {
    const { res, body } = await healthzBody(appWith(AMBER));
    expect(res.status).toBe(200);
    expect(body.routing).toBe("fallback");
    expect(body.sources.find((s) => s.role === "primary")?.reachable).toBe(false);
    expect(body.sources.find((s) => s.role === "fallback")?.reachable).toBe(true);
  });

  it("stays HTTP 200 with service:'ok' even when routing is 'unreachable' (service liveness != source health)", async () => {
    // The process answering IS the liveness proof — source health is body-only.
    const { res, body } = await healthzBody(appWith(RED));
    expect(res.status).toBe(200);
    expect(body.service).toBe("ok");
    expect(body.routing).toBe("unreachable");
    expect(body.sources.every((s) => s.reachable === false)).toBe(true);
  });

  it("distinguishes all three states — the three scenarios yield three distinct routing values and reachability tuples", async () => {
    const { body: green } = await healthzBody(appWith(GREEN));
    const { body: amber } = await healthzBody(appWith(AMBER));
    const { body: red } = await healthzBody(appWith(RED));

    const routings = [green.routing, amber.routing, red.routing];
    expect(new Set(routings).size).toBe(3);
    expect(routings).toEqual(["primary", "fallback", "unreachable"]);

    const tuple = (b: HealthzBody) =>
      b.sources.map((s) => s.reachable).join(",");
    const tuples = new Set([tuple(green), tuple(amber), tuple(red)]);
    expect(tuples.size).toBe(3);
  });
});

describe("GET /healthz — automaton liveness (green check)", () => {
  const CAPS_LIVE = {
    khronotonTick: true,
    activationPipeline: true,
    selfConnectorLinked: true,
    verifiersRegistered: 2,
  };

  it("omits the automaton block entirely when no capabilities thunk is wired", async () => {
    const app = new Hono();
    registerHealthz(app, { resolve: async () => GREEN });
    const body = (await (await app.request("/healthz")).json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("automaton");
  });

  it("reports live:true only when tick + pipeline + self-link are ALL up", async () => {
    const app = new Hono();
    registerHealthz(app, { resolve: async () => GREEN, capabilities: () => CAPS_LIVE });
    const body = (await (await app.request("/healthz")).json()) as {
      automaton: { live: boolean; khronotonTick: boolean; verifiersRegistered: number };
    };
    expect(body.automaton.live).toBe(true);
    expect(body.automaton.khronotonTick).toBe(true);
    expect(body.automaton.verifiersRegistered).toBe(2);
  });

  it("reports live:false when any core capability is down (self-connector not linked)", async () => {
    const app = new Hono();
    registerHealthz(app, {
      resolve: async () => GREEN,
      capabilities: () => ({ ...CAPS_LIVE, selfConnectorLinked: false }),
    });
    const body = (await (await app.request("/healthz")).json()) as {
      automaton: { live: boolean; selfConnectorLinked: boolean };
    };
    expect(body.automaton.live).toBe(false);
    expect(body.automaton.selfConnectorLinked).toBe(false);
  });

  it("does NOT let verifiersRegistered:0 pull liveness down — it's a readiness signal, not a gate", async () => {
    const app = new Hono();
    registerHealthz(app, {
      resolve: async () => GREEN,
      capabilities: () => ({ ...CAPS_LIVE, verifiersRegistered: 0 }),
    });
    const body = (await (await app.request("/healthz")).json()) as {
      automaton: { live: boolean; verifiersRegistered: number };
    };
    expect(body.automaton.live).toBe(true);
    expect(body.automaton.verifiersRegistered).toBe(0);
  });
});

describe("GET /healthz — pool-aware", () => {
  it("checks the live read pair (not the config seeds) when a pool is wired", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    try {
      const pool = {
        pickReadPair: () => ({
          primary: { id: "hub-x", url: "https://hub-x.example" },
          fallback: { id: "up-y", url: "https://up-y.example" },
        }),
      };
      const app = new Hono();
      registerHealthz(app, { pool });
      const res = await app.request("/healthz");
      expect(res.status).toBe(200);
      const body = (await res.json()) as HealthzBody;
      // the POOL's nodes are what /healthz reports, not stoachain-primary/fallback
      expect(body.sources.map((s) => s.id)).toContain("hub-x");
      expect(body.sources.some((s) => s.id.startsWith("stoachain-"))).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("GET /healthz — hub fleet slot count", () => {
  const poolWith = (slots: number) => ({
    pickReadPair: () => null,
    feedHealth: () => ({ slots }),
  });

  it("surfaces the live slot count a pool reports (7 slots → fleet.slots 7)", async () => {
    // The consumer of the batched /local lane could not tell how many nodes are
    // live (it saw 2 sources, the owner believed 7). Without this, fleet size is
    // unobservable and the lane's speedup is unverifiable.
    const app = new Hono();
    registerHealthz(app, { resolve: async () => GREEN, pool: poolWith(7) });
    const body = (await (await app.request("/healthz")).json()) as { fleet: { slots: number } };
    expect(body.fleet.slots).toBe(7);
  });

  it("reports fleet.slots 0 (present, numeric) when the pool reports no slots", async () => {
    // "none" must be readable as a number, never as an absent key — a machine
    // consumer must not have to distinguish "absent" from "zero".
    const app = new Hono();
    registerHealthz(app, { resolve: async () => GREEN, pool: poolWith(0) });
    const body = (await (await app.request("/healthz")).json()) as { fleet: { slots: number } };
    expect(body.fleet.slots).toBe(0);
    expect(typeof body.fleet.slots).toBe("number");
  });

  it("reports fleet.slots 0 when no pool is wired at all", async () => {
    const app = new Hono();
    registerHealthz(app, { resolve: async () => GREEN });
    const body = (await (await app.request("/healthz")).json()) as { fleet: { slots: number } };
    expect(body.fleet.slots).toBe(0);
  });

  it("reports fleet.slots 0 when the wired pool exposes no feedHealth (older stub shape)", async () => {
    const app = new Hono();
    registerHealthz(app, {
      resolve: async () => GREEN,
      pool: {
        pickReadPair: () => ({
          primary: { id: "hub-x", url: "https://hub-x.example" },
          fallback: { id: "up-y", url: "https://up-y.example" },
        }),
      },
    });
    const body = (await (await app.request("/healthz")).json()) as { fleet: { slots: number } };
    expect(body.fleet.slots).toBe(0);
  });

  it("does NOT let the slot count move health status — 0 slots with a reachable pair stays exactly as it is today", async () => {
    // /healthz is the blue-green cut-over gate (deploy/host/pythia-deploy.sh
    // health-checks it). If fleet size ever fed into status or routing, an empty
    // hub feed would block a deploy. Pin that it cannot.
    const withoutPool = new Hono();
    registerHealthz(withoutPool, { resolve: async () => GREEN });
    const bare = await withoutPool.request("/healthz");
    const bareBody = (await bare.json()) as Record<string, unknown>;

    const empty = new Hono();
    registerHealthz(empty, { resolve: async () => GREEN, pool: poolWith(0) });
    const emptyRes = await empty.request("/healthz");
    const emptyBody = (await emptyRes.json()) as Record<string, unknown>;

    expect(emptyRes.status).toBe(bare.status);
    expect(emptyBody).toEqual(bareBody);

    // …and a full fleet does not paper over a RED backing either.
    const red = new Hono();
    registerHealthz(red, { resolve: async () => RED, pool: poolWith(7) });
    const redRes = await red.request("/healthz");
    const redBody = (await redRes.json()) as { service: string; routing: string };
    expect(redRes.status).toBe(200);
    expect(redBody.service).toBe("ok");
    expect(redBody.routing).toBe("unreachable");
  });

  it("keeps the pre-existing response contract intact — same keys, same types, HTTP 200 (deploy cut-over gate)", async () => {
    // An uptime probe and the blue-green deploy parse this body. The slot count
    // is purely additive: no pre-existing field may change name, type or meaning.
    const app = new Hono();
    registerHealthz(app, {
      resolve: async () => AMBER,
      pool: poolWith(7),
      capabilities: () => ({
        khronotonTick: true,
        activationPipeline: true,
        selfConnectorLinked: true,
        verifiersRegistered: 2,
      }),
    });
    const res = await app.request("/healthz");
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.service).toBe("ok");
    expect(typeof body.version).toBe("string");
    expect(body.active).toEqual(AMBER.active);
    expect(body.routing).toBe("fallback");
    expect(body.sources).toEqual(AMBER.sources);
    expect(body.pactSurface).toBeTypeOf("object");
    expect(body.automaton).toMatchObject({ live: true, verifiersRegistered: 2 });
    // The ONLY new top-level key is `fleet`.
    expect(new Set(Object.keys(body))).toEqual(
      new Set(["service", "version", "active", "routing", "sources", "pactSurface", "automaton", "fleet"]),
    );
  });
});
