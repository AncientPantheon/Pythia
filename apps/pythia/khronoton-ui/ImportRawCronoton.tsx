/**
 * ImportRawCronoton — a modal to create a (chained) cronoton from a pre-made
 * RAW cronoton JSON, pasted or uploaded as a `.json` file.
 *
 * Adapted (not ported) from the Hub's own `ImportRawCronoton.client.tsx`: paste
 * or upload → parse → shape-check → every referenced signer public key resolved
 * against Pythia's own codex (`GET /admin/khronoton/signers`) → Create (fresh-
 * confirm gated via `commitChain`). Reuses the `pyth-modal-backdrop`/`pyth-modal`/
 * `cxpg-*` classes `KhronotonApp.tsx`'s own confirm dialog already defines in
 * `khronoton-island.css`, so this modal matches the rest of the island without a
 * new stylesheet.
 *
 * The canonical shape is read from the installed package's own
 * `schema/raw-cronoton.md` (generated from its exported types/`BUILTIN_DESCRIPTORS`,
 * never hand-maintained) — `name`/`steps`/`singleTxFirst`/`schedule`/
 * `externalFireable` at the top level, `publicKey` (not `pubKey`) on every
 * `CodexSigner`.
 */
import { useCallback, useMemo, useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { runGated, NeedsConfirmError } from "@ancientpantheon/khronoton-core/provider";
import type { KhronotonAdapter } from "@ancientpantheon/khronoton-core/provider";
import type {
  ChainCommitBody,
  ChainSchedule,
  ChainSingleTxFirst,
  ChainStepInput,
} from "@ancientpantheon/khronoton-core/handlers";
import type { Access } from "@ancientpantheon/khronoton-core/ui";
import { createKhronotonAdapter } from "./adapter.js";

export interface ImportRawCronotonProps {
  onClose: () => void;
  onImported: (id: string) => void;
  access: Access;
  /** Same confirm-gate function `KhronotonApp.tsx` already threads to `KhronotonProvider` — `commitChain` is confirm-gated too. */
  onNeedConfirm: () => Promise<boolean>;
}

/** One signer public key referenced somewhere in the parsed body, plus every location it's referenced from. */
interface SignerReference {
  publicKey: string;
  locations: string[];
}

const ADMIN_ONLY_TITLE = "Ancient admins only";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Walk `steps[].signers[]` + `singleTxFirst.signers[]`, collecting every `publicKey` with its location. */
function collectSignerReferences(body: Record<string, unknown>): SignerReference[] {
  const byKey = new Map<string, string[]>();
  const addFrom = (signers: unknown, location: string): void => {
    if (!Array.isArray(signers)) return;
    signers.forEach((signer, index) => {
      if (!isPlainObject(signer)) return;
      const publicKey = signer.publicKey;
      if (typeof publicKey !== "string" || publicKey === "") return;
      const locations = byKey.get(publicKey) ?? [];
      locations.push(`${location}[${index}]`);
      byKey.set(publicKey, locations);
    });
  };

  const steps = Array.isArray(body.steps) ? body.steps : [];
  steps.forEach((step, index) => {
    if (isPlainObject(step)) addFrom(step.signers, `steps[${index}].signers`);
  });
  if (isPlainObject(body.singleTxFirst)) {
    addFrom(body.singleTxFirst.signers, "singleTxFirst.signers");
  }

  return [...byKey.entries()].map(([publicKey, locations]) => ({ publicKey, locations }));
}

/** `GET /admin/khronoton/signers` → the set of public keys Pythia's own codex can sign for. */
async function fetchCodexSignerKeys(): Promise<Set<string>> {
  const res = await fetch("/admin/khronoton/signers", { credentials: "same-origin" });
  if (!res.ok) {
    throw new Error(`could not load the codex signer list (HTTP ${res.status})`);
  }
  const body = (await res.json()) as { signers?: Array<{ publicKey?: unknown }> };
  const keys = new Set<string>();
  for (const signer of body.signers ?? []) {
    if (typeof signer.publicKey === "string") keys.add(signer.publicKey);
  }
  return keys;
}

/** Project a shape-checked raw object onto the `commitChain` wire body. */
function toChainCommitBody(o: Record<string, unknown>): ChainCommitBody {
  const body: ChainCommitBody = {
    name: o.name as string,
    steps: Array.isArray(o.steps) ? (o.steps as ChainStepInput[]) : [],
  };
  if (typeof o.description === "string") body.description = o.description;
  if (isPlainObject(o.schedule)) body.schedule = o.schedule as unknown as ChainSchedule;
  if (o.externalFireable === true) body.externalFireable = true;
  if (isPlainObject(o.singleTxFirst)) {
    body.singleTxFirst = o.singleTxFirst as unknown as ChainSingleTxFirst;
  }
  if (typeof o.serverResolver === "string") body.serverResolver = o.serverResolver;
  return body;
}

export function ImportRawCronoton({
  onClose,
  onImported,
  access,
  onNeedConfirm,
}: ImportRawCronotonProps): ReactElement {
  const adapter: KhronotonAdapter = useMemo(() => createKhronotonAdapter(), []);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [text, setText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);

  const [parseError, setParseError] = useState<string | null>(null);
  const [shapeError, setShapeError] = useState<string | null>(null);
  const [parsed, setParsed] = useState<Record<string, unknown> | null>(null);

  const [signerRefs, setSignerRefs] = useState<SignerReference[]>([]);
  const [codexKeys, setCodexKeys] = useState<Set<string> | null>(null);
  const [signersLoading, setSignersLoading] = useState(false);
  const [signersError, setSignersError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const resetParseState = useCallback(() => {
    setParseError(null);
    setShapeError(null);
    setParsed(null);
    setSignerRefs([]);
    setCodexKeys(null);
    setSignersError(null);
    setCreateError(null);
  }, []);

  const onTextChange = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>) => {
      setText(e.target.value);
      resetParseState();
    },
    [resetParseState],
  );

  const onFileChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      setFileName(file.name);
      file
        .text()
        .then((contents) => {
          setText(contents);
          resetParseState();
        })
        .catch((err: unknown) => {
          setParseError(`Could not read the uploaded file: ${err instanceof Error ? err.message : String(err)}`);
        });
    },
    [resetParseState],
  );

  const handleParse = useCallback(async () => {
    setParseError(null);
    setShapeError(null);
    setCreateError(null);
    setParsed(null);
    setSignerRefs([]);
    setCodexKeys(null);
    setSignersError(null);

    let candidate: unknown;
    try {
      candidate = JSON.parse(text);
    } catch (e) {
      setParseError(`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!isPlainObject(candidate)) {
      setParseError("The cronoton JSON must be a single JSON object.");
      return;
    }

    if (typeof candidate.name !== "string" || candidate.name.trim() === "") {
      setShapeError("`name` is required and must be a non-empty string.");
      return;
    }

    const hasSteps = Array.isArray(candidate.steps) && candidate.steps.length > 0;
    const hasSingleTxFirst = isPlainObject(candidate.singleTxFirst);
    if (!hasSteps && !hasSingleTxFirst) {
      setShapeError("`steps` must be a non-empty array, or provide `singleTxFirst`.");
      return;
    }

    const hasSchedule = isPlainObject(candidate.schedule);
    const hasExternalFireable = candidate.externalFireable === true;
    if (hasSchedule === hasExternalFireable) {
      setShapeError(
        hasSchedule
          ? "`schedule` and `externalFireable` are mutually exclusive — remove one."
          : "Provide exactly one of `schedule` or `externalFireable: true`.",
      );
      return;
    }

    setParsed(candidate);
    const refs = collectSignerReferences(candidate);
    setSignerRefs(refs);

    setSignersLoading(true);
    try {
      const keys = await fetchCodexSignerKeys();
      setCodexKeys(keys);
    } catch (e) {
      setSignersError(e instanceof Error ? e.message : String(e));
    } finally {
      setSignersLoading(false);
    }
  }, [text]);

  const unresolvedRefs = useMemo(
    () => (codexKeys ? signerRefs.filter((ref) => !codexKeys.has(ref.publicKey)) : []),
    [signerRefs, codexKeys],
  );

  const isAdmin = access.tier === "admin";
  const canCreate =
    parsed !== null &&
    codexKeys !== null &&
    !signersLoading &&
    !signersError &&
    unresolvedRefs.length === 0 &&
    !creating &&
    isAdmin;

  const createTitle = !parsed
    ? "Parse the JSON first"
    : signersLoading
      ? "Checking signer keys…"
      : signersError
        ? `Could not check signer keys: ${signersError}`
        : unresolvedRefs.length > 0
          ? "Resolve the unresolved signer key(s) first"
          : !isAdmin
            ? ADMIN_ONLY_TITLE
            : undefined;

  const handleCreate = useCallback(async () => {
    if (!parsed) return;
    const commitChain = adapter.commitChain;
    if (!commitChain) {
      setCreateError("This adapter does not support commitChain.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const body = toChainCommitBody(parsed);
      const view = await runGated((opts) => commitChain(body, opts), { onNeedConfirm });
      onImported(view.codexCronotonId);
    } catch (e) {
      if (e instanceof NeedsConfirmError) {
        setCreateError("Your confirmation expired and the retry still needed confirmation. Try again.");
      } else {
        setCreateError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setCreating(false);
    }
  }, [parsed, adapter, onNeedConfirm, onImported]);

  return (
    <div className="pyth-modal-backdrop">
      <div
        className="pyth-modal cxpg-card"
        role="dialog"
        aria-modal="true"
        aria-label="Import Raw Cronoton"
        style={{ width: "min(720px, 95vw)", maxHeight: "90vh", overflow: "auto" }}
      >
        <p className="cxpg-note">
          Paste a raw cronoton JSON, or upload a <code>.json</code> file, then <strong>Parse &amp;
          check signers</strong>. Every signer key the body references must already be in Pythia&apos;s
          codex before Create is enabled.
        </p>

        <div className="cxpg-codexbar-actions" style={{ marginBottom: 10 }}>
          <button type="button" className="cxpg-btn" onClick={() => fileInputRef.current?.click()}>
            Upload .json
          </button>
          {fileName && (
            <span style={{ fontSize: 12, color: "var(--khr-text-dim, #8a93ad)", alignSelf: "center" }}>
              {fileName}
            </span>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept=".json"
            onChange={onFileChange}
            style={{ display: "none" }}
          />
        </div>

        <textarea
          value={text}
          onChange={onTextChange}
          spellCheck={false}
          placeholder='Paste the raw cronoton JSON here — { "name": …, "schedule": …, "steps": [ … ] }'
          style={{
            width: "100%",
            height: 180,
            resize: "vertical",
            fontFamily: "monospace",
            fontSize: 12,
            background: "var(--khr-bg, #080b16)",
            color: "var(--khr-text, #e8ecf6)",
            border: "1px solid var(--khr-border, #24304f)",
            borderRadius: 8,
            padding: 10,
          }}
        />

        <div className="cxpg-codexbar-actions" style={{ margin: "10px 0" }}>
          <button
            type="button"
            className="cxpg-btn cxpg-btn--primary"
            onClick={handleParse}
            disabled={!text.trim() || signersLoading}
          >
            {signersLoading ? "Checking…" : "Parse & check signers"}
          </button>
        </div>

        {parseError && (
          <p role="alert" style={{ color: "#e07a7a", fontSize: 12 }}>
            {parseError}
          </p>
        )}
        {shapeError && (
          <p role="alert" style={{ color: "#e07a7a", fontSize: 12 }}>
            {shapeError}
          </p>
        )}

        {parsed && (
          <div style={{ marginBottom: 10 }}>
            <p style={{ fontSize: 11, textTransform: "uppercase", color: "var(--khr-text-dim, #8a93ad)" }}>
              Signer keys referenced ({signerRefs.length})
            </p>
            {signerRefs.length === 0 ? (
              <p style={{ fontSize: 12, color: "var(--khr-text-dim, #8a93ad)" }}>
                No signers are referenced anywhere in this body.
              </p>
            ) : signersLoading ? (
              <p style={{ fontSize: 12, color: "var(--khr-text-dim, #8a93ad)" }}>
                Checking against the codex…
              </p>
            ) : signersError ? (
              <p role="alert" style={{ color: "#e07a7a", fontSize: 12 }}>
                Could not check signer keys: {signersError}
              </p>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, fontFamily: "monospace" }}>
                {signerRefs.map((ref) => {
                  const resolved = codexKeys?.has(ref.publicKey) ?? false;
                  return (
                    <li key={ref.publicKey} style={{ color: resolved ? "#7fd99b" : "#e07a7a" }}>
                      {resolved ? "✓" : "✗"} {ref.publicKey} — {ref.locations.join(", ")}
                      {!resolved && " (not in the codex)"}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {createError && (
          <p role="alert" style={{ color: "#e07a7a", fontSize: 12 }}>
            {createError}
          </p>
        )}

        <div className="cxpg-codexbar-actions" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="cxpg-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="cxpg-btn cxpg-btn--primary"
            onClick={handleCreate}
            disabled={!canCreate}
            title={createTitle}
          >
            {creating ? "Creating…" : "Create"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default ImportRawCronoton;
