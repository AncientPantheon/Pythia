import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { KhronotonProvider } from "@ancientpantheon/khronoton-core/provider";
import type { ServerResolverOption } from "@ancientpantheon/khronoton-core/provider";
import { ChainedBuilder, CronotonList, KhronotonUiRoot } from "@ancientpantheon/khronoton-core/ui";
import type { Access } from "@ancientpantheon/khronoton-core/ui";
import type { ChainCommitBody } from "@ancientpantheon/khronoton-core/handlers";
import "@ancientpantheon/khronoton-core/ui.css";
import "./khronoton-island.css";
import { createKhronotonAdapter } from "./adapter.js";
import { Detail } from "./KhronotonDetail.js";
import { ImportRawCronoton } from "./ImportRawCronoton.js";

/**
 * The Builder's "Server Resolver" dropdown is populated from THIS list — not
 * auto-discovered from the server-side `registerServerResolver()` registry
 * (`apps/pythia/src/automaton/khronoton/register.ts`). Without an entry here, a
 * resolver that's registered and working server-side is simply un-selectable in the
 * admin UI (confirmed live, 2026-08-02 — the dropdown showed only "None (ordinary
 * cronoton)" even though both resolvers below were already registered and firing).
 * The literal `value` strings are hardcoded (not imported) rather than importing
 * `DUAL_LINK_ACTIVATE_RESOLVER`/`PYTH_FLUSH_RESOLVER` from their server-side resolver
 * modules — those modules pull in `@ancientpantheon/khronoton-core/server`'s Node-only
 * surface, which has no place in this browser-bundled island. Keep these two strings in
 * lockstep with `dualLinkActivateResolver.ts`'s `DUAL_LINK_ACTIVATE_RESOLVER` and
 * `pythFlushResolver.ts`'s `PYTH_FLUSH_RESOLVER` by hand if either ever changes.
 */
const SERVER_RESOLVER_OPTIONS: ServerResolverOption[] = [
  {
    value: "pyth-flush",
    label: "Pyth Flush (A_Flush)",
    note: "Fills entries[] from the local Pyth ledger's day-buckets at fire time.",
  },
  {
    value: "dual-link-activate",
    label: "Dual-Link Activate (A_LinkDualApiKey)",
    note:
      "Fills standardApollo/smartApollo from the oldest verified-but-not-yet-active " +
      "pair — a no-op fire when none are ready.",
  },
  {
    value: "dual-link-break",
    label: "Dual-Link Break (A_RevokeLink)",
    note:
      "Fills dualAPI from the oldest ancient-admin-queued revoke — a no-op fire when " +
      "none are queued. Pact: (ouronet-ns.TS01-C4.PYTHIA|A_RevokeLink (read-msg \"dualAPI\")).",
  },
];

/**
 * Pythia's live Khronoton console — the package's real screens (CronotonList ⇄
 * Detail ⇄ ChainedBuilder) over the ancient-gated `/admin/khronoton` catch-all
 * (same engine context as the tick loop). The vanilla equivalent of Mnemosyne's
 * KhronotonApp: a plain client mount instead of next/dynamic.
 *
 * - Adapter: `createKhronotonAdapter()` (./adapter.ts) — the package's reference
 *   fetch adapter plus the chained methods (`commitChain`/`updateChain`/
 *   `simulateChain`/`simulateChainStream`/`listRuns`/`listRunLegs`) and the
 *   `pact_code ?? ""` list-row workaround, all living in that module now.
 *   Mutations carry the `x-khronoton-confirmed` header once {@link onNeedConfirm}
 *   resolves; a 401 `admin_confirm_required` re-prompts exactly once (the
 *   package's runGated).
 * - Identity: display-only from Pythia's `/api/me` (the server stamps createdBy).
 * - Theming: `--khr-*` overridden to Pythia's night/gold palette in the island CSS.
 */

type Screen =
  | { view: "list" }
  | { view: "detail"; id: string }
  | { view: "builder"; editId?: string };

function useConfirmGate(): { gate: ReactElement | null; onNeedConfirm: () => Promise<boolean> } {
  const [pending, setPending] = useState<{ resolve: (ok: boolean) => void } | null>(null);

  const onNeedConfirm = useCallback(
    () => new Promise<boolean>((resolve) => setPending({ resolve })),
    [],
  );
  const settle = useCallback(
    (ok: boolean) => {
      pending?.resolve(ok);
      setPending(null);
    },
    [pending],
  );

  const gate = pending ? (
    <div className="pyth-modal-backdrop">
      <div className="pyth-modal cxpg-card" role="alertdialog" aria-modal="true">
        <p className="cxpg-note">
          Confirm this Khronoton action? It changes what the automaton will sign and
          execute on-chain.
        </p>
        <div className="cxpg-codexbar-actions">
          <button type="button" className="cxpg-btn cxpg-btn--primary" onClick={() => settle(true)}>
            Yes, proceed
          </button>
          <button type="button" className="cxpg-btn" onClick={() => settle(false)}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  ) : null;

  return { gate, onNeedConfirm };
}

