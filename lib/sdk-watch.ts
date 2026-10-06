/**
 * Contract watcher for the Pi SDK seam.
 *
 * The typecheck gate (lib/sdk-gate.ts) tells you when *your* code no longer
 * matches the SDK. This tells you when the SDK itself moved — including
 * removals that nothing is broken by yet, which is the one class a typecheck
 * cannot warn about.
 *
 * The watched surface is **derived from the codebase**, not hand-maintained.
 * An earlier version carried a hard-coded TRACKED_SYMBOLS list and covered 14
 * symbols while the owned code actually imported 27 — every pi-tui symbol was
 * invisible, and nothing reminded anyone to close the gap. Deriving it means
 * "what we depend on" is defined by the code, so it cannot drift.
 *
 * Imports are grouped by their exact module specifier, not the base package:
 * `@earendil-works/pi-ai/compat` is a different module from
 * `@earendil-works/pi-ai` and can expose a different shape, so each specifier
 * gets its own probe.
 *
 * Usage:
 *   bun run lib/sdk-watch.ts            # diff against the stored snapshot
 *   bun run lib/sdk-watch.ts --accept   # accept the current SDK as the baseline
 */
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { checkSdkMatch, reportSdkMismatch } from "./sdk-version.ts";
import { PROBE_DIR, HOST_PACKAGES, isManaged } from "./managed.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(ROOT, "lib", ".sdk-contract.json");

/**
 * Normalize checkout-absolute paths out of contract text.
 *
 * `checker.typeToString` renders `typeof import("<abs path>")` with the
 * real filesystem path, so the same SDK compared from a worktree vs the
 * main checkout diffed on path prefix alone (one phantom `typebox/Type`
 * change). Stripping everything up to `node_modules/` (plus any other
 * occurrence of the current checkout ROOT) keeps the snapshot portable —
 * the committed file must compare equal from any checkout on this host.
 */
export function normalizeContractText(s: string): string {
  return s
    .replace(/\/[^\s"']*?\/node_modules\//g, "<ROOT>/node_modules/")
    .split(ROOT)
    .join("<ROOT>");
}

/**
 * Watched even though no extension imports it: VERSION is the upgrade signal
 * itself, so a change to it is worth recording.
 */
const ALWAYS_WATCH: Record<string, string[]> = {
  "@earendil-works/pi-coding-agent": ["VERSION"],
};

// ── discover the SDK surface from the code ───────────────────────────────────
interface Usage {
  /** true if any import site treats the symbol as a value */
  value: boolean;
}

interface Surface {
  /** module specifier -> symbol -> usage */
  specifiers: Map<string, Map<string, Usage>>;
  filesScanned: number;
  filesSkipped: string[];
}

function walk(dir: string, rel: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === ".lavish") continue;
    if (rel === "" && entry === PROBE_DIR) continue;
    const full = join(dir, entry);
    const relFull = rel === "" ? entry : `${rel}/${entry}`;
    if (statSync(full).isDirectory()) walk(full, relFull, out);
    else if (entry.endsWith(".ts")) out.push(relFull);
  }
  return out;
}

function discoverSurface(): Surface {
  const specifiers = new Map<string, Map<string, Usage>>();
  const filesSkipped: string[] = [];
  const all = walk(ROOT, "");
  const owned = all.filter((p) => {
    if (isManaged(p)) {
      filesSkipped.push(p);
      return false;
    }
    // exclude the tooling's own probe scratch space and generated probe
    return true;
  });

  // import [type] { a, type b } from "spec"
  const namedRe =
    /import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;

  for (const rel of owned) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    for (const m of src.matchAll(namedRe)) {
      const clauseTypeOnly = Boolean(m[1]);
      const spec = m[3];
      const base = HOST_PACKAGES.find((p) => spec === p || spec.startsWith(p + "/"));
      if (!base) continue;
      let bag = specifiers.get(spec);
      if (!bag) specifiers.set(spec, (bag = new Map()));
      for (const raw of m[2].split(",")) {
        let name = raw.trim();
        if (!name) continue;
        const inlineType = /^type\s+/.test(name);
        name = name.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        if (!name) continue;
        const isValue = !clauseTypeOnly && !inlineType;
        const prev = bag.get(name);
        bag.set(name, { value: isValue || (prev?.value ?? false) });
      }
    }
  }

  for (const [spec, names] of Object.entries(ALWAYS_WATCH)) {
    let bag = specifiers.get(spec);
    if (!bag) specifiers.set(spec, (bag = new Map()));
    for (const n of names) bag.set(n, { value: true });
  }

  return { specifiers, filesScanned: owned.length, filesSkipped };
}

// ── type description (one level deep; see the comment on describeType) ──────
const FMT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteTypeArgumentsOfSignature;

