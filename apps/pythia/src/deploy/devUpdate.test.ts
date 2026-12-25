import { describe, it, expect, afterEach, vi } from "vitest";
import type { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Typed by the sidecar `scripts/organ-bump.d.mts` (the resolver stays plain ESM).
import { ORGAN_PACKAGES } from "../../../../scripts/organ-bump.mjs";
import {
  DEV_CONSTRUCTORS,
  devLogPath,
  readDevStatus,
  startDevConstructorUpdate,
} from "./devUpdate.js";

/**
 * `devUpdate.ts` had NO test file before the 2026-12-25 organ-adoption incident, which
 * is part of how its organ list drifted from the host deployer's unnoticed. Everything
 * here is pinned against the two contracts the dev path cannot break: the resolver is
 * the ONLY thing that decides organ versions (never a second `npm install` list), and
 * `<id>.log` + `<id>.status` keep feeding the SSE progress UI unchanged.
 */

const WORKSPACE = "/fake/workspace-root";
const RESOLVER = join(WORKSPACE, "scripts", "organ-bump.mjs");
const BUILD_ARGS = ["run", "build", "-w", "@ancientpantheon/pythia"];

interface SpawnCall {
  cmd: string;
  args: string[];
  opts: Record<string, unknown>;
}

/**
 * A fake `spawnImpl` whose children are driven by hand: no timers, no real processes,
 * so "the build runs only after the resolver closed 0" is proven by sequence, not by
 * waiting. `close(i, code)` fires the i-th child's close handler.
 */
function spawnStub(): {
  spawnImpl: typeof spawn;
  calls: SpawnCall[];
  close: (index: number, code: number | null) => void;
  stdout: (index: number, text: string) => void;
} {
  const calls: SpawnCall[] = [];
  const handlers: Array<Map<string, (arg: unknown) => void>> = [];
  const outHandlers: Array<(d: Buffer) => void> = [];

  const spawnImpl = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args: [...args], opts });
    const own = new Map<string, (arg: unknown) => void>();
    handlers.push(own);
    const child = {
      stdout: {
        on: (_ev: string, fn: (d: Buffer) => void) => {
          outHandlers[calls.length - 1] = fn;
          return child;
        },
      },
      stderr: { on: () => child },
      on: (ev: string, fn: (arg: unknown) => void) => {
        own.set(ev, fn);
        return child;
      },
    };
    return child;
  }) as unknown as typeof spawn;

  return {
    spawnImpl,
    calls,
    close: (index, code) => handlers[index]?.get("close")?.(code),
    stdout: (index, text) => outHandlers[index]?.(Buffer.from(text)),
  };
}

const dirs: string[] = [];
function scratchEnv(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "pythia-devupdate-"));
  dirs.push(dir);
  return { PYTHIA_DEV_DEPLOY_DIR: dir };
}

afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("DEV_CONSTRUCTORS — one organ list, not two", () => {
  it("is the resolver's ORGAN_PACKAGES, not a second literal", () => {
    // The structural cause under the incident: the organ list lived twice (host
    // deployer + here) with no test tying them together, so dev and host drifted and
    // the panel advertised updates nothing would ever adopt. If someone re-adds a
    // literal here — or appends/drops an organ — this fails.
    expect([...DEV_CONSTRUCTORS]).toEqual([...(ORGAN_PACKAGES as string[])]);
    expect(DEV_CONSTRUCTORS.length).toBeGreaterThan(0);
  });
});