export function KhronotonApp(): ReactElement {
  const [screen, setScreen] = useState<Screen>({ view: "list" });
  const [email, setEmail] = useState<string | undefined>(undefined);
  const [initialDocument, setInitialDocument] = useState<ChainCommitBody | undefined>(undefined);
  const [showImport, setShowImport] = useState(false);
  const { gate, onNeedConfirm } = useConfirmGate();

  useEffect(() => {
    let active = true;
    fetch("/api/me", { cache: "no-store" })
      .then((res) => res.json())
      .then((me: { name?: string }) => {
        if (active) setEmail(me?.name);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // EDIT mode seed: the builder screen's `editId` (undefined in New mode, in
  // which case ChainedBuilder mounts with no `initialDocument`). Loaded via
  // the chain-json projection (T1/T3) rather than the classic `adapter.get`,
  // matching the Hub's KhronotonEditLoader fetch-then-route pattern — the
  // canonical chain-JSON is the SAME shape ChainedBuilder's own Raw-JSON
  // import expects, so it seeds the builder's state directly.
  const editId = screen.view === "builder" ? screen.editId : undefined;
  useEffect(() => {
    if (!editId) {
      setInitialDocument(undefined);
      return;
    }
    let active = true;
    setInitialDocument(undefined);
    fetch(`/admin/khronoton/${encodeURIComponent(editId)}/chain-json`, { credentials: "same-origin" })
      .then((res) => res.json())
      .then((body: { ok: true; document: ChainCommitBody; isChained: boolean }) => {
        if (active) setInitialDocument(body.document);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [editId]);

  const adapter = useMemo(() => createKhronotonAdapter(), []);
  const access: Access = useMemo(() => ({ tier: "admin", email }), [email]);

  // "⬇ Download all" (list screen chrome) — GET /admin/khronoton/export-all
  // (a ZIP of every cronoton's chain-JSON, mounted by a parallel task) → blob
  // → a synthetic, revoked-after-click <a download>. Reads the real filename
  // off Content-Disposition when the server sets one, falling back to a fixed
  // name otherwise (e.g. if the route 404s before that task lands).
  const downloadAll = useCallback(() => {
    fetch("/admin/khronoton/export-all", { credentials: "same-origin" })
      .then(async (res) => {
        const blob = await res.blob();
        const disposition = res.headers.get("content-disposition") ?? "";
        const match = /filename="?([^";]+)"?/i.exec(disposition);
        const filename = match?.[1] ?? "khronoton-export.zip";
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      })
      .catch(() => {});
  }, []);

  return (
    <KhronotonUiRoot className="pyth-khronoton">
      <KhronotonProvider
        adapter={adapter}
        onNeedConfirm={onNeedConfirm}
        serverResolverOptions={SERVER_RESOLVER_OPTIONS}
      >
        {gate}
        {screen.view === "list" ? (
          <>
            <div
              className="pyth-khr-backbar"
              style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}
            >
              <button type="button" className="cxpg-btn" onClick={() => setShowImport(true)}>
                ⬆ Import Raw Cronoton
              </button>
              <button type="button" className="cxpg-btn" onClick={downloadAll}>
                ⬇ Download all
              </button>
            </div>
            {showImport ? (
              <ImportRawCronoton
                onClose={() => setShowImport(false)}
                onImported={(id) => {
                  setShowImport(false);
                  setScreen({ view: "detail", id });
                }}
                access={access}
                onNeedConfirm={onNeedConfirm}
              />
            ) : null}
            <CronotonList
              access={access}
              onOpen={(id) => setScreen({ view: "detail", id })}
              onEdit={(id) => setScreen({ view: "builder", editId: id })}
              onNew={() => setScreen({ view: "builder" })}
            />
          </>
        ) : screen.view === "detail" ? (
          <Detail
            id={screen.id}
            access={access}
            onBack={() => setScreen({ view: "list" })}
            onEdit={(id) => setScreen({ view: "builder", editId: id })}
            onNavigateToList={() => setScreen({ view: "list" })}
          />
        ) : (
          // The package's <ChainedBuilder> only ever LEAVES the screen via a
          // successful Commit (its onDone fires with the new/edited id) — it
          // ships no cancel/back affordance of its own, so opening it
          // (especially to EDIT an existing cronoton) otherwise strands you
          // with no way out but to save. Pythia adds its own Back control in
          // the surrounding chrome: it navigates back to the edited cronoton's
          // detail (or the list, for a brand-new one), discarding any unsaved
          // edits. NB "Save" is the package's own Commit button.
          //
          // Bounded-height mount (the package's documented #1 ChainedBuilder
          // gotcha — it renders `height: 100%` and flex-fills whatever height
          // it's given, so a `height: auto` ancestor collapses it blank): the
          // outer div below is a flex column with an explicit, definite
          // height (`calc(100vh - 200px)`, viewport-relative so it resolves
          // regardless of the admin shell's own `height: auto` ancestors —
          // Pythia's admin page is a normal scrolling document, not a fixed
          // full-page shell, so the simpler calc() bound suffices here rather
          // than the Hub's `position: fixed; inset: 0` full-page overlay,
          // which this layout doesn't need), the backbar is a fixed-size flex
          // item, and the builder's own wrapper is `flex: 1; minHeight: 0` —
          // the real bound ChainedBuilder needs, no magic pixel height on the
          // builder itself. 200px is a reasonable estimate for the sticky
          // header + subhead + backbar chrome above it; the exact figure is
          // refined by the behavioral DOM check in T7, not required here.
          <div style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 200px)" }}>
            <div className="pyth-khr-backbar">
              <button
                type="button"
                className="cxpg-btn"
                onClick={() =>
                  setScreen(screen.editId ? { view: "detail", id: screen.editId } : { view: "list" })
                }
              >
                ← Back{screen.editId ? " (discard unsaved edits)" : ""}
              </button>
            </div>
            <div style={{ flex: 1, minHeight: 0 }}>
              <ChainedBuilder
                key={screen.editId ?? "new"}
                access={access}
                onDone={(id) => setScreen(id ? { view: "detail", id } : { view: "list" })}
                editId={screen.editId}
                initialDocument={initialDocument}
              />
            </div>
          </div>
        )}
      </KhronotonProvider>
    </KhronotonUiRoot>
  );
}

export default KhronotonApp;
