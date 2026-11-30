/**
 * protected-paths - blocks LLM tools from touching protected paths.
 *
 * File tools (read/write/edit/grep/find/ls) are matched on fully resolved paths,
 * so `cd` + relative paths, `~`, and one-level symlink aliases are all covered.
 * Bash is token-scanned, not parsed, and is best-effort only - nono enforces the
 * OS-level boundary.
 *
 * Known limitation: rules match the path a tool names, so a directory-rooted
 * read (`rg foo ~/.pi/agent`) still walks over the protected files inside it.
 * Bash glob expansion (`cat *.ts`), unknown `$VAR` indirection, and `eval`
 * strings also still get through, and a bare directory token is never blocked (blocking
 * ancestors would also block `cd ~`, `ls ~` and `ls /` - a bad trade). Any
 * secret that does come back is still caught by the secret-guard extension,
 * which scans every tool result and fails closed under TUI/RPC.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 *  EDIT BELOW - add entries to any of the three lists. Nothing under the line
 *  marked "LOGIC" needs to change.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * DENY - specific locations. Use ~/ or a leading / ; anything else is read as
 * relative to your home directory. A directory protects everything inside it.
 *
 *   "~/.pi/agent/auth.json"      one file
 *   "~/.pi/agent"                the whole directory and its contents
 *   "~/.config/gcloud"           ditto
 *
 * DENY_ANYWHERE - exact file names, denied in every project at any depth.
 * Secret by convention, so no false positives on ordinary config.
 *
 *   "id_rsa", "id_ed25519"       ssh private keys
 *   ".npmrc", ".pypirc"          package-registry auth tokens
 *
 *   Deliberately NOT here: ".env" and friends. They usually hold no secret
 *   (ports, log levels) and would block ordinary config debugging. Their
 *   contents are still scanned by the secret-guard extension.
 *
 * DENY_SUFFIXES - extensions, denied at any depth. Includes the file itself.
 *
 *   ".pem"                      private keys and certificates
 *
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";

// ─── CONFIG ──────────────────────────────────────────────────────────────────

const DENY = [
  // ── This file ────────────────────────────────────────────────
  "~/.pi/agent/extensions/protected-paths.ts",

  // ── Shell / persistence ────────────────────────────────────────────────
  "~/.bashrc",
  "~/.bash_profile",
  "~/.profile",
  "~/.zshrc",
  "~/.zprofile",
  "~/.config/fish/config.fish",

  // ── SSH ────────────────────────────────────────────────────────────────
  "~/.ssh/config",
  "~/.ssh/known_hosts",
  "~/.ssh/authorized_keys",
  "~/.ssh/environment",
  "~/.ssh/rc",

  // ── Git ────────────────────────────────────────────────────────────────
  "~/.gitconfig",
  "~/.git-credentials",

  // ── Pi ─────────────────────────────────────────────────────────────────
  "~/.pi/agent/cliproxyapi-models.json",
  "~/.pi/agent/cliproxyapi.json",
  "~/.pi/agent/auth.json",
  "~/.pi/agent/mcp-auth.json",
  "~/.pi/agent/models-store.json",
  "~/.pi/agent/bansos-models.json",
  "~/.pi/agent/mcp.json",

  // ── Claude Code ────────────────────────────────────────────────────────
  "~/.claude/settings.json",

  // ── Codex ──────────────────────────────────────────────────────────────
  "~/.codex/config.toml",
  "~/.codex/auth.json",

  // ── Other AI CLIs ──────────────────────────────────────────────────────
  "~/.grok/auth.json",
  "~/.grok/config.toml",
  "~/.gemini/settings.json",
  "~/.opencodereview/config.json",

  // ── GitHub / cloud credentials ────────────────────────────────────────
  "~/.config/gh/hosts.yml",

  "~/.config/gcloud/credentials.db",
  "~/.config/gcloud/application_default_credentials.json",

  "~/.aws/credentials",
  "~/.aws/config",

  "~/.azure/accessTokens.json",

  // ── Containers ─────────────────────────────────────────────────────────
  "~/.docker/config.json",

  // ── Kubernetes ─────────────────────────────────────────────────────────
  "~/.kube/config",

  // ── Conditional: encryption / deployment tooling ──────────────────────
  // "~/.config/age/keys.txt",
  // "~/.config/rclone/rclone.conf",
  // "~/.terraform.d/credentials.tfrc.json",

  // ── Magpie ─────────────────────────────────────────────
  "~/.config/magpie",
  "~/.config/magpie-cursor-bridge",
  "~/.config/magpie-model-guard",
  "~/.config/magpie-quality-check",
  "~/.local/share/magpie",
  "~/.pi/agent/extensions/magpie.ts",
  "~/.pi/agent/extensions/magpie-env.ts",

  // ── Other agent CLIs ───────────────────────────────────
  "~/.claude/.credentials.json",
  "~/.claude/settings.local.json",
  "~/.claude.json",
  "~/.claude/.mcp.json",
  "~/.gemini/oauth_creds.json",
  "~/.gemini/google_accounts.json",
  "~/.gemini/.env",
  "~/.kiro/settings/mcp.json",
  "~/.config/opencode/opencode.json",
  "~/.aider.conf.yml",
  "~/.config/Code/User/globalStorage/state.vscdb",
  "~/.config/Code/User/settings.json",
  "~/.dsh/.credentials.yaml",
  "~/.hermes/auth.json",
  "~/.hermes/config.yaml",
  "~/.skills-manager/.secret.key",

  // ── Browser / sandbox / guardrails ─────────────────────────
  "~/.config/google-chrome",
  "~/.config/kimchi",
  "~/.config/nono",
  "~/.pi/agent/extensions/guardrails.json",
  "~/.pi/agent/extensions/.guardrails-loaded",
];

const DENY_ANYWHERE = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".npmrc", ".pypirc", ".netrc"];

const DENY_SUFFIXES = [".pem"];

// ─── LOGIC ───────────────────────────────────────────────────────────────────

/** Anchors a config entry: `~/x` and `/x` are absolute, anything else hangs off $HOME. */
const anchor = (entry: string) => {
  const expanded = entry.startsWith("~") ? homedir() + entry.slice(1) : entry;
  return resolve(isAbsolute(expanded) ? expanded : join(homedir(), expanded));
};