function makeDescriber(checker: ts.TypeChecker) {
  const str = (t: ts.Type) => checker.typeToString(t, undefined, FMT);

  function describeType(t: ts.Type): string {
    if (t.isUnion()) {
      const parts = t.types.map((x) => {
        const s = describeType(x);
        return s.length > 200 ? s.slice(0, 200) + " ..." : s;
      });
      return parts.length > 4
        ? `${parts.slice(0, 4).join(" | ")} | ...+${parts.length - 4} more`
        : parts.join(" | ");
    }

    const sigs = t.getCallSignatures();
    if (sigs.length > 0) {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const s of sigs) {
        let r: string;
        try {
          r = checker.signatureToString(s, undefined, FMT, ts.SignatureKind.Call);
        } catch {
          r = str(t);
        }
        if (seen.has(r)) continue;
        seen.add(r);
        out.push(r);
      }
      return out.length > 3 ? `${out.slice(0, 3).join("; ")}; ...+${out.length - 3} overloads` : out.join("; ");
    }

    const isObject = (t.flags & ts.TypeFlags.Object) !== 0;
    const sym = t.getSymbol() ?? t.aliasSymbol;
    const own =
      isObject &&
      (sym === undefined ||
        !!(sym.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeLiteral)));
    const props = own ? t.getProperties() : [];
    if (props.length === 0) return str(t);

    const parts: string[] = [];
    for (const p of props) {
      const decl = p.valueDeclaration ?? p.declarations?.[0];
      let pt: ts.Type | undefined;
      try {
        pt = decl ? checker.getTypeOfSymbolAtLocation(p, decl) : undefined;
      } catch {
        /* name-only form */
      }
      const optional = p.flags & ts.SymbolFlags.Optional ? "?" : "";
      parts.push(`${p.name}${optional}: ${pt ? str(pt) : "?"}`);
    }
    return `{ ${parts.join("; ")} }`;
  }

  return describeType;
}

// ── snapshot ────────────────────────────────────────────────────────────────
interface Snapshot {
  format: number;
  sdkVersion: string;
  capturedAt: string;
  packages: Record<string, string>;
  /** module specifier -> symbol -> "shape  // declaring file" */
  symbols: Record<string, Record<string, string>>;
}

const FORMAT = 2;

function capture(surface: Surface): Snapshot {
  // Fail before trusting anything if the types are not the running SDK.
  const sdkMatch = checkSdkMatch();
  if (!sdkMatch.ok) {
    reportSdkMismatch(sdkMatch, "watch-sdk");
    process.exit(1);
  }

  const configFile = ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT);
  const options = { ...parsed.options, noEmit: true, skipLibCheck: true };

  const probeDir = join(ROOT, PROBE_DIR);
  mkdirSync(probeDir, { recursive: true });

  const probePaths: string[] = [];
  let i = 0;
  for (const [spec, bag] of surface.specifiers) {
    const typeOnly = [...bag].filter(([, u]) => !u.value).map(([n]) => n);
    const value = [...bag].filter(([, u]) => u.value).map(([n]) => n);
    let src = `// GENERATED by lib/sdk-watch.ts. Safe to delete.\n`;
    if (typeOnly.length) src += `import type { ${typeOnly.join(", ")} } from ${JSON.stringify(spec)};\n`;
    if (value.length) src += `import { ${value.join(", ")} } from ${JSON.stringify(spec)};\n`;
    const p = join(probeDir, `probe-${i++}.ts`);
    writeFileSync(p, src);
    probePaths.push(p);
  }

  const program = ts.createProgram(probePaths, options);
  const checker = program.getTypeChecker();
  const describeType = makeDescriber(checker);

  const symbols: Record<string, Record<string, string>> = {};
  for (const p of probePaths) {
    const sf = program.getSourceFile(p);
    if (!sf) continue;
    const spec = [...surface.specifiers.keys()][probePaths.indexOf(p)];
    const bag: Record<string, string> = {};
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const nb = st.importClause?.namedBindings;
      if (!nb || !ts.isNamedImports(nb)) continue;
      for (const el of nb.elements) {
        const sym = checker.getSymbolAtLocation(el.name);
        if (!sym) {
          bag[el.name.text] = "<<UNRESOLVED>>";
          continue;
        }
        const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;

        // A named import the module no longer exports still "resolves" — the
        // checker hands back a transient placeholder that renders as `any`.
        // Detecting that is the whole point of this tool: a removed export is
        // the failure nobody notices until something breaks. Keying on the
        // Transient flag rather than the rendered text, because an export whose
        // real type was `any` would otherwise be indistinguishable.
        if (target.flags & ts.SymbolFlags.Transient) {
          bag[el.name.text] = "<<UNRESOLVED>>";
          continue;
        }

        const decl = target.declarations?.[0];
        let where = "unknown";
        if (decl?.getSourceFile) {
          const f = decl.getSourceFile().fileName;
          where = f.slice(f.lastIndexOf("/") + 1);
        }
        const isTypeLike =
          target.flags &
          (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class | ts.SymbolFlags.Enum);
        let shape: string;
        try {
          const at = decl ?? el.name;
          const t = isTypeLike
            ? checker.getDeclaredTypeOfSymbol(target)
            : checker.getTypeOfSymbolAtLocation(target, at);
          shape = describeType(t);
        } catch (e) {
          shape = `<error: ${e instanceof Error ? e.message : String(e)}>`;
        }
        if (shape.length > 6000) shape = shape.slice(0, 6000) + " ...(truncated)";
        bag[el.name.text] = `${normalizeContractText(shape)}  // ${where}`;
      }
    }
    if (spec) symbols[spec] = bag;
  }

  for (const p of probePaths) {
    try {
      unlinkSync(p);
    } catch {
      /* best effort */
    }
  }

  const packages: Record<string, string> = {};
  for (const p of HOST_PACKAGES) {
    const pj = join(ROOT, "node_modules", ...p.split("/"), "package.json");
    packages[p] = existsSync(pj) ? JSON.parse(readFileSync(pj, "utf8")).version : "<<MISSING>>";
  }

  let sdkVersion = "unknown";
  const pj = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
  if (existsSync(pj)) sdkVersion = JSON.parse(readFileSync(pj, "utf8")).version;

  return { format: FORMAT, sdkVersion, capturedAt: new Date().toISOString(), packages, symbols };
}

