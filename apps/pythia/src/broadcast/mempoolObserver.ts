import { PollOutputsTooLargeError } from "../reads/poll.js";
import { PLACEMENT_RETENTION_MS } from "./db.js";
import type { PlacementStore } from "./placements.js";
import { MAX_PLACEMENTS_PER_TICK } from "./batchStore.js";

/**
 * `"expired"` is a FOURTH value and a RESOLVED one (design D1): the node reported
 * chainweb's `TxExpired`, so the tx's TTL elapsed while it was in no block and it
 * can never be mined. It is terminal in the same way `"mined"` is — the tick stops
 * polling it — but it is NOT mined, so it is counted into no pool bucket and no
 * node's load. Treating it as `"pending"` is what re-polled dead keys every 15 s
 * for the five days of {@link PLACEMENT_RETENTION_MS}.
 */
export type MempoolStatus = "pending" | "mined" | "piling-up" | "expired";

/** Has the node given a TERMINAL answer for this key? Mined and expired both end
 * the conversation, and `tick()` excludes both from the next poll; everything else
 * is still worth asking about. One predicate so the key list and the rollups can
 * never disagree about what "done" means. */
function isResolved(status: MempoolStatus | undefined): boolean {
  return status === "mined" || status === "expired";
}

export interface MempoolKeyView {
  requestKey: string;
  status: MempoolStatus;
  targetId: string;
  url: string;
  pool: string;
  placedAt: string;
  blockHeight?: number;
}

export interface MempoolPoolTotals {
  pending: number;
  mined: number;
  pilingUp: number;
}

export interface MempoolSnapshot {
  keys: MempoolKeyView[];
  totals: { upload: MempoolPoolTotals; observation: MempoolPoolTotals };
}

/** Per-node load for ONE node, as the rollup reports it.
 *
 * `unmined` is pending + piling-up: a piling-up key is still sitting in that
 * node's mempool, so it is load. Mined keys are counted into NEITHER field —
 * they are resolved, and (because the cache deliberately keeps them for the
 * admin view) a mined-inclusive count would only ever grow. */
export interface MempoolTargetLoad {
  unmined: number;
  pilingUp: number;
}

/**
 * The aggregate `/api/mempool` serves, computed in ONE pass over the cache and
 * allocating only the rollup — never the per-key {@link MempoolKeyView}s. That
 * is the point of its existence next to {@link MempoolSnapshot}: the public
 * endpoint is anonymous and unthrottled, so materialising a 7-field view per
 * cached key on every request made the per-request cost scale with all of the
 * gateway's historical traffic.
 *
 * `pilingUp` stays a COUNT here. The observer reports what it sees; turning it
 * into a boolean is an anonymisation decision, and that decision belongs to the
 * route that publishes it, where it is documented.
 */
export interface MempoolLoadRollup {
  totals: { upload: MempoolPoolTotals; observation: MempoolPoolTotals };
  byTarget: Map<string, MempoolTargetLoad>;
}

/**
 * Add ONE cached key to the pool totals {@link MempoolObserver.load} and
 * {@link MempoolObserver.snapshot} both publish. Shared by the two because a
 * regression test exists purely to prove they agree: two copies of this
 * three-way count drifted apart the moment a fourth status arrived.
 *
 * `"expired"` lands in NO bucket. It is not pending (nothing is waiting for it),
 * not mined (it never made a block), and not piling up (it occupies nothing), so
 * the three published counts no longer sum to the key count — deliberately. The
 * public `/api/mempool` divides `pending + pilingUp` by fleet capacity to publish
 * utilisation; folding dead keys into either term would report a node as loaded
 * with transactions that no longer exist, for the five days they stay cached.
 * `snapshot().keys` and `lookup()` still carry the status itself, which is where
 * a caller is meant to learn that its tx died.
 */
function countInto(
  totals: { upload: MempoolPoolTotals; observation: MempoolPoolTotals },
  pool: string,
  status: MempoolStatus,
): void {
  const bucket = pool === "upload" ? totals.upload : pool === "observation" ? totals.observation : undefined;
  if (!bucket) return;
  if (status === "mined") bucket.mined += 1;
  else if (status === "piling-up") bucket.pilingUp += 1;
  else if (status === "pending") bucket.pending += 1;
}

