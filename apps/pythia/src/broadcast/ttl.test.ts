import { describe, it, expect } from "vitest";
import { isExpired, expiryOf } from "./ttl.js";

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

describe("expiryOf", () => {
  it("returns creationTime + ttl for a well-formed cmd", () => {
    // This is the number BatchStore stores in `expires_at`, so an off-by-one or a
    // seconds/millis mix-up here would make the indexed expiry sweep fire at the wrong time.
    expect(expiryOf(cmdWith({ creationTime: 1000, ttl: 100 }))).toBe(1100);
  });

  it("returns null when cmd.cmd is missing", () => {
    expect(expiryOf({})).toBeNull();
  });

  it("returns null when cmd.cmd is unparseable JSON", () => {
    expect(expiryOf({ cmd: "{not json" })).toBeNull();
  });

  it("returns null when meta is missing entirely", () => {
    expect(expiryOf({ cmd: JSON.stringify({}) })).toBeNull();
  });

  it("returns null when meta.creationTime is non-numeric", () => {
    expect(expiryOf(cmdWith({ creationTime: "1000", ttl: 100 }))).toBeNull();
  });

  it("returns null when meta.ttl is non-numeric", () => {
    expect(expiryOf(cmdWith({ creationTime: 1000, ttl: "100" }))).toBeNull();
  });

  it("returns null when cmd is not an object at all", () => {
    // `append()` accepts `unknown`; a bare string must leave `expires_at` NULL
    // (sweepExpired skips NULL) rather than throwing inside the insert.
    expect(expiryOf("x")).toBeNull();
    expect(expiryOf(null)).toBeNull();
  });
});
