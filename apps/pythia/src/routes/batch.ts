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
  /**
   * Sink for REJECTED ingestion attempts. Defaults to `console.warn`.
   *
   * This exists because a rejection used to be completely silent: the metering
   * middleware skips any `status >= 400`, nothing logged a 413, and no panel showed
   * one. On 2026-12-27 that made 1,494 consecutive rejections invisible, and the
   * operator saw only an empty batch and a starving mempool. A refusal to ingest is
   * an operational event and must leave a trace.
   */
  onRejected?: (line: string) => void;
}

/**
 * Maximum legs in ONE `append` chunk.
 *
 * Deliberately equal to khronoton-core's default `chunkSize` (1000). A server cap
 * BELOW the client library's default means the library's out-of-the-box behaviour
 * is unusable — which is exactly what happened on 2026-12-27: the hub sent a
 * 498-leg chunk, Pythia rejected it 1,494 times with a bare "Request body too
 * large", and a 753-leg evict run hung for two hours having delivered nothing.
 */
export const MAX_APPEND_CMDS = 1000;

/**
 * Byte ceiling for the batch-ingestion lane, deliberately NOT
 * {@link MAX_RELAY_BODY_BYTES}.
 *
 * 1 MiB is right for `/send` (one signed command). It is wrong here by an order of
 * magnitude: this lane exists to ingest 51..1000-leg fan-outs. A real signed
 * `{cmd,hash,sigs}` envelope was MEASURED at 4,244 bytes, so a full
 * {@link MAX_APPEND_CMDS} chunk is ~4.05 MiB. 8 MiB is that with 2x headroom, which
 * keeps the COUNT cap the one that fires in practice — a byte-limit 413 tells a
 * caller nothing about how many legs to send next.
 *
 * The prior sizing came from the claim in `relay.ts` that "a signed Pact command is
 * small (well under a KB)". That is false for a real command carrying signers and a
 * capability list; the measurement above supersedes it.
 */
export const MAX_BATCH_BODY_BYTES = 8 * 1024 * 1024;

const mib = (n: number) => `${(n / (1024 * 1024)).toFixed(2)} MiB`;

/**
 * Last-resort byte guard. Fires before the body is buffered, so the leg COUNT is
 * not knowable here — the message names the observed size and the ceiling instead,
 * which is still enough for a caller to halve its chunk size and retry.
 */
function makeSizeGuard(reject: (line: string) => void) {
  return bodyLimit({
    maxSize: MAX_BATCH_BODY_BYTES,
    onError: (c: Context) => {
      const got = Number(c.req.header("content-length") ?? 0);
      const error =
        `request body too large: ${got > 0 ? mib(got) : "unknown size"} ` +
        `(max ${mib(MAX_BATCH_BODY_BYTES)} per request). ` +
        `Reduce chunkSize — at most ${MAX_APPEND_CMDS} cmds per append.`;
      reject(`pythia batch: REJECTED ${c.req.method} ${c.req.path} 413 — ${error}`);
      return c.json({ code: PYTHIA_VALIDATION, error }, 413);
    },
  });
}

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
  const reject = deps.onRejected ?? ((line: string) => console.warn(line));
  const sizeGuard = makeSizeGuard(reject);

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

      // The count cap is the one meant to fire: it names a number the caller can
      // act on directly (halve the chunk), unlike a byte ceiling.
      if (cmds.length > MAX_APPEND_CMDS) {
        const error =
          `too many cmds in one append: ${cmds.length} ` +
          `(max ${MAX_APPEND_CMDS} per request). Split into smaller chunks.`;
        reject(
          `pythia batch: REJECTED append ${batchId} 413 — ${error}`,
        );
        return c.json({ code: PYTHIA_VALIDATION, error }, 413);
      }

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
      // Status is the ONLY per-reason decision here; logging is unconditional. A capacity
      // refusal is a 413, exactly like the per-chunk count cap above: the body is
      // well-formed, there is simply no room for these legs, and "send fewer, or start a
      // new batch" is the right reaction. An unknown batch is a 404. Everything else — the
      // three per-leg doors and the drain projection — is a 400: well-formed, but
      // undeliverable, and no smaller chunk would help, so 413 would advise the one thing
      // that cannot work. The cause comes from the store's `reason` discriminant, never
      // from matching its prose, so rewording a message cannot change a status code.
      const status =
        result.reason === "over-capacity" ? 413 : result.reason === "unknown-batch" ? 404 : 400;
      // Deliberately not a list of reasons: on 2026-12-27, 1,494 silent rejections cost two
      // hours, and a per-reason allow-list is exactly how the next reason code ships
      // unlogged. Default to logging; let the status switch above be the only thing a new
      // reason has to opt into.
      reject(`pythia batch: REJECTED append ${batchId} ${status} — ${result.error}`);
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
      // Same shape as append: status per reason, logging unconditional. A feasibility
      // refusal is 400, not 413 — the request is well-formed and no smaller chunk would
      // help; the batch as signed cannot be delivered before its own legs expire. It is
      // also the refusal an operator most needs to see, since the alternative was
      // discovering the same arithmetic hours later as a pile of dead legs.
      const status = result.reason === "unknown-batch" ? 404 : 400;
      reject(`pythia batch: REJECTED finalize ${batchId} ${status} — ${result.error}`);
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