/** Resolve a batch of request keys to their CONFIRMATION outcome (the same
 * primitive `POST /stoachain/poll` already uses). A key still pending is
 * simply ABSENT from the returned map — an EXPIRED one is present and flagged,
 * because "the node has answered, and the answer is never" is information the
 * absence of a key cannot carry. */
export interface PollOutcome {
  final: boolean;
  /** The node answered `TxExpired`: TTL elapsed, in no block, unmineable forever.
   * Optional so a poll implementation that cannot distinguish it (or a node that
   * never reports it) keeps today's pending/final behaviour unchanged. */
  expired?: boolean;
  blockHeight?: number;
}

export type PollConfirmationFn = (requestKeys: string[]) => Promise<Map<string, PollOutcome>>;

export interface MempoolObserverOptions {
  placements: PlacementStore;
  poll: PollConfirmationFn;
  /** ms-epoch clock (injectable for deterministic piling-up tests). */
  clock?: () => number;
  /** How long a key may sit pending before it's shown as piling-up (default 5 min). */
  pilingUpAfterMs?: number;
  /** Poll-loop cadence when started (default 15s). */
  intervalMs?: number;
}

const DEFAULT_PILING_UP_AFTER_MS = 5 * 60_000;

/**
 * Most request keys in ONE `/poll` to a node.
 *
 * The tick used to send every unresolved key in a single request. On 2026-12-28
 * a StoaChain operator measured 117 KB bodies (~2,560 keys) every 15 s against
 * one node, with ~3 responses a minute over 50 KB; that node's memory reached
 * its 12 GB cap and it was OOM-killed three times in a day, while the siblings
 * we were not using sat at ~1 GB.
 *
 * The root cause was separate (we read `blockHeight` from the wrong field, so
 * nothing ever resolved — see reads/poll.ts), but an unbounded request is
 * unbounded regardless: one busy day rebuilds the same shape. 100 is the figure
 * the node operator asked for.
 *
 * 100 keys is still not a guarantee of an ACCEPTABLE RESPONSE. Chainweb
 * v3.3.0-stoa1 caps the stored outputs one `/poll` may return (16 MiB by default)
 * and answers HTTP 413 past it, so 100 fat keys can exceed a limit that 100 thin
 * ones do not. That refusal is where {@link MempoolObserver.pollChunk}'s halving
 * takes over (design R2): the ceiling the operator asked for is the STARTING size,
 * and the node's own cap decides how much smaller this particular 100 has to get.
 *
 * ADDENDUM (2026-12-31). 100 bounds ONE request and nothing else. The tick still
 * sent every unresolved key, 100 at a time, so the AGGREGATE a node received per
 * tick was unchanged: 250 POSTs at a 25,000-key backlog, 1,000 a minute, at one
 * node. The number of KEYS a tick may ask about is therefore bounded separately by
 * {@link MAX_KEYS_PER_TICK}, and this 100 is now the chunk size WITHIN that cap —
 * `ceil(500/100) = 5` requests per tick, at any backlog. The operator's figure and
 * the incident it came from are unchanged and still stand on their own.
 */
export const MAX_KEYS_PER_POLL = 100;

