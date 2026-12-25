import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { OidcConfig } from "./oidcConfig.js";
import { getDiscovery } from "./discovery.js";
import { createLoginChallenge } from "./pkce.js";
import { verifyIdToken, hasAncientRole } from "./idToken.js";
import {
  LOGIN_COOKIE,
  SESSION_COOKIE,
  signLoginState,
  readLoginState,
  signSession,
  readSession,
  type SessionState,
} from "./session.js";
import type { ConnectorStore } from "../connectors/store.js";
import type { TxSenderStore } from "../txsenders/store.js";
import type { VerifierStore } from "../verifiers/store.js";
import type { SecurityStatus } from "./settingsStore.js";
import type { EnrichedNode } from "../hub/hubNodes.js";
import type { MempoolSnapshot } from "../broadcast/mempoolObserver.js";

// The verified admin session is exposed to gated handlers via the Hono context.
declare module "hono" {
  interface ContextVariableMap {
    adminSession: SessionState;
  }
}

// First-party cookies: HTTPS-only, HttpOnly, SameSite=Lax — Lax so the top-level
// navigation BACK from the hub carries the login-state cookie (and gives CSRF
// protection: cross-site POSTs don't send the session).
const SECURE_COOKIE = { httpOnly: true, secure: true, sameSite: "Lax" } as const;
// Login-state is only needed under /admin (set at /admin/login, read at callback).
// `maxAge` so the cookie self-expires with its token (no lingering stale cookie).
const LOGIN_COOKIE_OPTS = { ...SECURE_COOKIE, path: "/admin", maxAge: 10 * 60 } as const;
// The session is read SITE-WIDE (header + gated APIs), so it lives at the root.
const SESSION_COOKIE_OPTS = { ...SECURE_COOKIE, path: "/", maxAge: 8 * 60 * 60 } as const;
// A legacy build set the session cookie at path=/admin; it now collides with the
// path-/ session on /admin/* requests. Clear it on every login/logout.
const LEGACY_SESSION_PATH = "/admin";

/**
 * POST a form, manually following same-origin redirects so the method, body, and
 * Authorization header SURVIVE. The hub runs Next.js with `trailingSlash: true`,
 * so `POST /api/oidc/token` gets a 308 to `/api/oidc/token/` — and Node's
 * auto-follow drops the body + auth across a 307/308, which the IdP then rejects.
 * Re-issuing the POST to the redirect target ourselves keeps them intact.
 */
export async function postForm(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<Response> {
  let target = url;
  let res!: Response;
  for (let hop = 0; hop < 3; hop++) {
    res = await fetch(target, { method: "POST", headers, body, redirect: "manual" });
    const location =
      res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) break;
    target = new URL(location, target).toString();
  }
  return res;
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(
    title,
  )}</title><style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1.5rem;color:#e8e6f0;background:#12101c}code{color:#7fe7d9}a{color:#f5c542}</style></head><body>${body}</body></html>`;
}

/**
 * Read the admin session tolerant of DUPLICATE cookies of the same name.
 *
 * A legacy build set `pythia_admin_session` at `path=/admin`. A browser that
 * still holds it sends BOTH that stale cookie AND the current `path=/` session
 * on every `/admin/*` request — and per RFC 6265 the longer-path (stale) cookie
 * comes FIRST. Hono's `getCookie` returns only that first value, so the gate
 * 401s ("present but invalid") even though a valid session cookie sits right
 * behind it (which is why `/api/me`, at a path the stale cookie doesn't match,
 * still sees the user logged in). We instead scan EVERY `pythia_admin_session`
 * value in the raw Cookie header and admit if ANY verifies. Each candidate must
 * still pass `jwtVerify` (signature + exp + purpose), so trying several is safe
 * — a forged or stale cookie can never be admitted, it's just skipped over.
 */
