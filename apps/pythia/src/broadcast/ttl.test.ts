import { describe, it, expect } from "vitest";
import { isExpired } from "./ttl.js";

function cmdWith(meta: unknown): { cmd: string } {
  return { cmd: JSON.stringify({ meta }) };
}

describe("isExpired", () => {
  it("returns false when nowSeconds is inside the creationTime..creationTime+ttl window", () => {
    const cmd = cmdWith({ creationTime: 1000, ttl: 100 });
    expect(isExpired(cmd, 1050)).toBe(false);
  });

  it("returns true when nowSeconds is past creationTime + ttl", () => {
    const cmd = cmdWith({ creationTime: 1000, ttl: 100 });
    expect(isExpired(cmd, 1101)).toBe(true);
  });

  it("returns false when nowSeconds === creationTime + ttl exactly (not yet expired — boundary errs toward attempting submission)", () => {
    const cmd = cmdWith({ creationTime: 1000, ttl: 100 });
    expect(isExpired(cmd, 1100)).toBe(false);
  });

  it("returns false when cmd.cmd is missing", () => {
    expect(isExpired({}, 1101)).toBe(false);
  });

  it("returns false when cmd.cmd is unparseable JSON", () => {
    expect(isExpired({ cmd: "{not json" }, 1101)).toBe(false);
  });

  it("returns false when meta is missing entirely", () => {
    expect(isExpired({ cmd: JSON.stringify({}) }, 1101)).toBe(false);
  });

  it("returns false when meta.creationTime is missing", () => {
    const cmd = cmdWith({ ttl: 100 });
    expect(isExpired(cmd, 1101)).toBe(false);
  });

  it("returns false when meta.ttl is missing", () => {
    const cmd = cmdWith({ creationTime: 1000 });
    expect(isExpired(cmd, 1101)).toBe(false);
  });

  it("returns false when meta.creationTime is non-numeric", () => {
    const cmd = cmdWith({ creationTime: "1000", ttl: 100 });
    expect(isExpired(cmd, 1101)).toBe(false);
  });

  it("returns false when meta.ttl is non-numeric", () => {
    const cmd = cmdWith({ creationTime: 1000, ttl: "100" });
    expect(isExpired(cmd, 1101)).toBe(false);
  });
});
