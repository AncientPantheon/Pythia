import { useCallback, useEffect, useState, type ReactElement } from "react";
import {
  CronotonStatusBadge,
  ExternallyFireablePill,
  FireStatusBadge,
  ModeChip,
  RelativeTime,
  ServerResolverPill,
  type Access,
} from "@ancientpantheon/khronoton-core/ui";
import { summariseSchedule, type ScheduleConfig, type ScheduleMode } from "@ancientpantheon/khronoton-core";

/**
 * Pythia's own Khronoton Detail screen — replaces the package's `<Detail>`
 * (khronoton-core 0.6.0 parity) with everything that component already shows
 * for Pythia PLUS the Raw-JSON/Copy/Download panel, a paged fire-history
 * export, and a per-step/per-leg Run History view for chained cronotons (the
 * "which leg is stuck" diagnostic the pyth-flush incident needed and didn't
 * have — see docs/work/khronoton-ui-chained-migration/design.md).
 *
 * Deliberately adapter-free: every read/write below is a plain `fetch()`
 * against `/admin/khronoton/...` (the same base path + `credentials:
 * "same-origin"` convention `KhronotonApp.tsx`'s own `/api/me` fetch already
 * uses), not `createKhronotonAdapter()`/`useKhronoton()`. This mirrors the
 * shape of the Hub's own `app/admin/khronoton/KhronotonDetail.client.tsx`
 * (read as reference, not ported wholesale — its Hub-specific "solvency"
 * panel and pool-payout multi-tx breakdown have no Pythia equivalent).
 *
 * Mutations (pause/resume/execute-now/delete/execute-batch) need the SAME
 * `x-khronoton-confirmed: 1` header admin.ts's `ancientAuthSeam` reads — but
 * this component's props carry no `onNeedConfirm` (the package's own
 * `DetailProps` contract this replaces doesn't have one either, so the host
 * can't thread one through without widening that contract). A native
 * `window.confirm()` stands in for the app-level confirm modal
 * (`KhronotonApp.tsx`'s `useConfirmGate`) — see {@link confirmThen}.
 */

const BASE = "/admin/khronoton";
/** Mirrors admin.ts's own `CONFIRMED_HEADER` — the confirm signal every
 *  mutating route's `ancientAuthSeam.requireConfirm` reads. */
const CONFIRMED_HEADER = "x-khronoton-confirmed";
/** StoaChain's own explorer (not Kadena's chainweb.com) — same base already
 *  used elsewhere in this repo (e.g. `connectors.test.ts`), mirroring the
 *  package's own `DEFAULT_EXPLORER_BASE`. */
const CHAIN_EXPLORER_BASE = "https://explorer.stoachain.com/transactions";
const FIRE_PAGE_SIZE = 20;
const MIN_BATCH_COUNT = 2;
const MAX_BATCH_COUNT = 60;
const DEFAULT_BATCH_COUNT = 10;

export interface DetailProps {
  readonly id: string;
  readonly access: Access;
  readonly onBack: () => void;
  readonly onEdit: (id: string) => void;
  readonly onNavigateToList: () => void;
}

// ── Local wire types ─────────────────────────────────────────────────────────
// Deliberately NOT imported from `@ancientpantheon/khronoton-core/server` (the
// Node-only surface — see KhronotonApp.tsx's own `pact_code ?? ""` comment for
// why that subpath has no place in this browser island). Mirrors the Hub
// reference file's own locally-declared row types.

type CronotonStatus = "active" | "paused" | "completed" | "error";

interface CronotonRow {
  id: string;
  name: string;
  description: string | null;
  server_resolver?: string | null;
  external_fireable?: number;
  schedule_mode: ScheduleMode;
  schedule_config_json: string;
  status: CronotonStatus;
  next_fire_at: string | null;
  last_fire_at: string | null;
  created_at: string;
  created_by: string;
}

type FireStatus = "success" | "failure" | "running" | "nothing";
type FireMode = "test" | "live";

interface FireRow {
  id: string;
  firedAt: string;
  status: FireStatus;
  requestKey: string | null;
  chainId: string | null;
  errorMessage: string | null;
  chainResponse: unknown;
  definitionFingerprint: string | null;
  mode: FireMode;
}

/** One chained RUN-UP, from `GET /:id/runs` — field names/shape per
 *  plan.md's documented (approximate) contract; every read below is
 *  defensive rather than assuming more than that. */
interface RunRow {
  id: string;
  status: string;
  step_index: number;
  step_count: number;
  started_at: string;
  attempt: number;
  txCount?: number;
}

/** One leg (transaction) of a run, from `GET /:id/runs/:runId`. */
interface RunLegRow {
  step_index: number;
  leg_index: number;
  status: string;
  request_key: string | null;
  chain_id: string | null;
  error_message: string | null;
}

