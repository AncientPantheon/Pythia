import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The composition root must actually WIRE the chainweb v3.3.0-stoa1 mempool lanes.
 *
 * `BatchFiller` takes `mempoolStatusFn` and `mempoolMemberFn` as OPTIONAL seams, and
 * absent means "behave exactly as before 3.3.0" — a blind `NODE_MEMPOOL_CAPACITY`
 * estimate and a time-only presumed-lost heuristic. That fail-safe default is
 * deliberate: it keeps every existing test hermetic and makes an unwired deploy a
 * SAFE deploy. The cost of that choice is that the entire adoption is one deleted
 * line away from being silently inert, with every unit test still green and no
 * runtime error anywhere.
 *
 * Typecheck cannot catch this: omitting an optional property is legal. So this test
 * reads the composition root, in the style of `versionConsistency.test.ts`, which
 * pins cross-file facts no single module can assert about itself.
 *
 * It intentionally asserts the WIRING, not the behaviour — `batchFiller.test.ts`
 * owns the behaviour, and importing `index.ts` here would boot the whole app.
 */
describe("composition root wires the 3.3.0 mempool lanes into BatchFiller", () => {
  const index = readFileSync(
    join(import.meta.dirname, "..", "index.ts"),
    "utf8",
  );
  const construction = index.slice(
    index.indexOf("new BatchFiller({"),
    index.indexOf("});", index.indexOf("new BatchFiller({")),
  );

  it("passes both seams to the filler it actually constructs", () => {
    expect(construction).not.toBe("");
    expect(construction).toContain("mempoolStatusFn:");
    expect(construction).toContain("mempoolMemberFn:");
  });

  it("imports the real clients rather than a stub", () => {
    expect(index).toContain('from "./chainweb/mempool.js"');
    expect(index).toMatch(/import\s*\{[^}]*\bmempoolMember\b[^}]*\}/);
    expect(index).toMatch(/import\s*\{[^}]*\bmempoolStatus\b[^}]*\}/);
  });

  it("asks each target about ITS OWN mempool — never another host's", () => {
    // A failover here would answer a DIFFERENT node's question: "is node A holding
    // this key" resolved against node B returns `unknown`, which the filler is
    // required to read as "not evidence of loss". Manufacturing that verdict is the
    // one thing this lane must never do, so primary and fallback are the same target.
    expect(construction).toContain("primary: target, fallback: target");
  });
});
