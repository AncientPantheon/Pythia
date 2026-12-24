import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import type { MempoolSnapshot } from "../broadcast/mempoolObserver.js";
import { registerMempoolPublic } from "./mempoolPublic.js";

const SECRET_URL = "https://secret-node.example";

function appWith(snapshot: MempoolSnapshot): Hono {
  const app = new Hono();
  registerMempoolPublic(app, { observer: { snapshot: () => snapshot } });
  return app;
}

interface MempoolPublicBody {
  upload: { pending: number; mined: number; pilingUp: number };
  observation: { pending: number; mined: number; pilingUp: number };
}

describe("GET /api/mempool", () => {
  it("returns only aggregate totals, never the keys array or any node URL", async () => {
    // The whole point of this public route is the keyless invariant: it must
    // never leak an individual node URL or request key, even though the
    // observer's snapshot carries both. Plant a distinctive URL inside a
    // `keys` entry and assert it never makes it into the serialized response.
    const snapshot: MempoolSnapshot = {
      keys: [
        {
          requestKey: "rk-1",
          status: "pending",
          targetId: "target-1",
          url: SECRET_URL,
          pool: "upload",
          placedAt: new Date().toISOString(),
        },
      ],
      totals: {
        upload: { pending: 3, mined: 1, pilingUp: 0 },
        observation: { pending: 0, mined: 2, pilingUp: 1 },
      },
    };

    const res = await appWith(snapshot).request("/api/mempool");
    expect(res.status).toBe(200);
    const body = (await res.json()) as MempoolPublicBody;

    expect(body).toEqual({
      upload: { pending: 3, mined: 1, pilingUp: 0 },
      observation: { pending: 0, mined: 2, pilingUp: 1 },
    });
    expect(body).not.toHaveProperty("keys");
    expect(JSON.stringify(body)).not.toContain(SECRET_URL);
  });

  it("returns 200 with a zeroed shape when there is no broadcast activity yet", async () => {
    const snapshot: MempoolSnapshot = {
      keys: [],
      totals: {
        upload: { pending: 0, mined: 0, pilingUp: 0 },
        observation: { pending: 0, mined: 0, pilingUp: 0 },
      },
    };

    const res = await appWith(snapshot).request("/api/mempool");
    expect(res.status).toBe(200);
    const body = (await res.json()) as MempoolPublicBody;

    expect(body).toEqual({
      upload: { pending: 0, mined: 0, pilingUp: 0 },
      observation: { pending: 0, mined: 0, pilingUp: 0 },
    });
  });
});