interface ManualBatchView {
  total: number;
  completed: number;
  remaining: number;
  status: "active" | "completed" | "cancelled";
  nextAt: string | null;
}

// ── Pure helpers ──────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFireStatus(value: string): value is FireStatus {
  return value === "success" || value === "failure" || value === "running" || value === "nothing";
}

/** Defensive per-item mapping for a `/fires` page — an endpoint whose shape
 *  is already stable (`CodexCronotonFireRow`), but field-by-field reads keep
 *  one malformed row from blanking the whole table. */
function toFireRow(raw: unknown): FireRow | null {
  if (!isRecord(raw)) return null;
  const { id, firedAt, status } = raw;
  if (typeof id !== "string" || typeof firedAt !== "string" || typeof status !== "string") return null;
  return {
    id,
    firedAt,
    status: isFireStatus(status) ? status : "nothing",
    requestKey: typeof raw.requestKey === "string" ? raw.requestKey : null,
    chainId: typeof raw.chainId === "string" ? raw.chainId : null,
    errorMessage: typeof raw.errorMessage === "string" ? raw.errorMessage : null,
    chainResponse: raw.chainResponse ?? null,
    definitionFingerprint: typeof raw.definitionFingerprint === "string" ? raw.definitionFingerprint : null,
    mode: raw.mode === "live" ? "live" : "test",
  };
}

/** Defensive mapping for one `/runs` row — see {@link RunRow}'s own doc: the
 *  exact field set is plan.md's documented-but-approximate shape, so a row
 *  missing an expected field is dropped rather than rendered half-blank. */
function toRunRow(raw: unknown): RunRow | null {
  if (!isRecord(raw)) return null;
  const { id, status } = raw;
  const stepIndex = raw.step_index;
  const stepCount = raw.step_count;
  const startedAt = raw.started_at;
  const attempt = raw.attempt;
  if (
    typeof id !== "string" ||
    typeof status !== "string" ||
    typeof stepIndex !== "number" ||
    typeof stepCount !== "number" ||
    typeof startedAt !== "string" ||
    typeof attempt !== "number"
  ) {
    return null;
  }
  return {
    id,
    status,
    step_index: stepIndex,
    step_count: stepCount,
    started_at: startedAt,
    attempt,
    txCount: typeof raw.txCount === "number" ? raw.txCount : undefined,
  };
}

function toRunLegRow(raw: unknown): RunLegRow | null {
  if (!isRecord(raw)) return null;
  const { status } = raw;
  const stepIndex = raw.step_index;
  const legIndex = raw.leg_index;
  if (typeof status !== "string" || typeof stepIndex !== "number" || typeof legIndex !== "number") return null;
  return {
    step_index: stepIndex,
    leg_index: legIndex,
    status,
    request_key: typeof raw.request_key === "string" ? raw.request_key : null,
    chain_id: typeof raw.chain_id === "string" ? raw.chain_id : null,
    error_message: typeof raw.error_message === "string" ? raw.error_message : null,
  };
}

/** Groups a run's legs by `step_index`, ascending — the core "which leg is
 *  stuck" view: a sub-heading per step, each leg (ordered) under it. */
function groupLegsByStep(legs: RunLegRow[]): Array<[number, RunLegRow[]]> {
  const byStep = new Map<number, RunLegRow[]>();
  for (const leg of legs) {
    const bucket = byStep.get(leg.step_index);
    if (bucket) bucket.push(leg);
    else byStep.set(leg.step_index, [leg]);
  }
  return Array.from(byStep.entries()).sort(([a], [b]) => a - b);
}

/** A human schedule summary, or "Evented" for an externally-fired (trigger-
 *  only) row — mirrors the package's own (unexported) `scheduleLine`. */
function scheduleLine(row: CronotonRow): string {
  if (row.external_fireable === 1) return "Evented";
  try {
    const config = JSON.parse(row.schedule_config_json) as ScheduleConfig;
    return summariseSchedule(row.schedule_mode, config);
  } catch {
    return row.schedule_mode;
  }
}

function safeFileBase(name: string | null | undefined): string {
  return (name ?? "cronoton").replace(/[^\w.-]+/g, "_").slice(0, 80) || "cronoton";
}

