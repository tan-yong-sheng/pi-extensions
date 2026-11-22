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
 * Bash glob expansion (`cat *.ts`), `$VAR` indirection, and `eval` strings also
 * still get through, and a bare directory token is never blocked (blocking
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
  const abs = resolve(cwd, raw.replace(/^~(?=\/|$)/, homedir()));

  // Name rules stay lexical: the name is what the caller typed, and resolving
  // every candidate would cost a realpath syscall per rule on every call.
  const name = basename(abs).toLowerCase();
  if (NAMES.has(name) || SUFFIXES.some((s) => name.endsWith(s))) return true;

  return RULES.some((rule) => covers(rule, abs) || covers(rule, canonical(abs)));
};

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
      // Skipped: `$VAR` indirection and `NAME=value` assignments - neither
      // can name a path. Flags (`-i`, `--foo`) are skipped, but an attached
      // `--opt=PATH` value IS inspected (OCR round 3: --file=~/.pi/... would
      // otherwise bypass the scan). Tradeoff: a bare word matching
      // DENY_ANYWHERE (e.g. `echo id_rsa`) blocks even though it reads
      // nothing - fail-closed, and the notify explains why.
      const tokens = event.input.command.split(/[\s;|&<>()'"`]+/).filter(Boolean);
      for (const t of tokens) {
        if (t.startsWith("-") && t.length > 1) {
          const eq = t.indexOf("=");
          if (eq > 0 && eq < t.length - 1) targets.push(t.slice(eq + 1));
          continue;
        }
        if (t.startsWith("$")) continue;
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
        targets.push(t);
      }
    } else {
      for (const v of [input.path, input.file_path, (input.arguments as { path?: unknown } | undefined)?.path]) {
        if (typeof v === "string") targets.push(v);
      }
    }

    const hit = targets.find((t) => denied(t, ctx.cwd));
    if (!hit) return;

    if (ctx.hasUI) ctx.ui.notify(`Blocked: ${hit} is protected`, "warning");
    return { block: true, reason: `"${hit}" is denied by protected-paths` };
  });
}