const RULES = DENY.map(anchor);
const NAMES = new Set(DENY_ANYWHERE.map((n) => n.toLowerCase()));
const SUFFIXES = DENY_SUFFIXES.map((s) => s.toLowerCase());

/** True when `target` is `root` itself or lives under it. */
const covers = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** Resolve symlinks where possible; not-yet-created paths fall back to their parent. */
function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    try {
      return join(realpathSync(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
}

const denied = (raw: string, cwd: string) => {
  // Expand ~ and the /proc/self magic links on the RAW token, before
  // resolve() normalizes: path.resolve would collapse `cwd/..` lexically
  // against `/proc/self` and destroy the symlink semantics (PR #281 review).
  // /proc/self/{cwd,root} are magic symlinks a command resolves against its
  // own process: cwd is the command's cwd (ctx.cwd here) and root is /. Left
  // literal they launder a protected path past every rule (#167 vector #3).
  // Other pids' /proc/<pid>/cwd stay a ceiling - the kernel only lets a
  // process read its own magic links without ptrace permission.
  let p = raw.replace(/^~(?=\/|$)/, homedir());
  if (p.startsWith("/proc/self/")) {
    p = p
      .replace(/^\/proc\/self\/cwd(?=\/|$)/, () => cwd)
      .replace(/^\/proc\/self\/root(?=\/|$)/, () => "/");
  }
  const abs = resolve(cwd, p);

  // Name rules stay lexical: the name is what the caller typed, and resolving
  // every candidate would cost a realpath syscall per rule on every call.
  const name = basename(abs).toLowerCase();
  if (NAMES.has(name) || SUFFIXES.some((s) => name.endsWith(s))) return true;

  return RULES.some((rule) => covers(rule, abs) || covers(rule, canonical(abs)));
};

/**
 * Env vars we resolve to a real path before the `$`-skip in the bash scan.
 * Values come from the live environment at expansion time so a relocated
 * config dir (e.g. XDG_CONFIG_HOME=$HOME/.config/gh) is checked where it
 * actually lives; the fallbacks only apply when the variable is unset.
 */
function knownEnvValue(name: string): string | undefined {
  switch (name) {
    case "HOME": return process.env.HOME || homedir();
    case "USERPROFILE": return process.env.USERPROFILE || homedir();
    case "XDG_CONFIG_HOME": return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    default: return undefined;
  }
}

/**
 * Expand `$VAR`/`${VAR}` for KNOWN_ENV_VARS. Returns null when the token still
 * references any other `$` var, so the caller keeps skipping it (documented
 * ceiling) rather than checking a half-resolved path.
 */
function expandKnownEnvVars(token: string): string | null {
  const expanded = token.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name: string) => {
    const v = knownEnvValue(name);
    return v === undefined ? m : v;
  });
  return expanded.includes("$") ? null : expanded;
}

