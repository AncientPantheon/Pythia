import { useState, type ReactElement, type ReactNode } from "react";
import {
  CodexUiRoot,
  CodexTabs,
  ChainwebPanel,
  CodexSettingsSection,
  CodexDebouncerPanel,
  ObservationalCodexIdDisplay,
  CodexPasswordPrompt,
} from "@ancientpantheon/codex/ui";

/**
 * The codex dashboard layout (ported from Mnemosyne's CodexShell). Must render INSIDE a
 * <CodexProvider>. Pythia passes `network={undefined}` to CodexSettingsSection — the codex's
 * chain connection is Pythia herself (the keyless gateway); the operator-URL machinery
 * Mnemosyne uses to point at an EXTERNAL Pythia is not needed here.
 */

// ── Class 2 (Blockchain Accounts) wiring ────────────────────────────────────
// The codex 1.x "Class-IA" restructure moved Seed Words / Pure Key Pairs / Stoa
// Accounts OUT of the top-level tabs and re-parented them under `ChainwebPanel`,
// which the CONSUMER must inject into Class 2 via `foreignChains` +
// `foreignChainPanels`. `@ancientpantheon/codex` registers NO chain by default,
// so a bare `<CodexTabs/>` renders ForeignChainsTab's "No foreign chains." empty
// state and exposes NO seed/key management surface — exactly why Pythia's
// "Blockchain Accounts" showed nothing. Mirrors the Hub's CodexDropIn: wire ONLY
// the Stoa-Chainweb panel (the codex's own signing keys — seeds, pure keypairs,
// Stoa accounts). We deliberately do NOT use `CodexTabsWired` (which also mounts
// `ArweavePanel`, needing its own provider + gateway/keygen seams Pythia doesn't
// wire). `ChainwebPanel` is self-contained: it reads the codex store directly
// through the surrounding `CodexProvider`/`CodexUiRoot`. Stable module-level refs.
const CHAINWEB_RAIL_ID = "chainweb";
const WIRED_CHAINS: string[] = [CHAINWEB_RAIL_ID];
const WIRED_CHAIN_PANELS = { [CHAINWEB_RAIL_ID]: ChainwebPanel };
const CHAIN_LABELS: Record<string, string> = { [CHAINWEB_RAIL_ID]: "Stoa-Chainweb" };
export interface CodexShellProps {
  brand: string;
  badge: string;
  tagline: string;
  consumerName: string;
  topbarActions: ReactNode;
}

export function CodexShell({
  brand,
  badge,
  tagline,
  consumerName,
  topbarActions,
}: CodexShellProps): ReactElement {
  const [activeView, setActiveView] = useState<"ui" | "settings">("ui");

  return (
    <div className="cxpg-container">
      <CodexUiRoot>
        <CodexPasswordPrompt />
      </CodexUiRoot>

      <div className="cxpg-topbar">
        <div className="cxpg-topbar-left">
          <div className="cxpg-titlerow">
            <h1 className="cxpg-brand">
              <span className="cxpg-brand-mark" aria-hidden="true">◈</span>
              {brand}
            </h1>
            <span className="cxpg-badge">{badge}</span>
            <p className="cxpg-tagline">{tagline}</p>
          </div>
          <div className="cxpg-viewtabs" role="tablist" aria-label="Codex view">
            <button type="button" role="tab" aria-selected={activeView === "ui"}
              className={`cxpg-viewtab${activeView === "ui" ? " cxpg-viewtab--active" : ""}`}
              onClick={() => setActiveView("ui")}>
              Codex UI
            </button>
            <button type="button" role="tab" aria-selected={activeView === "settings"}
              className={`cxpg-viewtab${activeView === "settings" ? " cxpg-viewtab--active" : ""}`}
              onClick={() => setActiveView("settings")}>
              Codex UI Settings
            </button>
          </div>
        </div>
        <div className="cxpg-topbar-right">
          <div className="cxpg-codexbar-actions">{topbarActions}</div>
          <CodexUiRoot>
            <CodexDebouncerPanel />
          </CodexUiRoot>
        </div>
      </div>

      <div className="cxpg-bodycard">
        <CodexUiRoot>
          <ObservationalCodexIdDisplay />
        </CodexUiRoot>
        <div className="cxpg-separator" aria-hidden="true" />
        <CodexUiRoot>
          {activeView === "ui" ? (
            <CodexTabs
              foreignChains={WIRED_CHAINS}
              foreignChainPanels={WIRED_CHAIN_PANELS}
              chainLabels={CHAIN_LABELS}
            />
          ) : (
            <CodexSettingsSection consumerName={consumerName} network={undefined} />
          )}
        </CodexUiRoot>
      </div>
    </div>
  );
}

export default CodexShell;
