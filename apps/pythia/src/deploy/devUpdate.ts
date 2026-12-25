import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

/**
 * The **dev-mode** counterpart of the on-box deploy. Localhost has no docker, no Caddy
 * and no host deployer, so the blue-green path can't run there — but a developer still
 * needs to pull a newly published constructor. In dev, Deploy therefore runs the SHARED
 * organ resolver (`scripts/organ-bump.mjs`) and rebuilds the admin islands.
 *
 * Why the resolver and not a plain `npm install <organ>@latest`: that is exactly what
 * this file used to do, and on 2026-12-25 the same command in the host deployer adopted
 * NOTHING while reporting success — npm treats a multi-package install as
 * all-or-nothing, so one organ's peer conflict took the other down with it. The resolver
 * attempts each organ independently and walks back to the newest release that resolves.
 * It also owns the organ LIST, which previously lived here *and* in the host deployer
 * with no test tying them together — the drift that let dev and host disagree.
 * See `docs/work/organ-version-adoption/design.md`.
 *
 * It writes `<id>.log` + `<id>.status` in the SAME contract the host deployer uses, so
 * the SSE tail + the whole progress display (pacman, timer, auto-reload) work unchanged —
 * including a heartbeat line every ~6s, per the always-moving canonical rule.
 */

/**
 * The resolver is loaded through a GUARDED dynamic import, not a static one. The runtime
 * image copies only `apps/pythia/dist` (+ node_modules/config/public) — root-level
 * `scripts/` is absent there, and `adminDeploy.ts` imports this module unconditionally,
 * so a hard import would turn a dev-only helper into a boot crash for the whole gateway.
 * Dev — the only place the update actually runs — always has the repo checkout.
 */
let organPackages: readonly string[] = [];
try {
  // Typed by the sidecar `scripts/organ-bump.d.mts`; the resolver itself stays plain ESM
  // because it runs in a throwaway `node:22-alpine` container BEFORE the image build.
  const resolver = (await import("../../../../scripts/organ-bump.mjs")) as {
    ORGAN_PACKAGES?: readonly string[];
  };
  organPackages = resolver.ORGAN_PACKAGES ?? [];
} catch {
  /* resolver not shipped in the runtime image — see above; dev always has it */
}

/**
 * The organ packages a dev update adopts — re-exported from the resolver's
 * `ORGAN_PACKAGES` so there is exactly ONE list. Deliberately bare package names with no
 * `@latest`: the ladder may legitimately land below latest (Codex 1.13.0 today), and a
 * log line promising `@latest` would be the same quiet inaccuracy this topic exists to
 * end. `apps/pythia/src/deploy/devUpdate.test.ts` fails if a second literal reappears.
 */
export const DEV_CONSTRUCTORS: readonly string[] = organPackages;

/**
 * Resolver exit codes (`scripts/organ-bump.mjs`). `3` is NOT a failure: every organ was
 * already current or deliberately held back, the tree is untouched, and a held-back
 * organ is still a successful deploy — it only has to be reported, never silent.
 */
const EXIT_ADOPTED = 0;
const EXIT_NOTHING_ADOPTED = 3;

/** Where dev update logs live (overridable; defaults under the OS temp dir). */
export function devDeployDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PYTHIA_DEV_DEPLOY_DIR?.trim();
  return raw && raw !== "" ? raw : join(tmpdir(), "pythia-dev-deploy");
}

export function devLogPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(devDeployDir(env), `${id}.log`);
}

export function devStatusPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(devDeployDir(env), `${id}.status`);
}

export function readDevStatus(id: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return readFileSync(devStatusPath(id, env), "utf8").trim();
  } catch {
    return null;
  }
}

/**
 * Walk up from `start` to the workspace root (the package.json declaring `workspaces`),
 * so the install runs where `-w @ancientpantheon/pythia` resolves. Falls back to `start`.
 */
export function findWorkspaceRoot(start: string = process.cwd()): string {
  let dir = start;
  for (;;) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, "utf8")) as { workspaces?: unknown };
        if (parsed.workspaces) return dir;
      } catch {
        /* unreadable — keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

export interface DevUpdateOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Injectable spawner (tests). Defaults to node:child_process spawn. */
  spawnImpl?: typeof spawn;
  /** Injectable platform (tests): the shell decision below is Windows-only. */
  platform?: NodeJS.Platform;
}