export async function readSessionTolerant(
  c: Context,
  secret: string,
): Promise<{ session: SessionState | null; sawCookie: boolean }> {
  const header = c.req.header("cookie");
  if (!header) return { session: null, sawCookie: false };
  let sawCookie = false;
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    if (pair.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    sawCookie = true;
    const raw = pair.slice(eq + 1).trim();
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      /* not percent-encoded — use as-is */
    }
    const session = await readSession(value, secret);
    if (session) return { session, sawCookie: true };
  }
  return { session: null, sawCookie };
}

/**
 * A reusable JSON gate that admits ONLY an authenticated `ancient` admin — used
 * on the connector-management API. `401` when unauthenticated, `403` when
 * authenticated but not `ancient`. The verified session is stashed on the context
 * as `adminSession` for downstream handlers.
 *
 * Every response it governs — admitted or refused — is marked `no-store` and
 * `Vary: Cookie`, here rather than per route so a newly gated handler cannot
 * ship without it. These bodies are private BY DEFINITION (`/admin/mempool`
 * alone returns the full fleet topology plus every tracked request key), they
 * are served from the same URLs anonymous visitors also request — the public
 * mempool view deliberately probes `/admin/mempool` and renders the extra layer
 * only on a 200 — and the only thing distinguishing the two answers is a cookie.
 * Without `Vary: Cookie` an intermediary may key the gated body on the URL
 * alone; without `no-store` the admin's own browser keeps it past logout.
 */
export function createAdminGate(cfg: OidcConfig): MiddlewareHandler {
  return async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Vary", "Cookie");
    const { session, sawCookie } = await readSessionTolerant(c, cfg.sessionSecret);
    if (!session) {
      console.error(
        `pythia admin: gate 401 ${c.req.method} ${c.req.path} — session cookie ${sawCookie ? "present but invalid/expired" : "absent"}`,
      );
      return c.json({ error: "authentication required" }, 401);
    }
    if (!hasAncientRole(session.roles)) {
      console.error(
        `pythia admin: gate 403 ${c.req.path} — roles=[${session.roles.join(",")}]`,
      );
      return c.json({ error: "the ancient role is required" }, 403);
    }
    c.set("adminSession", session);
    return next();
  };
}

/**
 * Register the human admin surface + its OIDC login flow against the hub IdP.
 * Routes (all under `/admin`, registered before the static catch-all):
 *
 * - `GET /admin/login`    — mint PKCE/state/nonce, stash a signed login-state
 *   cookie, redirect to the hub `authorization_endpoint`.
 * - `GET /admin/callback` — verify `state`, exchange the `code` server-side,
 *   verify the `id_token` (all contract pins), set a SITE-WIDE session, home.
 * - `GET /admin/logout`   — clear the session, home.
 * - `GET /api/me`         — current session (public; drives the header).
 * - `GET/POST /admin/connectors[...]` — the `ancient`-gated connector manager.
 *
 * Login is open to ANY hub user; the `ancient` gate applies only to the
 * connector-mutation routes. Only wired when {@link OidcConfig} is present, so
 * the public gateway boots unchanged with no SSO configured.
 */
/** Status of the AncientHub read-node feed, surfaced to the admin UI. Never
 * carries the HMAC secret — only whether one is set. */
export interface HubAdminStatus {
  hubBaseUrl: string;
  secretSet: boolean;
  fromSettings: boolean;
  slots: number;
  /** A short masked hint of the set secret (e.g. `…a1b2`) for confirmation. Empty
   * when no secret is set. Never the full value. */
  secretMask: string;
  /** Feed liveness for the green/red bullet: did the last poll succeed? */
  feedOk: boolean;
  /** Last feed error (null when ok / unconfigured) — shown on the red bullet. */
  feedError: string | null;
  /** Pythia's public egress IP (to allowlist on the hub), or null until detected. */
  egressIp: string | null;
}

/** The runtime controls the `ancient`-gated "Hub feed" admin panel drives. */
export interface HubAdminControls {
  status(): HubAdminStatus;
  setConfig(
    hubBaseUrl: string | undefined,
    hmacSecret: string | undefined,
  ): Promise<HubAdminStatus>;
  refresh(): Promise<HubAdminStatus>;
  /** The full secret, for the ancient admin's explicit copy action, or null. */
  revealSecret(): string | null;
}