/**
 * Most request keys ONE tick may poll about, whatever the backlog — the bound that
 * makes the observer's request count a CONSTANT instead of a function of K.
 *
 * What it replaces: every unresolved key, every 15 s. At the 25,000-leg backlog
 * `MAX_BATCH_ITEMS` admits, that was **250 POSTs per tick — 1,000 a minute — aimed
 * at one node**, and a node answering 413 to everything was handed roughly 500 of
 * them per tick, forever, because the old split budget was also computed from K.
 * Chunking at {@link MAX_KEYS_PER_POLL} had fixed the request BODY (the 117 KB that
 * spiked a node's memory on 2026-12-28); it did nothing about the aggregate.
 *
 * Derivation, not a figure of taste: this equals `MAX_PLACEMENTS_PER_TICK` (500, in
 * `batchFiller.ts`). The observer must learn about placements at least as fast as
 * `BatchFiller` creates them, or the observed set falls permanently behind the
 * placed set — and since the filler computes per-target headroom FROM this cache, a
 * cap below the fill rate would feed it a view that is not merely late but
 * monotonically later every tick. At {@link MAX_KEYS_PER_POLL} keys a request that
 * is `500 / 100 = 5` requests per tick, the same shape as the filler's own
 * `MAX_MEMBER_QUERIES_PER_TICK = MAX_PLACEMENTS_PER_TICK / MAX_KEYS_PER_MEMBER_QUERY`.
 *
 * It is IMPORTED, not re-declared, from the leaf `batchStore.ts`. It cannot live in
 * `batchFiller.ts`, where it is used most, because that module imports THIS one and
 * dereferences it at MODULE SCOPE — so importing back is an ESM cycle that TDZ-throws
 * at boot under native ESM while vitest's lazy-getter transform hides it entirely:
 * green tests, dead container. Verified by importing the BUILT output in both orders
 * under plain node, which is the only check that can see this class of bug. The
 * equality below is therefore definitional now, not guarded by a test.
 *
 * ## Worst-case staleness, and why it is accepted
 *
 * Keys are rotated, not truncated (see {@link MempoolObserver.pollWindow}), so at a
 * 25,000-key backlog a given key is re-asked about every `25,000 / 500 = 50 ticks =
 * 12.5 minutes` rather than every 15 s. What that delays is precisely one thing: the
 * moment we learn a key has MINED or EXPIRED. It does not delay anything else —
 * `piling-up` is computed from `placedAt` for every unresolved key on every tick,
 * independently of the poll, so the ~5-minute threshold still fires on time for every
 * key in the backlog and no stuck key is hidden from an operator for 12.5 minutes.
 *
 * Judged against the figures: the chain absorbs ~0.49 legs/sec
 * (`CHAIN_ABSORPTION_LEGS_PER_SEC`), so a 25,000-leg backlog takes ~14.2 h to drain.
 * A 12.5-minute resolution lag is ~1.5 % of that, and during it the reported status
 * ("not mined yet") is what the key's own drain position says is TRUE for hours
 * either side. The filler is capped at the same 500/tick and needs the same 50 ticks
 * to place that backlog, so the observer is never slower than the thing it observes.
 * The error direction is the safe one: a mined key keeps counting as occupying its
 * node for up to 12.5 minutes, so headroom is UNDER-estimated and the fleet is
 * offered less, never more. The one visible cost is a false `piling-up` on a key that
 * has in fact mined — a stale row on an advisory view, against 245 fewer POSTs per
 * tick at the node the incident taught us not to flood.
 */
export const MAX_KEYS_PER_TICK = MAX_PLACEMENTS_PER_TICK;

/**
 * How long a key the node refused as too large ON ITS OWN is held back from the poll.
 *
 * A chunk of one cannot be halved, and `/poll` returns stored OUTPUTS: a single key
 * over the node's 16 MiB cap is a tx whose own output exceeds it, so NO batch size
 * can serve it. Re-asking it every tick is {@link PollOutputsTooLargeError}'s
 * documented contract ("a caller MUST shrink the batch and must never retry at the
 * same size") violated once per 15 s for the five days of
 * {@link PLACEMENT_RETENTION_MS} — 28,800 requests that cannot succeed, per key.
 *
 * An hour, rather than parking it for good, because the refusal is a property of the
 * ANSWERING NODE's configuration (`maxOutputBytes` is a node setting and our poll is
 * pool-routed, so a sibling with a larger cap may answer the next one): permanent
 * parking would turn a config an operator can fix into a blind spot that outlives the
 * fix. An hour brings the cost down to at most 120 requests across the key's whole
 * retention window while still picking a raised cap up within the hour, with no
 * restart. Held back, never hidden: the key stays cached, keeps ageing into
 * `piling-up`, and keeps appearing in `snapshot()`, `lookup()` and `load()` — the
 * operator sees a stuck key exactly as before, which is the whole point of not
 * quietly dropping it.
 */
export const REFUSED_KEY_BACKOFF_MS = 60 * 60_000;