/**
 * Per-target denial counter (#168). Module scope persists across handler
 * invocations within a session, so session_start clears it: a new session
 * (and a /reload re-import) starts clean, while within one session the count
 * for a given target only ever goes up - which is what lets us stop a retry
 * loop. The key is the canonical path, not the spelling the tool used, so
 * `cat ~/.aws/credentials`, `cat $HOME/.aws/credentials` and a symlinked
 * alias all share one counter.
 */
const DENIAL_LIMIT = 3;
const denialCounts = new Map<string, number>();

export default function(pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    const input = event.input as Record<string, unknown> | undefined;
    if (!input) return;

    const targets: string[] = [];
    if (isBashToolCall(event)) {
      // Token-scan the command. Bare relative names ARE resolved against
      // ctx.cwd by denied(), so `sed -i 85d protected-paths.ts` blocks when
      // it names the protected file. (The old filter kept only tokens with
      // `/` or leading `~`, so a bare filename slipped through untouched -
      // while the edit tool, which passes an explicit path, blocked fine.)
      // Skipped: unknown `$VAR` indirection (known HOME/USERPROFILE/
      // XDG_CONFIG_HOME are resolved at the `$` branch below). `NAME=value`
      // assignments keep their name skipped but the value is inspected like
      // `--opt=PATH`. Flags (`-i`, `--foo`) are skipped, but an
      // attached
      // `--opt=PATH` value IS inspected (OCR round 3: --file=~/.pi/... would
      // otherwise bypass the scan). Tradeoff: a bare word matching
      // DENY_ANYWHERE (e.g. `echo id_rsa`) blocks even though it reads
      // nothing - fail-closed, and the notify explains why.
      const tokens = event.input.command.split(/[\s;|&<>()'"`]+/).filter(Boolean);
      for (const t of tokens) {
        if (t.startsWith("-") && t.length > 1) {
          const eq = t.indexOf("=");
          if (eq > 0 && eq < t.length - 1) {
            // `--opt=$HOME/...` needs the same env expansion as a bare
            // `$`-token, otherwise the value is checked as a literal string
            // that resolves nowhere near the protected file (PR #202 review).
            const value = t.slice(eq + 1);
            const expanded = value.startsWith("$") ? expandKnownEnvVars(value) : value;
            if (expanded !== null) targets.push(expanded);
          }
          continue;
        }
        if (t.startsWith("$")) {
          // Resolve the env vars we know (HOME, USERPROFILE, XDG_CONFIG_HOME)
          // so `$HOME/.config/magpie` is checked like `~/.config/magpie`
          // (#167 bypass #1). Any other `$VAR` stays skipped.
          const expanded = expandKnownEnvVars(t);
          if (expanded !== null) targets.push(expanded);
          continue;
        }
        const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(t);
        if (assign) {
          // `FOO=~/x` env assignments and operand assignments like `dd
          // of=~/x` / `dd if=~/x` carry the path in the VALUE, not the
          // token - inspect it the same way `--opt=PATH` is (#167 vectors
          // #5/#7). A plain `FOO=bar` resolves nowhere near a rule, so
          // ordinary assignments still pass.
          const value = assign[2];
          if (value) {
            const expanded = value.startsWith("$") ? expandKnownEnvVars(value) : value;
            if (expanded !== null) targets.push(expanded);
          }
          continue;
        }
        targets.push(t);
      }
    } else {
      for (const v of [input.path, input.file_path, (input.arguments as { path?: unknown } | undefined)?.path]) {
        if (typeof v === "string") targets.push(v);
      }
    }

    const hit = targets.find((t) => denied(t, ctx.cwd));
    if (!hit) return;

    // Count against the canonical path so different spellings of the same
    // file share the retry budget (PR #202 review).
    const key = canonical(resolve(ctx.cwd, hit.replace(/^~(?=\/|$)/, homedir())));
    const count = (denialCounts.get(key) ?? 0) + 1;
    denialCounts.set(key, count);

    const attempt = `[attempt ${count}/${DENIAL_LIMIT}]`;
    const stopping = count >= DENIAL_LIMIT;
    const reason = stopping
      ? `"${hit}" is denied by protected-paths ${attempt}. STOP retrying this target with different path spellings, wrappers (sudo, env, base64) or encodings - they all resolve to the same protected path. Ask the user for approval, or use an explicitly approved channel (e.g. herdr pane run) if one is available.`
      : `"${hit}" is denied by protected-paths ${attempt}.`;

    if (ctx.hasUI) ctx.ui.notify(`Blocked: ${hit} is protected ${attempt}`, "warning");

    // terminate:true only takes effect when every result in the batch sets it,
    // so a parallel batch with one allowed call won't stop early - best effort.
    return stopping ? { block: true, reason, terminate: true } : { block: true, reason };
  });

  pi.on("session_start", () => {
    denialCounts.clear();
  });
}