/** The runtime controls the `ancient`-gated "StoaChain Earnings" panel drives:
 * the Pyth ledger totals + reset, and the hub-report on/off toggle. */
export interface PythAdminControls {
  total(): Record<string, number>;
  nuke(): void;
  reportEnabled(): boolean;
  setReportEnabled(on: boolean): void;
  /** Distinct flushable day-buckets awaiting an on-chain A_Flush (for the >2 warning). */
  unflushedDays(): number;
  /** The ledger epoch (day-1 anchor) status — value, source (chain/cached/default), readAt. */
  epoch(): { epochMs: number; iso: string; source: string; readAt: string | null };
  /** The per-day entries a flush would send right now — the admin's live flush monitor. */
  flushEntries(): Array<Record<string, number | boolean>>;
}

/** The runtime controls the `ancient`-gated "Security" panel drives: read the
 * sealed-vault status, and clear (decommission) the hub HMAC secret specifically —
 * `status()` reports the WHOLE shared vault (it may hold other subsystems' entries,
 * e.g. the Codex organ's signing custody), but `clear()` MUST stay scoped to the hub
 * secret alone; a raw whole-vault clear would also destroy that unrelated custody.
 * Secret VALUES are set/rotated in the Hub-feed panel (which writes through the
 * vault); master-key handling is an ops action, never a browser field. */
export interface SecurityAdminControls {
  status(): SecurityStatus;
  clear(): void;
}

/** The runtime control the `ancient`-gated Observation Pool node table drives: the
 * full advertised hub fleet, each probed for reachability from Pythia's vantage. */
export interface HubNodesControls {
  list(): Promise<EnrichedNode[]>;
}

/** Ancient-gated full per-node mempool breakdown (`GET /admin/mempool`) — see
 * `MempoolObserver` (`apps/pythia/src/broadcast/mempoolObserver.ts`). */
export interface MempoolAdminControls {
  list(): Promise<MempoolSnapshot>;
}

/** The installed-vs-available version readout the Update & Deploy panel shows:
 * what's running vs what a deploy would build (the repo's `main`). */
export interface VersionInfoControls {
  get(): Promise<{ installed: string; available: string | null; updateAvailable: boolean }>;
}

/** One half (standard or smart) of Pythia's own self-connector, as the admin
 * panel renders it. There is no local generation step anymore (`docs/work/
 * self-connector-codex-signing/design.md`) — generation and on-chain
 * activation happen exclusively via Codex's own admin tab — so there's
 * nothing to distinguish "not generated" from "not linked" here: `"not-linked"`
 * covers both "no dual-link-key has been pasted yet" and "pasted, but
 * `tick()` hasn't run yet for this half" (its internal `DualLinkConnector`
 * hasn't been built); `"pending"` once ticked but the pair isn't yet active
 * on-chain; `"active"` once the hub has proven and activated it.
 *
 * No secret data here anymore (`docs/work/self-connector-panel-redesign/
 * design.md`): only one secret is ever actually used for `x-pythia-key`
 * gating regardless of which half issued it (`DualLinkConnector.status()`'s
 * own standard-preferred, smart-fallback dedup), so a per-half masked-secret
 * display implied two independent credentials existed when only one ever
 * did — misleading. The single consolidated secret now lives at the
 * top level, on {@link SelfConnectorStatus.maskedSecret}. */
export interface SelfConnectorHalfView {
  state: "not-linked" | "pending" | "active";
}

/** Pythia's own dual-Apollo self-connector identity, as the admin panel shows
 * it: the two account strings derived from the currently-set dual-link-key
 * (both `null` until one is pasted), the dual-link-key itself (echoed back —
 * not sensitive, just the public composite account string), each half's
 * connector-activation view, and the ONE consolidated ephemeral-key value
 * that actually gates `x-pythia-key` requests.
 *
 * `maskedSecret`/`expiresAt` are a straight pass-through of `SelfConnectorLoop
 * .status()`'s own top-level `secret`/`expiresAt` (itself a pass-through of
 * `DualLinkConnector.status()`'s standard-preferred, smart-fallback dedup —
 * see `docs/work/self-connector-panel-redesign/design.md`), masked server-
 * side via `maskSecret()` before it ever reaches the browser. `null` when
 * neither half is active. This replaced showing a masked secret PER HALF
 * (`SelfConnectorHalfView` above), which implied two independent credentials
 * existed when only one is ever actually used. */
