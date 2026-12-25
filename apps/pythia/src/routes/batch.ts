import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { assertChainId, PythiaValidationError, type FetchImpl } from "../dial/index.js";
import type { BatchStore } from "../broadcast/batchStore.js";
import { MAX_RELAY_BODY_BYTES } from "./relay.js";
import { PYTHIA_VALIDATION } from "./errorEnvelope.js";

export interface BatchRouteDeps {
  store: BatchStore;
  /** Injected fetch. Defaults to the global. Unused today — reserved for
   * a future route on this surface that needs to dial a node directly. */
  fetchImpl?: FetchImpl;
}

const sizeGuard = bodyLimit({
  maxSize: MAX_RELAY_BODY_BYTES,
  onError: (c: Context) => c.json({ error: "Request body too large" }, 413),
});

/**
 * Register the chunked batch-ingestion surface — `/stoachain/batch` and its
 * `:id` sub-routes — over a durable {@link BatchStore}.
 *
 * "Keyless" here means Pythia holds NO SIGNING KEYS: it signs nothing and only takes
 * custody of already-signed `cmds`. It does NOT mean unauthenticated. These routes sit
 * behind the connector gate (`RELAY_WRITE_PATH` in `stats/operational.ts`) and require
 * `x-pythia-key`, exactly like `/stoachain/send` and `/stoachain/broadcast`.
 *
 * That conflation is not hypothetical — this comment previously read "No auth gate", and
 * carrying the word "keyless" from the design docs (where it means "no signing keys") into
 * the authorization question is precisely how these lanes shipped ungated in v3.3.9-13.
 * See `docs/work/guaranteed-batch-delivery/design.md` step 2 and CHANGELOG 3.3.14.
 */
export function registerBatch(app: Hono, deps: BatchRouteDeps): void {
  app.post("/stoachain/batch", sizeGuard, async (c) => {
    const parsed = (await c.req.json().catch(() => null)) as {
      chainId?: unknown;
    } | null;

    if (parsed === null || typeof parsed !== "object") {
      return c.json(
        { code: PYTHIA_VALIDATION, error: "Request body must be a JSON object" },
        400,
      );
    }

    let chainId: number;
    try {
      chainId = assertChainId(parsed.chainId);
    } catch (err) {
      if (err instanceof PythiaValidationError) {
        return c.json({ code: PYTHIA_VALIDATION, error: err.message }, 400);
      }
      throw err;
    }

    const batchId = deps.store.create(chainId);
    return c.json({ batchId, chainId }, 201);
  });

  app.post("/stoachain/batch/:id/append", sizeGuard, async (c) => {
    const batchId = c.req.param("id");
    const parsed = (await c.req.json().catch(() => null)) as {
      cmds?: unknown;
      referenceTags?: unknown;
    } | null;

    if (parsed === null || typeof parsed !== "object") {
      return c.json(
        { code: PYTHIA_VALIDATION, error: "Request body must be a JSON object" },
        400,
      );
    }

    let cmds: unknown[];
    let referenceTags: unknown[] | undefined;
    try {
      if (!Array.isArray(parsed.cmds) || parsed.cmds.length === 0) {
        throw new PythiaValidationError("cmds is required and must be a non-empty array");
      }
      cmds = parsed.cmds;

      if (parsed.referenceTags !== undefined) {
        if (!Array.isArray(parsed.referenceTags)) {
          throw new PythiaValidationError("referenceTags must be an array");
        }
        if (parsed.referenceTags.length !== cmds.length) {
          throw new PythiaValidationError(
            "referenceTags must be the same length as cmds",
          );
        }
        // Every entry must be a string. `null`/`undefined` are holes, treated as
        // "this cmd has no tag", so a caller can tag only some of the chunk. Anything
        // else reaches better-sqlite3's binder: an object throws RangeError (a plain
        // object is read as a named-parameter bag), a boolean throws TypeError, and a
        // number binds silently against the declared `referenceTag?: string`.
        for (const tag of parsed.referenceTags) {
          if (tag !== undefined && tag !== null && typeof tag !== "string") {
            throw new PythiaValidationError(
              "referenceTags entries must be strings",
            );
          }
        }
        referenceTags = parsed.referenceTags;
      }
    } catch (err) {
      if (err instanceof PythiaValidationError) {
        return c.json({ code: PYTHIA_VALIDATION, error: err.message }, 400);
      }
      throw err;
    }

    const items = cmds.map((cmd, i) => ({
      cmd,
      // Validated above: each entry is a string or a hole. `?? undefined` collapses
      // a `null` hole so the store never sees a non-string `referenceTag`.
      referenceTag: referenceTags
        ? ((referenceTags[i] as string | null | undefined) ?? undefined)
        : undefined,
    }));

    const result = deps.store.append(batchId, items);
    if ("error" in result) {
      const status = deps.store.status(batchId) === undefined ? 404 : 400;
      return c.json({ code: PYTHIA_VALIDATION, error: result.error }, status);
    }

    return c.json(result, 200);
  });

  app.post("/stoachain/batch/:id/finalize", sizeGuard, async (c) => {
    const batchId = c.req.param("id");
    const parsed = (await c.req.json().catch(() => null)) as {
      totalExpected?: unknown;
    } | null;

    if (
      parsed === null ||
      typeof parsed !== "object" ||
      typeof parsed.totalExpected !== "number"
    ) {
      return c.json(
        { code: PYTHIA_VALIDATION, error: "totalExpected is required and must be a number" },
        400,
      );
    }

    const result = deps.store.finalize(batchId, parsed.totalExpected);
    if ("error" in result) {
      const status = deps.store.status(batchId) === undefined ? 404 : 400;
      return c.json({ code: PYTHIA_VALIDATION, error: result.error }, status);
    }

    return c.json(result, 200);
  });

  app.get("/stoachain/batch/:id", (c) => {
    const batchId = c.req.param("id");
    const status = deps.store.status(batchId);
    if (status === undefined) {
      return c.json({ code: PYTHIA_VALIDATION, error: "unknown batch id" }, 404);
    }
    return c.json(status, 200);
  });
}