describe("startDevConstructorUpdate — the resolver decides, then the build", () => {
  it("spawns the shared resolver first and the build only after it closes 0", () => {
    // The whole topic: dev must run the SAME escalation ladder the host runs, instead
    // of its own `npm install <organ>@latest` (which is the all-or-nothing command that
    // silently adopted nothing on 2026-12-25). Order is load-bearing — a build before
    // adoption would bundle the old organ.
    const env = scratchEnv();
    const s = spawnStub();
    startDevConstructorUpdate("dev-1", { env, cwd: WORKSPACE, spawnImpl: s.spawnImpl });

    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].cmd).toBe("node");
    expect(s.calls[0].args).toEqual([RESOLVER]);
    expect(s.calls[0].opts.cwd).toBe(WORKSPACE);

    s.close(0, 0);
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1].cmd).toBe("npm");
    expect(s.calls[1].args).toEqual(BUILD_ARGS);

    s.close(1, 0);
    expect(readDevStatus("dev-1", env)).toBe("success");
  });

  it("never runs a second npm install of the organs itself", () => {
    // Belt-and-braces on the defect itself: any `npm install @ancientpantheon/...`
    // from this file means the ladder was bypassed for the atomic command again.
    const env = scratchEnv();
    const s = spawnStub();
    startDevConstructorUpdate("dev-2", { env, cwd: WORKSPACE, spawnImpl: s.spawnImpl });
    s.close(0, 0);
    s.close(1, 0);
    expect(s.calls.some((c) => c.args.includes("install"))).toBe(false);
  });

  it("writes failed and skips the build when the resolver itself could not run", () => {
    // Exit 1 = the resolver broke (not an unsatisfiable peer). Rebuilding on top of a
    // broken adoption would hand the developer a green deploy over an unknown tree.
    const env = scratchEnv();
    const s = spawnStub();
    startDevConstructorUpdate("dev-3", { env, cwd: WORKSPACE, spawnImpl: s.spawnImpl });
    s.close(0, 1);

    expect(s.calls).toHaveLength(1);
    expect(readDevStatus("dev-3", env)).toBe("failed");
  });

  it("treats exit 3 (nothing adopted) as a successful update with nothing to rebuild", () => {
    // Exit 3 means every organ was already current or deliberately held back — the tree
    // is byte-identical, so there is nothing to rebuild and nothing went wrong. Writing
    // `failed` here would make "already up to date" read as a broken deploy in the
    // panel, which is precisely the misleading-report half of the incident.
    const env = scratchEnv();
    const s = spawnStub();
    startDevConstructorUpdate("dev-4", { env, cwd: WORKSPACE, spawnImpl: s.spawnImpl });
    s.close(0, 3);

    expect(s.calls).toHaveLength(1);
    expect(readDevStatus("dev-4", env)).toBe("success");
    expect(readFileSync(devLogPath("dev-4", env), "utf8")).toMatch(/no organ/i);
  });

  it("appends the resolver's stdout to the log verbatim, across chunk boundaries", () => {
    // Deliberately NOT named after the verdict lines. The handler is an unconditional
    // `append(d.toString())`, so feeding one `ORGAN-VERDICT {...}` and finding it again
    // proves nothing that any string would not — the payload would be decorative. What
    // is worth pinning is VERBATIM: in dev the log is the only report surface (the SSE
    // tail), the stream arrives in arbitrary chunks, and a verdict line genuinely does
    // straddle two `data` events. Any line-buffering, per-chunk prefixing or trimming
    // added here would corrupt exactly the operator-facing report defect 3 was about.
    const env = scratchEnv();
    const s = spawnStub();
    startDevConstructorUpdate("dev-5", { env, cwd: WORKSPACE, spawnImpl: s.spawnImpl });
    const stream = [
      'ORGAN-VERDICT {"pkg":"@ancientpantheon/codex","outcome":"held-',
      'back","note":"peer @ouronet/ouronet-core@\">=5.4.2\""}\nORGAN-VERDICT ',
      '{"pkg":"@ancientpantheon/khronoton-core","outcome":"adopted"}\n',
    ];
    for (const chunk of stream) s.stdout(0, chunk);
    s.close(0, 3);

    expect(readFileSync(devLogPath("dev-5", env), "utf8")).toContain(stream.join(""));
  });
});

describe("startDevConstructorUpdate — the SSE log/status contract", () => {
  it("writes running immediately and only reaches a terminal state at the end", () => {
    // The SSE loop closes on a terminal status. A status that is already `success`
    // while the resolver runs cuts the stream mid-update; a missing `running` leaves
    // the progress UI with nothing to poll.
    const env = scratchEnv();
    const s = spawnStub();
    startDevConstructorUpdate("dev-6", { env, cwd: WORKSPACE, spawnImpl: s.spawnImpl });
    expect(readDevStatus("dev-6", env)).toBe("running");

    s.close(0, 0);
    expect(readDevStatus("dev-6", env)).toBe("running"); // build still going
    s.close(1, 0);
    expect(readDevStatus("dev-6", env)).toBe("success");
  });

  it("keeps emitting the ~6s heartbeat while the resolver is silent", () => {
    // The always-moving canonical rule: npm/the ladder can be quiet for minutes while
    // walking back versions, and a frozen log reads as a wedged deploy.
    vi.useFakeTimers();
    const env = scratchEnv();
    const s = spawnStub();
    startDevConstructorUpdate("dev-7", { env, cwd: WORKSPACE, spawnImpl: s.spawnImpl });

    expect(readFileSync(devLogPath("dev-7", env), "utf8")).not.toMatch(/still working/);
    vi.advanceTimersByTime(6000);
    expect(readFileSync(devLogPath("dev-7", env), "utf8")).toMatch(/still working/);
    vi.advanceTimersByTime(6000);
    expect(readFileSync(devLogPath("dev-7", env), "utf8").match(/still working/g)).toHaveLength(2);

    s.close(0, 3);
    const settled = readFileSync(devLogPath("dev-7", env), "utf8");
    vi.advanceTimersByTime(60000);
    // Cleared on finish: a terminal status must not keep appending to the log.
    expect(readFileSync(devLogPath("dev-7", env), "utf8")).toBe(settled);
  });
});

describe("startDevConstructorUpdate — each binary gets the shell it actually needs", () => {
  it("never gives node a shell, and gives npm one only on Windows", () => {
    // `node` is a real executable on every platform, and Node does NOT quote individual
    // args under `shell: true` — so with a shell, `cmd.exe` re-splits the resolver's
    // ABSOLUTE path and a workspace under `C:\Users\Jane Doe\...` reaches node
    // truncated. (The comment here used to assert the opposite.) `npm`, in contrast,
    // really is the `npm.cmd` batch file on Windows, which modern Node refuses to spawn
    // without a shell at all — so the flag cannot simply be dropped for both.
    const env = scratchEnv();
    const win = spawnStub();
    startDevConstructorUpdate("dev-8", {
      env,
      cwd: WORKSPACE,
      spawnImpl: win.spawnImpl,
      platform: "win32",
    });
    expect(win.calls[0].cmd).toBe("node");
    expect(win.calls[0].opts.shell).toBe(false);
    win.close(0, 0);
    expect(win.calls[1].cmd).toBe("npm");
    expect(win.calls[1].opts.shell).toBe(true);

    const posix = spawnStub();
    startDevConstructorUpdate("dev-9", {
      env,
      cwd: WORKSPACE,
      spawnImpl: posix.spawnImpl,
      platform: "linux",
    });
    posix.close(0, 0);
    expect(posix.calls.map((c) => c.opts.shell)).toEqual([false, false]);
  });
});