export interface SelfConnectorStatus {
  standardAccount: string | null;
  smartAccount: string | null;
  dualLinkKey: string | null;
  standard: SelfConnectorHalfView;
  smart: SelfConnectorHalfView;
  maskedSecret: string | null;
  expiresAt: number | null;
}

/** The runtime controls the `ancient`-gated "Self Connector" panel drives:
 * read Pythia's own standard/smart self-connector status, and link a pasted
 * dual-link-key to the vault (throws on a malformed key, or one whose halves
 * aren't both held by Pythia's own Codex — see `SelfApolloVault.
 * setDualLinkKey`). No generation control here: generation happens
 * exclusively via Codex's own admin tab. */
export interface SelfConnectorAdminControls {
  status(): Promise<SelfConnectorStatus>;
  link(dualLinkKey: string): Promise<SelfConnectorStatus>;
}

/** Optional admin subsystems wired when present. */
export interface AdminExtras {
  hubAdmin?: HubAdminControls;
  txSenders?: TxSenderStore;
  verifiers?: VerifierStore;
  pyth?: PythAdminControls;
  security?: SecurityAdminControls;
  hubNodes?: HubNodesControls;
  versionInfo?: VersionInfoControls;
  selfConnector?: SelfConnectorAdminControls;
  mempool?: MempoolAdminControls;
}

