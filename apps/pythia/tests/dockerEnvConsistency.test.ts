import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every durable store Pythia writes MUST land on the mounted `/data` volume.
 *
 * Why this test exists: the service resolves each store path as
 * `process.env.X_FILE || "./pythia-x.json"`. That relative fallback is correct
 * for local dev (repo root, writable) and WRONG in the container — `WORKDIR
 * /app` is created as root with mode 0755 and the long-lived process runs as
 * the non-root `pythia` user (uid 1001), so `./` there is not merely
 * non-persistent, it is NOT WRITABLE AT ALL. `COPY --chown` fixes ownership of
 * the files inside `/app`, never of the directory itself, so creating a new
 * file there fails with EACCES.
 *
 * The stores' `persist()` does not swallow that error, so a missing `ENV` line
 * is not a cosmetic durability bug — it is a live functional failure (a 500, or
 * worse, a silently-swallowed rejection inside a `Promise.allSettled` that
 * makes an ACCEPTED broadcast look undelivered to the caller).
 *
 * Nothing in the unit suite catches this, because vitest runs as a normal user
 * in a writable repo. Hence this invariant: for every path-shaped env var the
 * source reads, the Dockerfile must pin it under `/data`.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SERVICE_SRC = join(REPO_ROOT, "apps", "pythia", "src");
const DOCKERFILE = join(REPO_ROOT, "Dockerfile");

/**
 * Path env vars that deliberately have NO Dockerfile `ENV` because they are not
 * container state. Keep this list tiny and justified — each entry is a hole in
 * the invariant above.
 */
const EXEMPT = new Map<string, string>([
  [
    "PYTHIA_DEV_DEPLOY_DIR",
    "dev-only override for `devDeployDir()`; defaults under the OS temp dir and is never set in the image",
  ],
]);

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, acc);
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) acc.push(full);
  }
  return acc;
}

/** Every `process.env.<NAME>` the service source reads where NAME ends in _FILE/_DIR. */
function pathEnvVarsReferencedInSource(): Set<string> {
  const found = new Set<string>();
  for (const file of sourceFiles(SERVICE_SRC)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\benv\.([A-Z0-9_]*(?:_FILE|_DIR))\b/g)) {
      found.add(m[1]);
    }
  }
  return found;
}

/** Every `ENV NAME=value` declared in the Dockerfile. */
function dockerfileEnv(): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of readFileSync(DOCKERFILE, "utf8").split("\n")) {
    const m = /^ENV\s+([A-Z0-9_]+)=(.+)$/.exec(line.trim());
    if (m) map.set(m[1], m[2].trim());
  }
  return map;
}

describe("Dockerfile persists every durable store on /data", () => {
  it("declares an ENV for every path-shaped env var the source reads", () => {
    const referenced = pathEnvVarsReferencedInSource();
    const declared = dockerfileEnv();

    // Sanity: the scan must actually find the known stores, otherwise a regex
    // regression would make this whole test vacuously pass.
    expect(referenced.has("STATS_FILE")).toBe(true);
    expect(referenced.has("TXSENDERS_FILE")).toBe(true);

    const missing = [...referenced]
      .filter((name) => !EXEMPT.has(name))
      .filter((name) => !declared.has(name))
      .sort();

    expect(missing, `missing ENV <NAME>=/data/... in Dockerfile for: ${missing.join(", ")}`).toEqual(
      [],
    );
  });

  it("points every declared store path at the /data volume", () => {
    const referenced = pathEnvVarsReferencedInSource();
    const declared = dockerfileEnv();

    const offenders = [...referenced]
      .filter((name) => declared.has(name))
      .map((name) => ({ name, value: declared.get(name)! }))
      .filter(({ value }) => !value.startsWith("/data"))
      .map(({ name, value }) => `${name}=${value}`)
      .sort();

    expect(offenders, `these must live under /data to survive redeploys: ${offenders.join(", ")}`).toEqual(
      [],
    );
  });

  it("keeps the exemption list justified and minimal", () => {
    // Each exemption must still be a real referenced var (dead exemptions rot),
    // and must carry a written reason.
    const referenced = pathEnvVarsReferencedInSource();
    for (const [name, reason] of EXEMPT) {
      expect(referenced.has(name), `stale exemption: ${name} is no longer referenced`).toBe(true);
      expect(reason.length).toBeGreaterThan(20);
    }
    expect(EXEMPT.size).toBeLessThanOrEqual(2);
  });
});