/**
 * Smallest per-tick budget of extra (split) requests, used when the tick has too
 * few chunks for {@link MempoolObserver.tick}'s `ceil(K/100)` budget to pay for a
 * halving at all.
 *
 * 2 is the floor because a single refused chunk splits into exactly TWO halves:
 * a budget of 1 would re-ask the first half and silently abandon the second for
 * the whole tick, so the smallest possible tick could never demonstrate the fix
 * it exists for. The cost is one request above the doubled bound in a tick that
 * holds at most 100 keys — not the request shape the 2026-12-28 incident was
 * about, which was thousands of keys in one body.
 *
 * Both terms of that budget now derive from the CAPPED key count
 * ({@link MAX_KEYS_PER_TICK}) rather than from the backlog, so the extra requests a
 * 413 storm can buy no longer scale with K either: `2 x ceil(500/100) = 10` at any
 * backlog size, against the ~500 a node refusing everything used to receive.
 */
const MIN_SPLIT_REQUESTS_PER_TICK = 2;

const DEFAULT_INTERVAL_MS = 15_000;

/**
 * The **self-polling mempool viewer** — the observability upgrade to
 * `PlacementStore`. Unlike `TxTracker` (`apps/pythia/src/pyth/txTracker.ts`),
 * which deletes each key the moment it resolves and tracks billing state,
 * this cache is durable and organized by node: it keeps resolved (mined)
 * keys around so the admin page can show them, not just pending ones.
 */
export class MempoolObserver {
  private readonly placements: PlacementStore;
  private readonly poll: PollConfirmationFn;
  private readonly clock: () => number;
  private readonly pilingUpAfterMs: number;
  private readonly intervalMs: number;
  private readonly cache = new Map<
    string,
    { status: MempoolStatus; targetId: string; url: string; pool: string; placedAt: string; blockHeight?: number }
  >();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** True while a `tick()` is in flight. See the reentrancy guard in {@link tick}. */
  private ticking = false;
  /** Where the next tick resumes its {@link MAX_KEYS_PER_TICK} window — the first key
   * the previous tick did NOT ask about. A KEY, not an index: resolving the keys a
   * tick just polled shifts every later key down the list, and an index would then
   * step straight over the keys it was about to ask about. See {@link pollWindow}. */
  private pollCursor: string | undefined;
  /** Earliest ms-epoch at which a key refused as too large ON ITS OWN may be polled
   * again ({@link REFUSED_KEY_BACKOFF_MS}). Bounded by the cache, which {@link evict}
   * prunes on the same window — these entries are dropped with it. */
  private readonly refusedAlone = new Map<string, number>();