export function registerAdmin(
  app: Hono,
  cfg: OidcConfig,
  store: ConnectorStore,
  extras: AdminExtras = {},
): void {
  const gate = createAdminGate(cfg);
  const {
    hubAdmin,
    txSenders,
    verifiers,
    pyth,
    security,
    hubNodes,
    versionInfo,
    selfConnector,
    mempool,
  } = extras;

  app.get("/admin/login", async (c) => {
    const { discovery } = await getDiscovery(cfg.issuer);
    const challenge = createLoginChallenge();

    setCookie(
      c,
      LOGIN_COOKIE,
      await signLoginState(
        {
          state: challenge.state,
          nonce: challenge.nonce,
          codeVerifier: challenge.codeVerifier,
        },
        cfg.sessionSecret,
      ),
      LOGIN_COOKIE_OPTS,
    );

    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: cfg.redirectUri,
      response_type: "code",
      scope: "openid profile email roles",
      state: challenge.state,
      nonce: challenge.nonce,
      code_challenge: challenge.codeChallenge,
      code_challenge_method: "S256",
    });
    return c.redirect(`${discovery.authorization_endpoint}?${params}`, 302);
  });

  app.get("/admin/callback", async (c) => {
    const code = c.req.query("code");
    const returnedState = c.req.query("state");
    const login = await readLoginState(getCookie(c, LOGIN_COOKIE), cfg.sessionSecret);
    deleteCookie(c, LOGIN_COOKIE, LOGIN_COOKIE_OPTS);

    if (!code || !returnedState || !login) {
      console.error(
        `pythia admin: callback missing ${!code ? "code " : ""}${!returnedState ? "state " : ""}${!login ? "login-cookie" : ""}`.trim(),
      );
      return c.html(page("Pythia Admin — login failed", "<h1>Login failed</h1><p>Missing or expired login request. <a href=\"/admin/login\">Try again</a>.</p>"), 400);
    }
    if (returnedState !== login.state) {
      console.error("pythia admin: callback state mismatch");
      return c.html(page("Pythia Admin — login failed", "<h1>Login failed</h1><p>State mismatch. <a href=\"/admin/login\">Try again</a>.</p>"), 400);
    }

    const { discovery, jwks } = await getDiscovery(cfg.issuer);

    // Confidential token exchange, server-to-server. client_secret_basic auth;
    // the PKCE code_verifier proves this is the same agent that began the login.
    const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64");
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: cfg.redirectUri,
      code_verifier: login.codeVerifier,
    }).toString();
    const tokenRes = await postForm(
      discovery.token_endpoint,
      {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${basic}`,
        accept: "application/json",
      },
      tokenBody,
    );
    if (!tokenRes.ok) {
      const detail = await tokenRes.text().catch(() => "");
      console.error(
        `pythia admin: token exchange failed (${tokenRes.status}) ${detail.slice(0, 200)}`,
      );
      // A 5xx means the hub's own token endpoint errored while issuing the token;
      // Pythia's request was well-formed. Name it so the failure is actionable.
      const msg =
        tokenRes.status >= 500
          ? `The AncientHoldings hub's token endpoint returned HTTP ${tokenRes.status} while issuing the token. This is a hub-side error, not Pythia — the hub logs for /api/oidc/token hold the cause.`
          : `Token exchange rejected (HTTP ${tokenRes.status}).`;
      return c.html(
        page(
          "Pythia Admin — login failed",
          `<h1>Login failed</h1><p>${esc(msg)}</p><p><a href="/admin/login">Try again</a></p>`,
        ),
        502,
      );
    }
    const tokens = (await tokenRes.json()) as { id_token?: string };
    if (!tokens.id_token) {
      console.error("pythia admin: token response carried no id_token");
      return c.html(page("Pythia Admin — login failed", "<h1>Login failed</h1><p>No id_token returned. <a href=\"/admin/login\">Try again</a>.</p>"), 502);
    }

    let identity;
    try {
      identity = await verifyIdToken(tokens.id_token, {
        jwks,
        issuer: cfg.issuer,
        clientId: cfg.clientId,
        expectedNonce: login.nonce,
      });
    } catch (err) {
      console.error(
        `pythia admin: id_token verification failed — ${err instanceof Error ? err.message : String(err)}`,
      );
      return c.html(page("Pythia Admin — login failed", "<h1>Login failed</h1><p>Token verification failed. <a href=\"/admin/login\">Try again</a>.</p>"), 401);
    }

    setCookie(
      c,
      SESSION_COOKIE,
      await signSession(
        { sub: identity.sub, roles: identity.roles, name: identity.displayName },
        cfg.sessionSecret,
      ),
      SESSION_COOKIE_OPTS,
    );
    // Clear the legacy path-/admin session cookie so it can't shadow this one.
    deleteCookie(c, SESSION_COOKIE, { path: LEGACY_SESSION_PATH });
    // Back to the site — the header now reflects the logged-in identity.
    return c.redirect("/", 302);
  });

  app.get("/admin/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, SESSION_COOKIE_OPTS);
    deleteCookie(c, SESSION_COOKIE, { path: LEGACY_SESSION_PATH });
    return c.redirect("/", 302);
  });

  // Public: who (if anyone) is logged in — drives the site header + the enabled
  // state of the "Add a new Connector" control. No secrets, just identity+roles.
  app.get("/api/me", async (c) => {
    const { session } = await readSessionTolerant(c, cfg.sessionSecret);
    // Never cache the auth state — a stale cached "authenticated" would show the
    // UI as logged-in while the live session is already gone (phantom login).
    c.header("Cache-Control", "no-store");
    if (!session) return c.json({ authenticated: false });
    return c.json({
      authenticated: true,
      sub: session.sub,
      name: session.name,
      roles: session.roles,
    });
  });

  // ── ancient-gated connector manager ──────────────────────────────────────
  app.get("/admin/connectors", gate, (c) => c.json({ connectors: store.list() }));

  app.post("/admin/connectors", gate, async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { name?: unknown; url?: unknown; logo?: unknown; isPublic?: unknown }
      | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const url = typeof body?.url === "string" ? body.url.trim() : "";
    const logoRaw = typeof body?.logo === "string" ? body.logo.trim() : "";
    if (!name || !url) {
      return c.json({ error: "name and url are required" }, 400);
    }
    const created = store.add({
      name,
      url,
      isPublic: body?.isPublic === true,
      ...(logoRaw ? { logo: logoRaw } : {}),
    });
    // The apiKey is returned ONCE here and never retrievable again.
    return c.json({ connector: created.view, apiKey: created.apiKey }, 201);
  });

  app.post("/admin/connectors/:id/revoke", gate, (c) => {
    const ok = store.revoke(c.req.param("id"));
    return c.json({ ok }, ok ? 200 : 404);
  });

  // ── ancient-gated hub-feed config (activate the node-pool feed from the UI) ──
  if (hubAdmin) {
    app.get("/admin/hub-config", gate, (c) => c.json(hubAdmin.status()));

    app.post("/admin/hub-config", gate, async (c) => {
      const body = (await c.req.json().catch(() => null)) as
        | { hubBaseUrl?: unknown; hmacSecret?: unknown }
        | null;
      const hubBaseUrl =
        typeof body?.hubBaseUrl === "string" ? body.hubBaseUrl : undefined;
      // The secret is write-only: accepted here, never returned by the GET.
      const hmacSecret =
        typeof body?.hmacSecret === "string" ? body.hmacSecret : undefined;
      return c.json(await hubAdmin.setConfig(hubBaseUrl, hmacSecret));
    });

    app.post("/admin/hub-config/refresh", gate, async (c) =>
      c.json(await hubAdmin.refresh()),
    );

    // Explicit reveal for the admin's copy button — the FULL secret, only on an
    // ancient-gated request (never returned by the default status GET).
    app.get("/admin/hub-config/secret", gate, (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ secret: hubAdmin.revealSecret() });
    });
  }

  // ── ancient-gated Upload Pool (dedicated signed-tx sender nodes) ─────────────
  if (txSenders) {
    app.get("/admin/tx-senders", gate, (c) =>
      c.json({ senders: txSenders.list() }),
    );

    app.post("/admin/tx-senders", gate, async (c) => {
      const body = (await c.req.json().catch(() => null)) as
        | { url?: unknown; label?: unknown }
        | null;
      const url = typeof body?.url === "string" ? body.url.trim() : "";
      const label = typeof body?.label === "string" ? body.label.trim() : "";
      if (!url) return c.json({ error: "url is required" }, 400);
      return c.json({ sender: txSenders.add({ url, label }) }, 201);
    });

    app.post("/admin/tx-senders/:id/enabled", gate, async (c) => {
      const body = (await c.req.json().catch(() => null)) as
        | { enabled?: unknown }
        | null;
      const result = txSenders.setEnabled(c.req.param("id"), body?.enabled === true);
      if (result === "updated") return c.json({ ok: true });
      if (result === "protected") {
        return c.json({ ok: false, error: "seed nodes are always enabled" }, 403);
      }
      return c.json({ ok: false }, 404);
    });

    app.delete("/admin/tx-senders/:id", gate, (c) => {
      const result = txSenders.remove(c.req.param("id"));
      if (result === "removed") return c.json({ ok: true });
      if (result === "protected") {
        return c.json({ ok: false, error: "seed nodes cannot be removed" }, 403);
      }
      return c.json({ ok: false }, 404);
    });
  }

  // ── ancient-gated verifier registry (the Apollo-ownership verify locations) ──
  if (verifiers) {
    app.get("/admin/verifiers", gate, (c) =>
      c.json({ verifiers: verifiers.list() }),
    );

    app.post("/admin/verifiers", gate, async (c) => {
      const body = (await c.req.json().catch(() => null)) as
        | { label?: unknown; baseUrl?: unknown }
        | null;
      const label = typeof body?.label === "string" ? body.label : "";
      const baseUrl = typeof body?.baseUrl === "string" ? body.baseUrl : "";
      const result = verifiers.add({ label, baseUrl });
      if (!result.ok) return c.json({ error: result.error }, 400);
      return c.json({ verifier: result.verifier }, 201);
    });

    app.post("/admin/verifiers/:id/enabled", gate, async (c) => {
      const body = (await c.req.json().catch(() => null)) as
        | { enabled?: unknown }
        | null;
      const ok = verifiers.setEnabled(c.req.param("id"), body?.enabled === true);
      return c.json({ ok }, ok ? 200 : 404);
    });

    app.delete("/admin/verifiers/:id", gate, (c) => {
      const ok = verifiers.remove(c.req.param("id"));
      return c.json({ ok }, ok ? 200 : 404);
    });
  }

  // ── ancient-gated "StoaChain Earnings" — Pyth ledger + hub-report toggle ─────
  if (pyth) {
    // The current fleet-wide totals + whether Pythia reports usage to the hub.
    app.get("/admin/pyth", gate, (c) =>
      c.json({
        total: pyth.total(),
        reportToHub: pyth.reportEnabled(),
        unflushedDays: pyth.unflushedDays(),
        epoch: pyth.epoch(),
        flushEntries: pyth.flushEntries(),
      }),
    );

    // Nuke the ledger — reset every counter to zero. Destructive; ancient-gated.
    app.post("/admin/pyth/nuke", gate, (c) => {
      pyth.nuke();
      return c.json({ ok: true, total: pyth.total() });
    });

    // Turn hub usage reporting on/off (Pythia keeps counting locally either way).
    app.post("/admin/pyth/report", gate, async (c) => {
      const body = (await c.req.json().catch(() => null)) as
        | { enabled?: unknown }
        | null;
      if (typeof body?.enabled !== "boolean") {
        return c.json({ error: "enabled must be a boolean" }, 400);
      }
      pyth.setReportEnabled(body.enabled);
      return c.json({ ok: true, reportToHub: pyth.reportEnabled() });
    });
  }

  // ── ancient-gated "Security" — sealed-vault status + decommission ───────────
  if (security) {
    // The sealed-vault status: mode (sealed / plaintext-fallback / locked), the
    // master-key fingerprint, and the sealed creds by name (never the values).
    app.get("/admin/security", gate, (c) => c.json(security.status()));

    // Clear (decommission) the hub HMAC secret ONLY — never the whole vault (see
    // SecurityAdminControls above). Destructive; ancient-gated. Returns the fresh
    // status so the UI re-renders.
    app.post("/admin/security/clear", gate, (c) => {
      security.clear();
      return c.json(security.status());
    });
  }

  // ── ancient-gated Observation Pool node table — the advertised hub fleet ─────
  if (hubNodes) {
    // Every advertised hub node, probed for reachability from Pythia's vantage
    // (id · url · operator · at-tip · reachable + reason · earnings when present).
    app.get("/admin/hub-nodes", gate, async (c) => c.json(await hubNodes.list()));
  }

  // ── ancient-gated mempool viewer — full per-node request-key breakdown ──────
  if (mempool) {
    app.get("/admin/mempool", gate, async (c) => c.json(await mempool.list()));
  }

  // ── ancient-gated version readout — installed vs available (repo main) ───────
  if (versionInfo) {
    app.get("/admin/version-info", gate, async (c) => c.json(await versionInfo.get()));
  }

  // ── ancient-gated Self Connector — Pythia's own dual-Apollo identity ────────
  if (selfConnector) {
    app.get("/admin/self-connector", gate, async (c) => c.json(await selfConnector.status()));

    // Distinct from every other route in this file that can fail validation
    // (e.g. `/admin/connectors`, which checks and returns 400 directly): this
    // one specifically wraps `selfConnector.link()` in try/catch because its
    // real implementation calls `vault.setDualLinkKey()`, which THROWS on a
    // bad key rather than returning a result type.
    app.post("/admin/self-connector/link", gate, async (c) => {
      const body = (await c.req.json().catch(() => null)) as
        | { dualLinkKey?: unknown }
        | null;
      const dualLinkKey = typeof body?.dualLinkKey === "string" ? body.dualLinkKey : "";
      try {
        return c.json(await selfConnector.link(dualLinkKey));
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "invalid dual-link-key" }, 400);
      }
    });
  }
}