/**
 * Which of the two spawns needs `shell: true` — a per-binary question, not a per-spawn
 * one. Only `npm` on Windows does: the real binary there is the `npm.cmd` batch file,
 * which Node refuses to spawn without a shell at all (the CVE-2024-27980 hardening).
 *
 * `node` must NOT get one on any platform. It is a real executable everywhere, and under
 * `shell: true` Node does not quote the individual args — `cmd.exe` re-splits the command
 * line, so the resolver's absolute path is truncated at the first space the moment the
 * checkout lives under something like `C:\Users\Jane Doe\`. The path is absolute for the
 * ordinary reason (cwd-independence), not for any shell-related one.
 */
function spawnsThroughShell(cmd: string, platform: NodeJS.Platform): boolean {
  return cmd === "npm" && platform === "win32";
}

/**
 * Kick off the dev constructor update. Returns immediately; progress lands in the log
 * and the terminal status in `<id>.status` (`success` / `failed`), exactly like the host
 * deployer, so the existing SSE stream + progress UI drive it unchanged.
 */
export function startDevConstructorUpdate(id: string, opts: DevUpdateOpts = {}): void {
  const env = opts.env ?? process.env;
  const dir = devDeployDir(env);
  const spawnFn = opts.spawnImpl ?? spawn;
  const platform = opts.platform ?? process.platform;
  const cwd = opts.cwd ?? findWorkspaceRoot();
  mkdirSync(dir, { recursive: true });
  const log = devLogPath(id, env);
  const status = devStatusPath(id, env);
  writeFileSync(log, "");
  writeFileSync(status, "running");

  const started = Date.now();
  const secs = (): number => Math.round((Date.now() - started) / 1000);
  const append = (s: string): void => {
    try {
      appendFileSync(log, s);
    } catch {
      /* non-fatal */
    }
  };

  append(`▶ dev constructor update (localhost — no blue-green on this box)\n`);
  append(`  workspace: ${cwd}\n`);
  append(`  organs: ${DEV_CONSTRUCTORS.join(", ")}\n\n`);

  // Always-moving rule: heartbeat while the resolver / npm is silent.
  const beat = setInterval(() => append(`  · still working · elapsed ${secs()}s\n`), 6000);
  beat.unref?.();

  const finish = (ok: boolean, note: string): void => {
    clearInterval(beat);
    append(`\n${ok ? "✓" : "✗"} ${note} (${secs()}s)\n`);
    try {
      writeFileSync(status, ok ? "success" : "failed");
    } catch {
      /* non-fatal */
    }
  };

  const run = (cmd: string, args: string[], onClose: (code: number | null) => void): void => {
    append(`$ ${cmd} ${args.join(" ")}\n`);
    let child;
    try {
      child = spawnFn(cmd, args, {
        cwd,
        shell: spawnsThroughShell(cmd, platform),
        env: process.env,
      });
    } catch (err) {
      finish(false, `could not start ${cmd}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    child.stdout?.on("data", (d: Buffer) => append(d.toString()));
    child.stderr?.on("data", (d: Buffer) => append(d.toString()));
    child.on("error", (e: Error) => finish(false, `${cmd} failed to start: ${e.message}`));
    child.on("close", onClose);
  };

  const rebuild = (): void => {
    append(`\n→ rebuilding so the browser picks up the new constructor UIs\n`);
    run("npm", ["run", "build", "-w", "@ancientpantheon/pythia"], (code) => {
      if (code === 0) {
        finish(
          true,
          "constructors updated — the page reloads for the new UIs; restart the dev server to pick up server-side organ changes",
        );
      } else {
        finish(false, `npm run build exited with code ${code}`);
      }
    });
  };

  // Absolute path so the invocation does not depend on how `cwd` was resolved; spawned
  // WITHOUT a shell on every platform (see `spawnsThroughShell`).
  run("node", [join(cwd, "scripts", "organ-bump.mjs")], (code) => {
    if (code === EXIT_ADOPTED) {
      rebuild();
      return;
    }
    if (code === EXIT_NOTHING_ADOPTED) {
      // Nothing moved, so there is nothing new to bundle — skipping the rebuild keeps
      // "already up to date" fast, and reporting `failed` here would make a correct,
      // no-op update read as a broken one in the panel. The per-organ verdict table is
      // already in the log above, so this is explicit, not silent.
      finish(
        true,
        "no organ adopted — all already current or held back (see the verdict table above); nothing to rebuild",
      );
      return;
    }
    finish(false, `organ resolver exited with code ${code}`);
  });
}
