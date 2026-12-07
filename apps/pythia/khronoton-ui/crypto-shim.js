// Browser shim for Node's `crypto`, aliased in by esbuild for the island bundles.
// The khronoton-core shared chunk reaches for `createHash` (server-side capability
// hashing) and `randomUUID`. `createHash` comes from crypto-browserify; `randomUUID`
// comes from the browser's Web Crypto — both real, so any UI path that touches them
// works rather than crashing on a missing Node builtin.
//
// `createSign`/`constants` were added for the codex-island build: codex@1.8.1 pulled
// in `arbundles` (Arweave permaweb backup), whose `Rsa4096Pss.js` signer does
// `import { constants, createSign } from "crypto"` — both are real crypto-browserify
// exports, just not previously re-exported here since nothing needed them yet.
import cryptoBrowserify from "crypto-browserify";

const randomUUID = () => globalThis.crypto.randomUUID();

export const createHash = cryptoBrowserify.createHash;
export const randomBytes = cryptoBrowserify.randomBytes;
export const createSign = cryptoBrowserify.createSign;
export const createVerify = cryptoBrowserify.createVerify;
export const constants = cryptoBrowserify.constants;
export { randomUUID };
export default { ...cryptoBrowserify, randomUUID };