function downloadJson(text: string, filename: string): void {
  const blob = new Blob([text.endsWith("\n") ? text : `${text}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function prettyUnknown(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Stand-in for the app-level confirm gate (see module doc) — a plain native
 *  confirm, then the caller's own fetch sends the confirm header. */
function confirmThen(message: string, run: () => Promise<void>): void {
  if (!window.confirm(message)) return;
  void run();
}

function explorerLink(requestKey: string): ReactElement {
  return (
    <a
      href={`${CHAIN_EXPLORER_BASE}/${encodeURIComponent(requestKey)}`}
      target="_blank"
      rel="noopener noreferrer"
      style={{ color: "var(--khr-accent)", textDecoration: "none" }}
    >
      {requestKey.length > 20 ? `${requestKey.slice(0, 20)}…` : requestKey} ↗
    </a>
  );
}

const DIM_STYLE = { color: "var(--khr-text-dim)" };
const MONO_STYLE = { fontFamily: "var(--khr-mono-font)", color: "var(--khr-mono)" };
const EM_DASH = <span style={DIM_STYLE}>—</span>;

const LEG_BADGE_STYLE: Record<string, { color: string; background: string }> = {
  confirmed: { color: "var(--khr-success)", background: "var(--khr-success-bg)" },
  failed: { color: "var(--khr-error)", background: "var(--khr-error-bg)" },
  submitted: { color: "var(--khr-amber)", background: "var(--khr-amber-bg)" },
  pending: { color: "var(--khr-text-dim)", background: "color-mix(in srgb, var(--khr-text-dim) 16%, transparent)" },
};

function LegBadge({ status }: { status: string }): ReactElement {
  const style = LEG_BADGE_STYLE[status] ?? LEG_BADGE_STYLE.pending;
  return (
    <span
      style={{
        ...style,
        fontSize: "10px",
        fontWeight: 700,
        padding: "1px 7px",
        borderRadius: "4px",
        textTransform: "uppercase",
        letterSpacing: "0.03em",
      }}
    >
      {status}
    </span>
  );
}

function Instant({ iso }: { iso: string | null }): ReactElement {
  if (!iso) return EM_DASH;
  return (
    <span style={{ display: "inline-flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" }}>
      <span style={{ ...MONO_STYLE, fontSize: "12px" }}>{iso}</span>
      <RelativeTime iso={iso} />
    </span>
  );
}

function MetaCell({ label, children }: { label: string; children: ReactElement | string }): ReactElement {
  return (
    <div>
      <p
        style={{
          color: "var(--khr-accent)",
          fontSize: "11px",
          textTransform: "uppercase",
          letterSpacing: "0.07em",
          margin: "0 0 6px",
        }}
      >
        {label}
      </p>
      <div style={{ color: "var(--khr-text)", fontSize: "13px" }}>{children}</div>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export function Detail({ id, access, onBack, onEdit, onNavigateToList }: DetailProps): ReactElement {
  const canMutate = access.tier === "admin";

  // ── The cronoton row itself ─────────────────────────────────────────────
  const [row, setRow] = useState<CronotonRow | null>(null);
  const [rowLoading, setRowLoading] = useState(true);
  const [rowError, setRowError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const reloadRow = useCallback(async () => {
    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(id)}`, { credentials: "same-origin" });
      if (res.status === 404) {
        setRow(null);
        setRowError("This codex cronoton could not be found.");
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { ok: true; codexCronoton: CronotonRow };
      setRow(body.codexCronoton);
      setRowError(null);
    } catch (err) {
      setRowError(err instanceof Error ? err.message : String(err));
    } finally {
      setRowLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void reloadRow();
  }, [reloadRow]);

  // ── Fire history (flat, paged) ───────────────────────────────────────────
  const [firesPage, setFiresPage] = useState(0);
  const [fires, setFires] = useState<FireRow[]>([]);
  const [firesTotal, setFiresTotal] = useState(0);

  const loadFires = useCallback(async (page: number) => {
    try {
      const offset = page * FIRE_PAGE_SIZE;
      const res = await fetch(
        `${BASE}/${encodeURIComponent(id)}/fires?limit=${FIRE_PAGE_SIZE}&offset=${offset}`,
        { credentials: "same-origin" },
      );
      if (!res.ok) return;
      const body = (await res.json()) as { ok: true; fires: unknown[]; total: number };
      const mapped: FireRow[] = [];
      for (const raw of body.fires) {
        const mappedRow = toFireRow(raw);
        if (mappedRow) mapped.push(mappedRow);
      }
      setFires(mapped);
      setFiresTotal(body.total);
    } catch {
      /* transient network blip — the next page change / reload retries */
    }
  }, [id]);

  useEffect(() => {
    void loadFires(firesPage);
  }, [loadFires, firesPage]);

  const [exportingHistory, setExportingHistory] = useState(false);

  /** Pages every `/fires` page (100 at a time) and downloads the whole
   *  history as one JSON file — unlike the on-screen table, not limited to
   *  the current page. */
  const handleDownloadHistory = useCallback(async () => {
    setExportingHistory(true);
    try {
      const pageSize = 100;
      const all: unknown[] = [];
      for (let offset = 0; ; offset += pageSize) {
        const res = await fetch(
          `${BASE}/${encodeURIComponent(id)}/fires?limit=${pageSize}&offset=${offset}`,
          { credentials: "same-origin" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { ok: true; fires: unknown[]; total: number };
        all.push(...body.fires);
        if (all.length >= body.total || body.fires.length === 0) break;
      }
      downloadJson(
        JSON.stringify({ cronotonId: id, name: row?.name ?? null, total: all.length, fires: all }, null, 2),
        `${safeFileBase(row?.name)}-fire-history.json`,
      );
    } catch (err) {
      window.alert(`Couldn't export fire history: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExportingHistory(false);
    }
  }, [id, row]);

  // ── Raw JSON (the canonical chain-JSON projection) ──────────────────────
  // Fetched once on mount (not only on panel open) — the SAME response's
  // `isChained` flag gates the Run History section below, so it has to be
  // known whether or not the operator ever opens the Raw JSON panel.
  const [chainDoc, setChainDoc] = useState<Record<string, unknown> | null>(null);
  const [isChained, setIsChained] = useState<boolean | null>(null);
  const [chainJsonLoading, setChainJsonLoading] = useState(true);
  const [chainJsonError, setChainJsonError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [rawCopied, setRawCopied] = useState(false);

  const loadChainJson = useCallback(async () => {
    setChainJsonLoading(true);
    setChainJsonError(null);
    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(id)}/chain-json`, { credentials: "same-origin" });
      if (res.status === 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "not found");
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { ok: true; document: Record<string, unknown>; isChained: boolean };
      setChainDoc(body.document);
      setIsChained(body.isChained);
    } catch (err) {
      setChainJsonError(err instanceof Error ? err.message : String(err));
    } finally {
      setChainJsonLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadChainJson();
  }, [loadChainJson]);

  const handleCopyRaw = useCallback(async () => {
    if (!chainDoc) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(chainDoc, null, 2));
      setRawCopied(true);
      setTimeout(() => setRawCopied(false), 1500);
    } catch {
      /* clipboard unavailable (insecure context / denied) — no-op */
    }
  }, [chainDoc]);

  const handleDownloadRaw = useCallback(() => {
    if (!chainDoc) return;
    downloadJson(JSON.stringify(chainDoc, null, 2), `${safeFileBase(row?.name)}.json`);
  }, [chainDoc, row]);

  // ── Run History (chained cronotons only) ────────────────────────────────
  const [runs, setRuns] = useState<RunRow[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [runLegsByRun, setRunLegsByRun] = useState<Record<string, RunLegRow[]>>({});
  const [runLegsLoading, setRunLegsLoading] = useState<string | null>(null);

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(id)}/runs?limit=25`, { credentials: "same-origin" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { ok: true; runs: unknown[]; total: number };
      const mapped: RunRow[] = [];
      for (const raw of body.runs) {
        const mappedRow = toRunRow(raw);
        if (mappedRow) mapped.push(mappedRow);
      }
      setRuns(mapped);
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : String(err));
    }
  }, [id]);

  useEffect(() => {
    if (isChained) void loadRuns();
  }, [isChained, loadRuns]);

  const toggleRun = useCallback(
    (runId: string) => {
      if (expandedRun === runId) {
        setExpandedRun(null);
        return;
      }
      setExpandedRun(runId);
      if (runLegsByRun[runId]) return;
      setRunLegsLoading(runId);
      fetch(`${BASE}/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`, { credentials: "same-origin" })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json() as Promise<{ ok: true; legs: unknown[] }>;
        })
        .then((body) => {
          const mapped: RunLegRow[] = [];
          for (const raw of body.legs) {
            const mappedLeg = toRunLegRow(raw);
            if (mappedLeg) mapped.push(mappedLeg);
          }
          setRunLegsByRun((prev) => ({ ...prev, [runId]: mapped }));
        })
        .catch(() => {
          /* leave unloaded — a re-click retries */
        })
        .finally(() => {
          setRunLegsLoading((current) => (current === runId ? null : current));
        });
    },
    [expandedRun, runLegsByRun, id],
  );

  // ── Pause / Resume / Execute now / Delete ───────────────────────────────

  const handleTogglePause = useCallback(() => {
    if (!row) return;
    const verb = row.status === "paused" ? "resume" : "pause";
    confirmThen(`${verb === "pause" ? "Pause" : "Resume"} "${row.name}"?`, async () => {
      setWorking(true);
      try {
        const res = await fetch(`${BASE}/${encodeURIComponent(id)}/${verb}`, {
          method: "PATCH",
          credentials: "same-origin",
          headers: { [CONFIRMED_HEADER]: "1" },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await reloadRow();
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      } finally {
        setWorking(false);
      }
    });
  }, [row, id, reloadRow]);

  const handleExecuteNow = useCallback(() => {
    if (!row) return;
    confirmThen(`Fire "${row.name}" right now?`, async () => {
      setWorking(true);
      try {
        const res = await fetch(`${BASE}/${encodeURIComponent(id)}/execute`, {
          method: "POST",
          credentials: "same-origin",
          headers: { [CONFIRMED_HEADER]: "1" },
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (body.ok === false) window.alert(body.error ?? "Execute failed.");
        await Promise.all([reloadRow(), loadFires(firesPage)]);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      } finally {
        setWorking(false);
      }
    });
  }, [row, id, reloadRow, loadFires, firesPage]);

  const handleDelete = useCallback(() => {
    if (!row) return;
    const systemResolver = row.server_resolver;
    const message = systemResolver
      ? `"${row.name}" is a SYSTEM cronoton bound to server resolver "${systemResolver}". ` +
        "Deleting it stops that automation until recreated. Force-delete anyway?"
      : `Delete "${row.name}"? This cannot be undone.`;
    confirmThen(message, async () => {
      setWorking(true);
      try {
        const url = systemResolver
          ? `${BASE}/${encodeURIComponent(id)}?force=1`
          : `${BASE}/${encodeURIComponent(id)}`;
        const res = await fetch(url, {
          method: "DELETE",
          credentials: "same-origin",
          headers: { [CONFIRMED_HEADER]: "1" },
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `HTTP ${res.status}`);
        }
        onNavigateToList();
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      } finally {
        setWorking(false);
      }
    });
  }, [row, id, onNavigateToList]);

  // ── Execute multiple times (manual batch) ───────────────────────────────
  const [batch, setBatch] = useState<ManualBatchView | null>(null);
  const [batchCountText, setBatchCountText] = useState(String(DEFAULT_BATCH_COUNT));
  const [batchBusy, setBatchBusy] = useState(false);

  const loadBatch = useCallback(async () => {
    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(id)}/execute-batch`, { credentials: "same-origin" });
      if (!res.ok) return;
      const body = (await res.json()) as { ok: true; batch: ManualBatchView | null };
      setBatch(body.batch);
    } catch {
      /* transient — the next poll/reload retries */
    }
  }, [id]);

  useEffect(() => {
    void loadBatch();
  }, [loadBatch]);

  // Poll while a batch is running — mirrors the package's own ManualBatchCard
  // polling cadence; stops the moment `loadBatch` reports no active batch.
  useEffect(() => {
    if (!batch) return;
    const timer = setInterval(() => void loadBatch(), 4000);
    return () => clearInterval(timer);
  }, [batch, loadBatch]);

  const handleStartBatch = useCallback(() => {
    const count = Number.parseInt(batchCountText, 10);
    if (!Number.isInteger(count) || count < MIN_BATCH_COUNT || count > MAX_BATCH_COUNT) {
      window.alert(`Enter a whole number between ${MIN_BATCH_COUNT} and ${MAX_BATCH_COUNT}.`);
      return;
    }
    confirmThen(`Fire "${row?.name ?? id}" ${count} times, once per minute?`, async () => {
      setBatchBusy(true);
      try {
        const res = await fetch(`${BASE}/${encodeURIComponent(id)}/execute-batch`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", [CONFIRMED_HEADER]: "1" },
          body: JSON.stringify({ count }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `HTTP ${res.status}`);
        }
        await loadBatch();
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      } finally {
        setBatchBusy(false);
      }
    });
  }, [batchCountText, row, id, loadBatch]);

  const handleCancelBatch = useCallback(() => {
    confirmThen("Cancel the running batch?", async () => {
      setBatchBusy(true);
      try {
        const res = await fetch(`${BASE}/${encodeURIComponent(id)}/execute-batch`, {
          method: "DELETE",
          credentials: "same-origin",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await loadBatch();
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      } finally {
        setBatchBusy(false);
      }
    });
  }, [id, loadBatch]);

  // ── Render ───────────────────────────────────────────────────────────────

  const backLink = (
    <a
      onClick={onBack}
      style={{ color: "var(--khr-accent)", cursor: "pointer", fontSize: "12px", textDecoration: "none" }}
    >
      ← Codex Cronotons
    </a>
  );

  if (rowError) {
    return (
      <>
        {backLink}
        <div className="cxpg-card" style={{ marginTop: "18px", color: "var(--khr-error)" }}>
          {rowError}
        </div>
      </>
    );
  }

  if (!row) {
    return (
      <>
        {backLink}
        {rowLoading ? (
          <div className="cxpg-card" style={{ marginTop: "18px" }}>
            Loading…
          </div>
        ) : null}
      </>
    );
  }

  const terminal = row.status === "completed" || row.status === "error";
  const toggleLabel = row.status === "paused" ? "Resume" : "Pause";
  const pageCount = Math.max(1, Math.ceil(firesTotal / FIRE_PAGE_SIZE));

  return (
    <>
      {backLink}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "16px",
          flexWrap: "wrap",
          marginTop: "14px",
        }}
      >
        <div style={{ minWidth: 0 }}>
          <p
            style={{
              color: "var(--khr-accent)",
              fontSize: "11px",
              textTransform: "uppercase",
              letterSpacing: "0.09em",
              margin: "0 0 6px",
            }}
          >
            Codex cronoton detail
          </p>
          <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
            <h1 style={{ margin: 0, color: "var(--khr-text)", fontSize: "22px" }}>{row.name}</h1>
            {row.server_resolver ? <ServerResolverPill /> : null}
            {row.external_fireable ? <ExternallyFireablePill /> : null}
          </div>
          {row.description ? (
            <p style={{ ...DIM_STYLE, margin: "8px 0 0", maxWidth: "62ch", fontSize: "13px" }}>{row.description}</p>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          {canMutate ? (
            <>
              <button type="button" className="cxpg-btn" onClick={() => onEdit(row.id)}>
                Edit
              </button>
              <button type="button" className="cxpg-btn" disabled={working} onClick={handleTogglePause}>
                {toggleLabel}
              </button>
              <button type="button" className="cxpg-btn" disabled={working || terminal} onClick={handleExecuteNow}>
                Execute Now
              </button>
              <button type="button" className="cxpg-btn" disabled={working} onClick={handleDelete}>
                Delete
              </button>
            </>
          ) : (
            <span style={{ ...DIM_STYLE, fontSize: "11px" }}>view only</span>
          )}
        </div>
      </div>

      <div className="cxpg-card" style={{ marginTop: "18px" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "14px" }}>
          <MetaCell label="Schedule">{scheduleLine(row)}</MetaCell>
          <MetaCell label="Status">
            <CronotonStatusBadge status={row.status} />
          </MetaCell>
          <MetaCell label="Next fire">
            <Instant iso={row.next_fire_at} />
          </MetaCell>
          <MetaCell label="Last fire">
            <Instant iso={row.last_fire_at} />
          </MetaCell>
          <MetaCell label="Created by">
            <span style={MONO_STYLE}>{row.created_by}</span>
          </MetaCell>
          <MetaCell label="Created at">
            <span style={{ ...MONO_STYLE, fontSize: "12px" }}>{row.created_at}</span>
          </MetaCell>
        </div>
      </div>

      {canMutate && !terminal ? (
        <div className="cxpg-card" style={{ marginTop: "20px" }}>
          <p
            style={{
              color: "var(--khr-accent)",
              fontSize: "11px",
              textTransform: "uppercase",
              letterSpacing: "0.07em",
              margin: "0 0 10px",
            }}
          >
            Execute multiple times
          </p>
          {batch ? (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <span>
                Batch running: {batch.completed}/{batch.total} fired
              </span>
              {batch.remaining > 0 && batch.nextAt ? (
                <span style={DIM_STYLE}>
                  · next <RelativeTime iso={batch.nextAt} />
                </span>
              ) : null}
              <button type="button" className="cxpg-btn" disabled={batchBusy} onClick={handleCancelBatch}>
                Cancel batch
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <span>Fire</span>
              <input
                type="number"
                min={MIN_BATCH_COUNT}
                max={MAX_BATCH_COUNT}
                value={batchCountText}
                onChange={(e) => setBatchCountText(e.target.value)}
                aria-label="Number of fires"
                style={{
                  width: "72px",
                  background: "var(--khr-inset)",
                  border: "1px solid var(--khr-border)",
                  borderRadius: "6px",
                  color: "var(--khr-text)",
                  padding: "6px 8px",
                }}
              />
              <span>times, once per minute (2–60).</span>
              <button type="button" className="cxpg-btn" disabled={batchBusy} onClick={handleStartBatch}>
                Execute ×{batchCountText}
              </button>
            </div>
          )}
        </div>
      ) : null}

      <div className="cxpg-card" style={{ marginTop: "20px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            aria-expanded={showRaw}
            className="cxpg-btn"
            style={{ background: "transparent" }}
          >
            {showRaw ? "▾" : "▸"} Raw JSON
          </button>
          {showRaw ? (
            <div style={{ display: "flex", gap: "8px" }}>
              <button type="button" className="cxpg-btn" disabled={!chainDoc} onClick={handleCopyRaw}>
                {rawCopied ? "Copied" : "Copy"}
              </button>
              <button
                type="button"
                className="cxpg-btn cxpg-btn--primary"
                disabled={!chainDoc}
                onClick={handleDownloadRaw}
                title="Save this cronoton's canonical JSON to disk"
              >
                ↓ Download JSON
              </button>
            </div>
          ) : null}
        </div>
        {showRaw ? (
          <>
            <p className="cxpg-note">
              This cronoton as its canonical chain JSON — a single-transaction cronoton reads as a
              one-step <code>single</code> chain. Read-only — download it for safe keeping or to
              import elsewhere.
            </p>
            {chainJsonError ? (
              <p style={{ color: "var(--khr-error)", fontSize: "12px" }}>
                Couldn&rsquo;t load the JSON: {chainJsonError}
              </p>
            ) : chainJsonLoading || !chainDoc ? (
              <p style={DIM_STYLE}>Loading…</p>
            ) : (
              <pre
                style={{
                  fontSize: "11px",
                  fontFamily: "var(--khr-mono-font)",
                  color: "var(--khr-text)",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  background: "var(--khr-inset)",
                  border: "1px solid var(--khr-border)",
                  borderRadius: "8px",
                  padding: "12px",
                  maxHeight: "32rem",
                  overflow: "auto",
                  margin: 0,
                }}
              >
                {JSON.stringify(chainDoc, null, 2)}
              </pre>
            )}
          </>
        ) : null}
      </div>

      {isChained && runs && runs.length > 0 ? (
        <section style={{ marginTop: "24px" }}>
          <h2 style={{ fontSize: "13px", textTransform: "uppercase", letterSpacing: "0.07em", color: "var(--khr-text-dim)" }}>
            Run history ({runs.length})
          </h2>
          <p className="cxpg-note">
            A chained firing is one run-up that fans out into many transactions (legs) — it never
            shows in Fire History below. Click a run to load its legs, grouped by step.
          </p>
          <div className="cxpg-card" style={{ overflow: "hidden", padding: 0 }}>
            <table style={{ width: "100%", fontSize: "12px", borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ textAlign: "left", color: "var(--khr-text-dim)", fontSize: "10px", textTransform: "uppercase" }}>
                  <th style={{ padding: "8px 10px" }}>Started</th>
                  <th style={{ padding: "8px 10px" }}>Status</th>
                  <th style={{ padding: "8px 10px" }}>Steps</th>
                  <th style={{ padding: "8px 10px" }}>Transactions</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const expanded = expandedRun === run.id;
                  const legs = runLegsByRun[run.id];
                  return (
                    <RunRowFragment
                      key={run.id}
                      run={run}
                      expanded={expanded}
                      legs={legs}
                      loading={runLegsLoading === run.id}
                      onToggle={() => toggleRun(run.id)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : isChained && runsError ? (
        <p style={{ color: "var(--khr-error)", fontSize: "12px", marginTop: "24px" }}>
          Couldn&rsquo;t load run history: {runsError}
        </p>
      ) : null}

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          marginTop: "24px",
          marginBottom: "8px",
        }}
      >
        <h2 style={{ fontSize: "13px", textTransform: "uppercase", letterSpacing: "0.07em", color: "var(--khr-text-dim)" }}>
          Fire history ({firesTotal})
        </h2>
        {firesTotal > 0 ? (
          <button
            type="button"
            className="cxpg-btn cxpg-btn--primary"
            disabled={exportingHistory}
            onClick={handleDownloadHistory}
            title="Download the complete fire history as JSON"
          >
            ↓ Download history (JSON)
          </button>
        ) : null}
      </div>

      {fires.length === 0 ? (
        <div className="cxpg-card" style={{ fontSize: "12px", color: "var(--khr-text-dim)" }}>
          No fires yet.
        </div>
      ) : (
        <div className="cxpg-card" style={{ overflow: "hidden", padding: 0 }}>
          <table style={{ width: "100%", fontSize: "12px", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ textAlign: "left", color: "var(--khr-text-dim)", fontSize: "10px", textTransform: "uppercase" }}>
                <th style={{ padding: "8px 10px" }}>Fired at</th>
                <th style={{ padding: "8px 10px" }}>Mode</th>
                <th style={{ padding: "8px 10px" }}>Status</th>
                <th style={{ padding: "8px 10px" }}>Request key / error</th>
                <th style={{ padding: "8px 10px" }}>Result</th>
                <th style={{ padding: "8px 10px" }}>Chain</th>
                <th style={{ padding: "8px 10px" }}>Definition</th>
                <th style={{ padding: "8px 10px" }}>Explorer</th>
              </tr>
            </thead>
            <tbody>
              {fires.map((fire) => (
                <FireRowCols key={fire.id} fire={fire} />
              ))}
            </tbody>
          </table>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "10px",
              padding: "10px 12px",
              borderTop: "1px solid var(--khr-border)",
              fontSize: "11px",
            }}
          >
            <span style={DIM_STYLE}>
              Page {firesPage + 1} of {pageCount} · {FIRE_PAGE_SIZE} per page
            </span>
            <span style={{ display: "inline-flex", gap: "6px" }}>
              <button
                type="button"
                className="cxpg-btn"
                disabled={firesPage === 0}
                onClick={() => setFiresPage((p) => Math.max(0, p - 1))}
              >
                ‹ Prev
              </button>
              <button
                type="button"
                className="cxpg-btn"
                disabled={firesPage >= pageCount - 1}
                onClick={() => setFiresPage((p) => Math.min(pageCount - 1, p + 1))}
              >
                Next ›
              </button>
            </span>
          </div>
        </div>
      )}
    </>
  );
}

// ── Row-level subcomponents (kept out of the main function for readability) ─

function FireRowCols({ fire }: { fire: FireRow }): ReactElement {
  const pretty = prettyUnknown(fire.chainResponse);
  return (
    <tr style={{ borderTop: "1px solid var(--khr-border)" }}>
      <td style={{ padding: "8px 10px" }}>
        <RelativeTime iso={fire.firedAt} />
      </td>
      <td style={{ padding: "8px 10px" }}>
        <ModeChip mode={fire.mode} />
      </td>
      <td style={{ padding: "8px 10px" }}>
        <FireStatusBadge status={fire.status} />
      </td>
      <td style={{ padding: "8px 10px" }}>
        {fire.errorMessage ? (
          <span style={{ color: "var(--khr-error)" }}>{fire.errorMessage}</span>
        ) : fire.requestKey ? (
          <span style={{ ...MONO_STYLE, fontSize: "11px" }}>{fire.requestKey}</span>
        ) : (
          EM_DASH
        )}
      </td>
      <td style={{ padding: "8px 10px" }}>
        {pretty ? (
          <span
            title={pretty}
            style={{ color: "var(--khr-accent)", borderBottom: "1px dotted var(--khr-accent)", cursor: "help" }}
          >
            result
          </span>
        ) : (
          EM_DASH
        )}
      </td>
      <td style={{ padding: "8px 10px", ...MONO_STYLE }}>{fire.chainId ?? "—"}</td>
      <td style={{ padding: "8px 10px" }}>
        {fire.definitionFingerprint ? (
          <span title={fire.definitionFingerprint} style={{ ...MONO_STYLE, fontSize: "11px" }}>
            {fire.definitionFingerprint.slice(0, 8)}
          </span>
        ) : (
          EM_DASH
        )}
      </td>
      <td style={{ padding: "8px 10px" }}>
        {fire.status === "success" && fire.requestKey ? explorerLink(fire.requestKey) : EM_DASH}
      </td>
    </tr>
  );
}

function RunRowFragment({
  run,
  expanded,
  legs,
  loading,
  onToggle,
}: {
  run: RunRow;
  expanded: boolean;
  legs: RunLegRow[] | undefined;
  loading: boolean;
  onToggle: () => void;
}): ReactElement {
  return (
    <>
      <tr
        onClick={onToggle}
        style={{ borderTop: "1px solid var(--khr-border)", cursor: "pointer" }}
      >
        <td style={{ padding: "8px 10px", ...MONO_STYLE }}>
          <span aria-hidden style={DIM_STYLE}>
            {expanded ? "▾" : "▸"}
          </span>{" "}
          {run.started_at}
        </td>
        <td style={{ padding: "8px 10px" }}>{run.status}</td>
        <td style={{ padding: "8px 10px", ...MONO_STYLE }}>
          {Math.min(run.step_index + 1, run.step_count)}/{run.step_count}
        </td>
        <td style={{ padding: "8px 10px", color: "var(--khr-accent)" }}>
          {run.txCount !== undefined ? `${run.txCount} txs` : "—"}
        </td>
      </tr>
      {expanded ? (
        <tr style={{ background: "var(--khr-inset)" }}>
          <td colSpan={4} style={{ padding: "10px 12px" }}>
            {loading || !legs ? (
              <span style={{ ...DIM_STYLE, fontSize: "11px" }}>Loading legs…</span>
            ) : legs.length === 0 ? (
              <span style={{ ...DIM_STYLE, fontSize: "11px" }}>No legs.</span>
            ) : (
              groupLegsByStep(legs).map(([stepIndex, stepLegs]) => (
                <div key={stepIndex} style={{ marginBottom: "10px" }}>
                  <p
                    style={{
                      margin: "0 0 6px",
                      fontSize: "10px",
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "var(--khr-text-dim)",
                    }}
                  >
                    Step {stepIndex}
                  </p>
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    {stepLegs.map((leg) => (
                      <div
                        key={`${leg.step_index}-${leg.leg_index}`}
                        style={{ display: "flex", alignItems: "baseline", gap: "8px", fontSize: "11px" }}
                      >
                        <span style={{ ...MONO_STYLE, ...DIM_STYLE }}>leg {leg.leg_index}</span>
                        <LegBadge status={leg.status} />
                        {leg.request_key ? explorerLink(leg.request_key) : null}
                        {leg.error_message ? (
                          <span style={{ color: "var(--khr-error)" }}>{leg.error_message}</span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )}
          </td>
        </tr>
      ) : null}
    </>
  );
}

export default Detail;