// ── run ─────────────────────────────────────────────────────────────────────
// Import-safe: unit tests import normalizeContractText from this module,
// and must not trigger the watcher as a side effect.
if (import.meta.main) {
const accept = process.argv.includes("--accept");
const surface = discoverSurface();
const current = capture(surface);

const totalSymbols = Object.values(current.symbols).reduce((a, b) => a + Object.keys(b).length, 0);

if (accept) {
  writeFileSync(SNAPSHOT, JSON.stringify(current, null, 2) + "\n");
  console.log(
    `PASS: contract snapshot accepted - SDK ${current.sdkVersion}, ` +
      `${totalSymbols} symbols across ${Object.keys(current.symbols).length} modules ` +
      `(derived from ${surface.filesScanned} owned files)`,
  );
  process.exit(0);
}

let prev: Snapshot;
try {
  prev = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
} catch {
  console.log("No contract snapshot yet. Run with --accept to record the current SDK.");
  process.exit(0);
}

if (prev.format !== FORMAT) {
  console.log(
    `Snapshot format changed (v${prev.format ?? 1} -> v${FORMAT}): ` +
      "the watched surface is now derived from the code. Run --accept to re-baseline.",
  );
  process.exit(1);
}

let problems = 0;
console.log("Host packages");
if (prev.sdkVersion !== current.sdkVersion) {
  console.log(`  CHANGED  sdk  ${prev.sdkVersion} -> ${current.sdkVersion}`);
}
for (const p of HOST_PACKAGES) {
  const a = prev.packages?.[p] ?? "<<absent>>";
  const b = current.packages[p];
  if (a === "<<MISSING>>" && b !== "<<MISSING>>") console.log(`  ADDED    ${p} ${b}`);
  else if (b === "<<MISSING>>") {
    console.log(`  GONE     ${p}`);
    problems++;
  } else if (a !== b) console.log(`  CHANGED  ${p} ${a} -> ${b}`);
}

for (const spec of Object.keys(current.symbols).sort()) {
  const before = prev.symbols[spec] ?? {};
  const after = current.symbols[spec];
  const removed = Object.keys(before).filter((n) => !(n in after));
  // An export the SDK deleted still appears in the probe, but resolves to
  // nothing — report that as GONE rather than as a shape change.
  const goneNow = Object.keys(after).filter((n) => after[n] === "<<UNRESOLVED>>");
  const added = Object.keys(after).filter((n) => !(n in before) && !goneNow.includes(n));
  const changed = Object.keys(after).filter(
    (n) => n in before && before[n] !== after[n] && !goneNow.includes(n),
  );

  console.log();
  console.log(`${spec}  (${Object.keys(after).length} symbols)`);
  for (const n of [...removed, ...goneNow]) {
    console.log(`  GONE     ${n} - no longer exported`);
    problems++;
  }
  for (const n of added) console.log(`  ADDED    ${n}  ${after[n].slice(0, 100)}`);
  for (const n of changed) {
    console.log(`  CHANGED  ${n}`);
    console.log(`      was: ${before[n].slice(0, 160)}`);
    console.log(`      now: ${after[n].slice(0, 160)}`);
    problems++;
  }
}

console.log();
if (problems === 0) {
  console.log(
    `PASS: no SDK contract changes across ${totalSymbols} symbols in ` +
      `${Object.keys(current.symbols).length} modules (derived from ${surface.filesScanned} owned files)`,
  );
  process.exit(0);
}
console.log(`FAIL: ${problems} contract change(s) - run the typecheck gate, then --accept to re-baseline.`);
process.exit(1);
} // import.meta.main