  constructor(opts: MempoolObserverOptions) {
    this.placements = opts.placements;
    this.poll = opts.poll;
    this.clock = opts.clock ?? (() => Date.now());
    this.pilingUpAfterMs = opts.pilingUpAfterMs ?? DEFAULT_PILING_UP_AFTER_MS;
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /**
   * One resolution pass: poll every known key not already RESOLVED (mined or
   * expired — see {@link isResolved}), and update the cache from the result.
   * Best-effort — a transient poll error just retries next tick (the unresolved
   * keys stay as they were).
   *
   * **Reentrant calls return immediately**, the same guard `BatchFiller.tick()`
   * has carried since v3.3.18 (its comment records the measurement that bought
   * it: "two overlapping ticks offered 20 items 40 times"). The observer needs it
   * for the same reason and a worse failure mode: `start()` fires this every 15 s
   * and `setInterval` does not wait for the previous callback, while one pass
   * polls its chunks SEQUENTIALLY and `dial` allows 10 s per attempt. A node that
   * accepts connections but answers slowly — the shape of a node under memory
   * pressure, i.e. exactly the state we put one into on 2026-12-28 — therefore
   * leaves a tick running for minutes while a NEW tick starts every 15 s, each
   * with its own sequential chain of requests aimed at the node that is already
   * failing. Nothing bounds that pile-up: the slower the node answers, the more
   * concurrent chains it is handed, which is the opposite of what a struggling
   * node needs and is how a bad minute becomes a dead node.
   *
   * Skipping is the right failure mode: no state changes, and the in-flight tick
   * is already polling the keys the skipped one would have asked about again. The
   * release is in a `finally` so a throw cannot leave the flag set — that would
   * wedge the observer permanently, serving one stale snapshot and never polling
   * again, with nothing after the first error to say so.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.resolve();
    } finally {
      this.ticking = false;
    }
  }

  /** The body of one {@link tick}, which owns the reentrancy guard around it. */
  private async resolve(): Promise<void> {
    const entries = this.placements.all();
    // ONE clock read for the whole pass, so the backoff window and the piling-up cut
    // are judged against the same instant even when the polls between them take
    // minutes — two reads would let a key be judged fresh and stale in one tick.
    const now = this.clock();
    const keys = Object.keys(entries).filter((rk) => !isResolved(this.cache.get(rk)?.status));
    if (keys.length === 0) {
      // Still evict: a fleet that has gone quiet is exactly when the cache
      // would otherwise sit on its whole history forever.
      this.evict();
      return;
    }

    // Chunked, and SEQUENTIALLY: the point is to stop handing one node a huge
    // body, which firing every chunk at once would not achieve. A failing chunk
    // costs only its own keys — they simply stay unresolved until the next tick,
    // which is the same outcome as a failed whole-poll but for 100 keys rather
    // than thousands.
    //
    // The split budget is shared by the WHOLE tick, and is what keeps `pollChunk`'s
    // halving from curing a 413 loop by flooding the node instead: one extra
    // request per chunk, so a tick costs at most `2 × ceil(P/100)` requests (plus
    // the {@link MIN_SPLIT_REQUESTS_PER_TICK} floor) no matter how many chunks are
    // refused — P being the keys this tick POLLS, which the paragraph below caps. Exhausting it leaves the remaining halves unresolved, which is
    // precisely today's outcome for a failed chunk.
    //
    // It is spent FIRST-COME, so one badly over-cap chunk can drill itself down to
    // single keys and leave the later chunks un-split for this tick. That is the
    // intended trade: outputs only exist for MINED txs, so a sub-chunk that comes
    // back under the cap resolves and leaves the key list for good — the backlog
    // shrinks from the front across ticks instead of every chunk inching down at
    // once, and the per-tick request ceiling holds either way.
    //
    // Both the chunk loop and that budget run over the ROTATED WINDOW, never over
    // the whole key list: with the window capped at MAX_KEYS_PER_TICK the whole
    // tick costs at most `2 x ceil(min(K, 500) / 100) = 10` POSTs at any backlog
    // size. POSTs, stated precisely: each `poll()` is one `pollConfirmations` call,
    // and that may ALSO dial one `/cut` GET — but only when a key it carries is
    // MINED and the node supplied neither `currentBlockHeight` nor
    // `confirmationDepth`, i.e. the pre-3.3.0 fail-safe path. Against such a node
    // the true ceiling is 10 POSTs plus up to 10 GETs; against a 3.3.0 node it is
    // 5 POSTs and no GET at all. The status refresh below still walks EVERY unresolved key,
    // because that costs nothing a node can feel and is what keeps a key the
    // rotation has not reached visible, and ageing, in the operator views.
    const asked = this.pollWindow(keys, now);
    const outcomes = new Map<string, PollOutcome>();
    const splitBudget = {
      left: Math.max(MIN_SPLIT_REQUESTS_PER_TICK, Math.ceil(asked.length / MAX_KEYS_PER_POLL)),
    };
    for (let i = 0; i < asked.length; i += MAX_KEYS_PER_POLL) {
      await this.pollChunk(asked.slice(i, i + MAX_KEYS_PER_POLL), outcomes, splitBudget, now);
    }

    for (const rk of keys) {
      const entry = entries[rk];
      const placement = entry.placements[0];
      const outcome = outcomes.get(rk);
      // `final` is checked before `expired` on purpose: a key the node reports as
      // mined IS mined, whatever else came back with it, and the mined reading is
      // the one with a block height behind it.
      const status: MempoolStatus = outcome?.final
        ? "mined"
        : outcome?.expired
          ? "expired"
          : now - new Date(entry.placedAt).getTime() >= this.pilingUpAfterMs
            ? "piling-up"
            : "pending";
      this.cache.set(rk, {
        status,
        targetId: placement?.targetId ?? "",
        url: placement?.url ?? "",
        pool: placement?.pool ?? "",
        placedAt: entry.placedAt,
        blockHeight: outcome?.final ? outcome.blockHeight : undefined,
      });
    }
    // AFTER the refresh, so a key the store has already pruned cannot be
    // re-admitted by this very tick and then outlive the window.
    this.evict();
  }

  /**
   * The keys THIS tick asks a node about: at most {@link MAX_KEYS_PER_TICK}, resuming
   * where the previous tick stopped and wrapping round the end of the list.
   *
   * Rotation is what makes the cap safe. A cap without it is worse than no cap at
   * all: the first 500 keys would be polled every 15 s for five days and key 501
   * would never be asked about once, so a tx that mined — or died — would be reported
   * as pending for the entire life of the backlog. With it, every key is asked about
   * exactly once per sweep of the list, `ceil(K / 500)` ticks apart (50 ticks, 12.5
   * minutes, at the 25,000-key backlog — the trade is argued in
   * {@link MAX_KEYS_PER_TICK}).
   *
   * The cursor is the KEY the next tick should start at, not its index, because the
   * list shrinks under it: the keys a tick polls are the keys most likely to resolve,
   * and every resolution shifts the rest of the list down one place, so an index
   * cursor would skip exactly the keys it had just decided to ask about next. When
   * the cursor key itself disappears (retention evicted it), the sweep restarts at
   * the head — one window polled twice, which is bounded, rather than a tail that is
   * never reached.
   *
   * Keys inside their {@link REFUSED_KEY_BACKOFF_MS} window are not candidates: a key
   * the node refused ALONE cannot be served at any size, so spending one of the five
   * requests on it would starve a key that can be.
   */
  private pollWindow(unresolved: string[], now: number): string[] {
    const pollable =
      this.refusedAlone.size === 0
        ? unresolved
        : unresolved.filter((rk) => (this.refusedAlone.get(rk) ?? 0) <= now);
    if (pollable.length === 0) return [];
    const resumeAt = this.pollCursor === undefined ? -1 : pollable.indexOf(this.pollCursor);
    const from = resumeAt >= 0 ? resumeAt : 0;
    const take = Math.min(pollable.length, MAX_KEYS_PER_TICK);
    const rotated: string[] = [];
    for (let i = 0; i < take; i += 1) rotated.push(pollable[(from + i) % pollable.length]!);
    this.pollCursor = pollable[(from + take) % pollable.length];
    return rotated;
  }

  /**
   * Poll ONE chunk, halving it if the node refused it for SIZE (design R2).
   *
   * HTTP 413 `poll outputs too large` is a DETERMINISTIC refusal: the identical
   * keys at the identical size will be refused forever. Leaving such a chunk to
   * the next tick — what the blanket `catch` below still does for every other
   * error — therefore re-offers a request that cannot ever succeed, every 15 s,
   * for the five days a key is retained. That is the 2026-12-28 incident's bug
   * class wearing the node's new output cap as a hat, so this one error (and only
   * this one) is answered by shrinking the batch inside the SAME tick.
   *
   * Three things bound it, because "retry smaller" is itself a way to flood a node:
   * - a single key is never split further. It cannot be, and re-asking it would be
   *   the same-size retry with extra steps, so it is dropped for this tick and left
   *   unresolved — and, since `/poll` returns stored OUTPUTS and one tx's outputs
   *   alone are over the cap, held back from the next {@link REFUSED_KEY_BACKOFF_MS}
   *   of ticks as well. Retrying it every 15 s was the same-size retry the error's
   *   own contract forbids, wearing a chunk of one as a disguise.
   * - every retry spends from the tick-wide `budget`, so the worst case is linear
   *   in the backlog rather than the `2L-1` requests a full halving tree over L
   *   keys would cost (199 for one 100-key chunk).
   * - the halves are awaited one after the other. Firing them concurrently would
   *   hand the node the same total work in the same instant, which is the opposite
   *   of what shrinking the batch is for.
   *
   * Any other failure keeps today's behaviour byte for byte: the chunk is left
   * unresolved and the tick moves on. A transient 500 or a reset socket is not a
   * size problem, and halving it would only double what a struggling node receives.
   */
  private async pollChunk(
    chunk: string[],
    outcomes: Map<string, PollOutcome>,
    budget: { left: number },
    now: number,
  ): Promise<void> {
    try {
      for (const [k, v] of await this.poll(chunk)) outcomes.set(k, v);
    } catch (error) {
      if (!(error instanceof PollOutputsTooLargeError)) {
        // leave this chunk unresolved; the next tick retries it
        return;
      }
      if (chunk.length <= 1) {
        // Nothing left to halve. The refusal is deterministic and about THIS key, so
        // the next tick asking again changes nothing — back it off instead, visibly
        // (the cache entry stays, and keeps ageing).
        const only = chunk[0];
        if (only !== undefined) this.refusedAlone.set(only, now + REFUSED_KEY_BACKOFF_MS);
        return;
      }
      const mid = Math.ceil(chunk.length / 2);
      for (const half of [chunk.slice(0, mid), chunk.slice(mid)]) {
        if (budget.left <= 0) return;
        budget.left -= 1;
        await this.pollChunk(half, outcomes, budget, now);
      }
    }
  }

  /**
   * Bound the cache on the SAME window `PlacementStore.prune` uses
   * ({@link PLACEMENT_RETENTION_MS}): past 2.5 × the chain's max TTL a request
   * key is necessarily resolved, so an entry older than that is outliving its
   * own source row. Without this the cache never shrank at all, which is what
   * made every anonymous `/api/mempool` request cost O(total historical
   * traffic). Driven by the injected `clock()` so it is deterministic in tests.
   */
  private evict(): void {
    const cutoff = this.clock() - PLACEMENT_RETENTION_MS;
    for (const [requestKey, v] of this.cache) {
      if (new Date(v.placedAt).getTime() < cutoff) {
        this.cache.delete(requestKey);
        // Bound {@link refusedAlone} by the cache rather than letting it accumulate a
        // row per key the fleet has ever refused.
        this.refusedAlone.delete(requestKey);
      }
    }
  }

  /** ONE cached key, by direct index hit — no array built, no scan. The public
   * key route runs on this: `snapshot().keys` is an array whose length grows
   * with fleet traffic, so indexing it per probe (let alone scanning it) put an
   * O(N) allocation on an ungated endpoint. */
  lookup(requestKey: string): MempoolKeyView | undefined {
    const v = this.cache.get(requestKey);
    if (!v) return undefined;
    return {
      requestKey,
      status: v.status,
      targetId: v.targetId,
      url: v.url,
      pool: v.pool,
      placedAt: v.placedAt,
      blockHeight: v.blockHeight,
    };
  }

  /** The aggregate behind `/api/mempool` — see {@link MempoolLoadRollup}. */
  load(): MempoolLoadRollup {
    const totals = {
      upload: { pending: 0, mined: 0, pilingUp: 0 },
      observation: { pending: 0, mined: 0, pilingUp: 0 },
    };
    const byTarget = new Map<string, MempoolTargetLoad>();
    for (const v of this.cache.values()) {
      countInto(totals, v.pool, v.status);
      let row = byTarget.get(v.targetId);
      if (!row) {
        row = { unmined: 0, pilingUp: 0 };
        byTarget.set(v.targetId, row);
      }
      // Expired joins mined in counting towards NO node's load: the tx is dead, it
      // holds no mempool slot, and it will never hold one again. Counting it as
      // unmined would publish a node as busy with keys that no longer exist, for
      // the whole retention window.
      if (isResolved(v.status)) continue;
      row.unmined += 1;
      if (v.status === "piling-up") row.pilingUp += 1;
    }
    return { totals, byTarget };
  }

  /** The current cached view (never triggers a network call). */
  snapshot(): MempoolSnapshot {
    const totals = {
      upload: { pending: 0, mined: 0, pilingUp: 0 },
      observation: { pending: 0, mined: 0, pilingUp: 0 },
    };
    const keys: MempoolKeyView[] = [];
    for (const [requestKey, v] of this.cache) {
      keys.push({
        requestKey,
        status: v.status,
        targetId: v.targetId,
        url: v.url,
        pool: v.pool,
        placedAt: v.placedAt,
        blockHeight: v.blockHeight,
      });
      countInto(totals, v.pool, v.status);
    }
    return { keys, totals };
  }

  /** Start the periodic resolution loop. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // See `BatchFiller.start()` for the full reasoning: a bare `void
      // this.tick()` lets any throw inside a tick become an unhandled
      // rejection, which under Node's default settings kills the process on a
      // timer. A failed tick keeps the last good snapshot and retries next tick.
      void this.tick().catch(() => {
        /* keep the previous snapshot; the next tick refreshes it */
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
