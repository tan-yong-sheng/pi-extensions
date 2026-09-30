import { generateKeyPairSync } from "node:crypto";

let cached: string | undefined;

/**
 * A throwaway RSA key for scanner assertions, generated rather than committed so
 * that no private key lives in this repository. Memoized: keygen costs ~100ms and
 * each test file wants the same stable value within its run.
 */
export function fakeKey(): string {
  if (cached) return cached;
  cached = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    // Both encodings are required: every overload takes an
    // RSAKeyPairOptions<PubF, PrivF>, which declares publicKeyEncoding as
    // mandatory. Node itself tolerates omitting it, but that asymmetric
    // shape is not modelled, so the call matched no overload.
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }).privateKey;
  return cached;
}
