/** Covers what betterleaks stdin misses: split chunks and CERT. Pure JS, no new binary. */

export const PRIVATE_BEGIN_RE =
  /-----BEGIN[ \t]+[\w -]*PRIVATE[ \t]+KEY-----/;
export const PRIVATE_END_RE =
  /-----END[ \t]+[\w -]*PRIVATE[ \t]+KEY-----/;
export const CERT_BEGIN_RE = /-----BEGIN[ \t]+CERTIFICATE-----/;

export function hasPrivateBegin(text: string): boolean {
  return PRIVATE_BEGIN_RE.test(text);
}

export function hasPrivateEnd(text: string): boolean {
  return PRIVATE_END_RE.test(text);
}

export function hasCertBegin(text: string): boolean {
  return CERT_BEGIN_RE.test(text);
}

/** True when a BEGIN has no later END with the same label. A marker cut off at the text end is a key fragment: a cut BEGIN stays unmatched, a cut END proves nothing. */
function hasUnmatchedPrivateBegin(text: string): boolean {
  const markerRe = /-----(BEGIN|END)[ \t]+([\w -]*?)(-----|\s*$)/g;
  const begins: string[] = [];
  let m: RegExpExecArray | null;
  const tail = text.trimEnd();
  while ((m = markerRe.exec(tail)) !== null) {
    const [, kind, interior, closer] = m;
    if (!/PRIV/i.test(interior)) continue;
    const full = closer.startsWith("-----") && /^[\w -]*PRIVATE[ \t]+KEY$/i.test(interior);
    if (kind === "BEGIN") {
      if (!full) return true;
      begins.push(interior.replace(/PRIVATE.*$/i, "").trim().toUpperCase());
    } else {
      if (!full) continue;
      const label = interior.replace(/PRIVATE.*$/i, "").trim().toUpperCase();
      const i = begins.lastIndexOf(label);
      if (i >= 0) begins.splice(i, 1);
    }
  }
  return begins.length > 0;
}

/** BEGIN without a later matching END — split-read head. Order-aware: a stray or mismatched END doesn't close it. */
export function isPartialPrivateKey(text: string): boolean {
  return hasUnmatchedPrivateBegin(text);
}

/** END without BEGIN — split-read tail (also catches pathless `cat`). */
export function isPrivateTailOnly(text: string): boolean {
  return !hasPrivateBegin(text) && hasPrivateEnd(text);
}
