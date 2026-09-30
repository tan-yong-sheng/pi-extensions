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
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }).privateKey;
  return cached;
}
