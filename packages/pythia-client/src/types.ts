/**
 * Response and input types for the Pythia client. These are re-declared locally
 * (NOT imported from the private `apps/pythia` service package) so the SDK stays
 * dependency-light. The shapes mirror the keyless gateway's transport surface so
 * a consumer gets the exact wire contract. Node responses (read/send) pass
 * through verbatim as `unknown`; only the poll result has a typed shape.
 */

/** The active-routing tri-state the `/healthz` snapshot reports. */
export type Routing = "primary" | "fallback" | "unreachable";

/** One source's individual reachability, as reported by `/healthz`. */
export interface SourceHealth {
  id: string;
  url: string;
  role: "primary" | "fallback";
  reachable: boolean;
}

/** The service liveness snapshot returned by `GET /healthz` (always HTTP 200). */
export interface HealthSnapshot {
  service: "ok";
  active: { sourceId: string; url: string };
  routing: Routing;
  sources: SourceHealth[];
}

/**
 * A REFRESHABLE `x-pythia-key` source — a `get()` (like a supplier function) PLUS
 * an `invalidate()` that drops the current secret so the next `get()` re-mints.
 * Passing one of these enables `PythiaClient`'s SELF-HEAL: on a gated `401
 * { error: "invalid or expired connector key" }` (e.g. after a gateway restart
 * orphaned the ephemeral key), the client calls `invalidate()`, re-mints, and
 * retries the request once. `PythiaConnector.asKeySource()` /
 * `DualLinkConnector.asKeySource()` return this shape.
 */
export interface RefreshablePythiaKey {
  get(): string | undefined | Promise<string | undefined>;
  invalidate(): Promise<void>;
}

/** Constructor options for {@link PythiaClient}. `fetchImpl` defaults to the
 * runtime global `fetch`; inject it for tests or a custom transport. */
export interface PythiaClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  /** Optional `x-pythia-key` gated-access header — a static string, a supplier
   * function resolved fresh per request (e.g. `PythiaConnector.keyProvider()`),
   * or a {@link RefreshablePythiaKey} to also get 401 self-heal (recommended —
   * `connector.asKeySource()`). See `Transport.resolvePythiaKey`. */
  pythiaKey?:
    | string
    | (() => string | undefined | Promise<string | undefined>)
    | RefreshablePythiaKey;
}

/** Input to `client.read` — a generic dirty read. The caller supplies the Pact
 * `code`; the node evaluates it and Pythia returns the response verbatim. */
export interface ReadInput {
  /** Chainweb chain the read targets (0-9, default 0 at the service). */
  chainId?: number;
  /** The Pact expression to evaluate on the node. */
  code: string;
  /** Optional Pact `data` map made available to the read code. */
  data?: object;
  /** Optional sender account recorded in the command meta. */
  sender?: string;
}

/** Input to `client.send` — a keyless broadcast. `cmds` is the chainweb `/send`
 * array of caller-SIGNED commands, relayed to the node verbatim. */
export interface SendInput {
  /** Chainweb chain the txs target (0-9, default 0 at the service). */
  chainId?: number;
  /** The chainweb `/send` `cmds` array of caller-signed commands. */
  cmds: unknown[];
}

/** Input to `client.broadcast` — a keyless partitioned broadcast across every
 * currently-reachable fleet target (Upload Pool + Observation Pool), round-robin.
 * Unlike `send()`, this does NOT relay verbatim to a single node's `/send`. */
export interface BroadcastInput {
  /** Chainweb chain the txs target (0-9, default 0 at the service). */
  chainId?: number;
  /** The chainweb `/send` `cmds` array of caller-signed commands, partitioned
   * round-robin across reachable targets. */
  cmds: unknown[];
}

/** One target's placement outcome within a `broadcast()` call. */
export interface BroadcastPerSource {
  sourceId: string;
  url: string;
  pool: "upload" | "observation";
  /** How many commands this target's shard was assigned. */
  shardSize: number;
  /** How many of the shard's commands this target accepted. */
  accepted: number;
  /** Set when this target's shard failed (transport or rejection); absent on
   * full success. A failing target does not fail the overall `broadcast()`
   * call — see `perSource` for the mixed per-target outcome. */
  failure?: string;
}

/** The typed result returned by `POST /stoachain/broadcast`. */
export interface BroadcastResult {
  chainId: number;
  /** One entry per input command, in order; `null` where every reachable
   * target either rejected or gas-excluded that command. */
  requestKeys: (string | null)[];
  /** Indexes (into `cmds`/`requestKeys`) of commands excluded from every
   * target's shard because their declared `meta.gasLimit` exceeded every
   * target's configured limit — never counted as a target failure. */
  excludedByGas: number[];
  /** Per-target placement outcome. */
  perSource: BroadcastPerSource[];
}

/** Caller guidance (not an enforced server rule) for when a batch is large
 * enough that `broadcast()`'s partitioned delivery is recommended over a single
 * `send()` call. */
export const BROADCAST_RECOMMENDED_THRESHOLD = 50;

/** Input to `client.poll` — tx-status polling by request key. */
export interface PollInput {
  /** Chainweb chain the txs live on (0-9, default 0 at the service). */
  chainId?: number;
  /** The request keys to resolve. Must be non-empty. */
  requestKeys: string[];
}

/**
 * Per-request-key confirmation status. `blockHeight` is present once mined.
 *
 * `"expired"` (chainweb v3.3.0-stoa1 `TxExpired`) is a THIRD status, mirrored here
 * because it is what the gateway really emits. It means the tx's time-to-live
 * elapsed while it was in NO block, so it can never be mined: a consumer must STOP
 * WAITING on the key rather than re-poll it. Treating an unknown status as pending
 * — or narrowing this union back to two values — reinstates the endless re-poll
 * the status exists to end.
 */
export interface PollKeyResult {
  status: "pending" | "final" | "expired";
  depth: number;
  blockHeight?: number;
}

/** The typed result returned by `POST /stoachain/poll`. */
export interface PollResult {
  chainId: number;
  finalityDepth: number;
  results: Record<string, PollKeyResult>;
}
