// magpie plugin: skill-drafter
//
// Gives every agent on this machine (Claude Code, Codex, Gemini CLI, Cursor, ...)
// the same skill-draft tools the Pi extension provides:
//   skill_drafter_skill_draft  — save a reusable procedure as a reviewable draft
//   skill_drafter_skill_drafts — list drafts waiting for review
//
// There is deliberately NO promote tool. Promotion moves a draft into the live
// skills directory, where its text becomes instructions every future agent
// session loads; that must stay a human decision (`/skill-promote` in Pi). An
// agent that can draft and promote in one turn turns any untrusted page it read
// into a persistent, cross-session instruction.
//
// Drafts live in <root>/.drafts/, a dot-directory that skill loaders skip, so a
// draft is inert until a human promotes it.
//
// Install:  magpie plugin add /path/to/pi-extensions/magpie-plugins/skill-drafter
// Root:     SKILL_DRAFTER_ROOT (or PI_SKILL_DRAFTER_ROOT) env var, default
//           ~/tan-yong-sheng/skills — the same two names the Pi side reads, so
//           both sides always see the same drafts.
// Shared logic: ../../extensions/lib/skill-draft.ts (Bun resolves the .ts import).

import { createServer } from "node:http";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { draftsDir, listDrafts, realpathDeep, skillsRoot, validateName, writeDraft } from "../../extensions/lib/skill-draft.ts";

function root() {
	return process.env.SKILL_DRAFTER_ROOT ?? process.env.PI_SKILL_DRAFTER_ROOT ?? skillsRoot(homedir());
}

function ok(text) {
	return text;
}

function fail(err) {
	return `error: ${err instanceof Error ? err.message : String(err)}`;
}

// --- local read-only page service -------------------------------------------
//
// The magpie page (page/index.html) cannot fetch anything — the plugin iframe's
// CSP is `connect-src 'none'`. The documented pattern (magpie's own page-chat
// plugin) is to navigate the frame to a local service the plugin's host part
// runs. This server is that service: it serves the draft browser at /app/ and
// two read-only JSON endpoints under /api/. It never writes, and it refuses
// cross-site browser requests so a random website cannot read the drafts.
//
// The port must match `magpie.page.service.port` in package.json. If the port
// is taken (another magpie host already serving this plugin), the tools keep
// working and the page shows its retry screen.

const PAGE_PORT = 48371;
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

function send(res, status, type, body) {
	res.writeHead(status, {
		"content-type": type,
		"cache-control": "no-store",
		// The page runs sandboxed, so it has an opaque origin and every fetch
		// it makes is cross-origin: the browser demands
		// Access-Control-Allow-Origin to read the answer. "null" is that
		// opaque origin. A real website sends its own origin, which does not
		// match, so it still cannot read anything.
		"access-control-allow-origin": "null",
	});
	res.end(body);
}

function json(res, status, value) {
	send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
}

function readDraft(name) {
	const err = validateName(name);
	if (err) return { error: err };
	const dir = realpathDeep(draftsDir(root()));
	const from = realpathDeep(join(dir, name));
	// Containment: the draft must resolve inside .drafts (no symlink escape).
	if (from !== dir && !from.startsWith(dir + "/") && !from.startsWith(dir + "\\")) {
		return { error: `Draft "${name}" resolves outside the drafts directory.` };
	}
	const md = join(from, "SKILL.md");
	if (!existsSync(md)) return { error: `No draft named "${name}".` };
	return { name, content: readFileSync(md, "utf8") };
}

function startPageService() {
	let served = false;
	try {
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const path = url.pathname;

			// Only GET/HEAD. Anything else is not a route we offer.
			if (req.method !== "GET" && req.method !== "HEAD") {
				json(res, 405, { error: "read-only service" });
				return;
			}

			// Cross-site browser requests are refused outright. The magpie
			// plugin frame runs sandboxed, so it has an opaque origin and
			// every request it makes carries Sec-Fetch-Site: cross-site even
			// when it asks through magpie's own proxy — so that header
			// cannot be the test. The Origin header is: a sandboxed frame
			// sends "null", a real other site sends its own origin, and a
			// navigation or a non-browser client sends none.
			const origin = req.headers.origin;
			if (origin && origin !== "null") {
				json(res, 403, { error: "cross-site request refused" });
				return;
			}

			if (path === "/" || path === "/app/" || path === "/app") {
				try {
					send(res, 200, "text/html; charset=utf-8", readFileSync(join(PLUGIN_DIR, "page", "app.html"), "utf8"));
				} catch (err) {
					send(res, 500, "text/plain; charset=utf-8", `page missing: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}

			if (path === "/api/drafts") {
				try {
					json(res, 200, { drafts: listDrafts(root()) });
				} catch (err) {
					json(res, 500, { error: err instanceof Error ? err.message : String(err) });
				}
				return;
			}

			if (path === "/api/draft") {
				const name = url.searchParams.get("name") ?? "";
				const result = readDraft(name);
				if (result.error) json(res, 404, result);
				else json(res, 200, result);
				return;
			}

			json(res, 404, { error: "not found" });
		});

		// The port can still be held by the previous host (it is being
		// replaced when magpie restarts, or when a plugin is re-added), so
		// EADDRINUSE is worth a few retries rather than a dead page.
		let tries = 0;
		server.on("error", (err) => {
			if (err.code === "EADDRINUSE" && tries < 20) {
				tries += 1;
				setTimeout(() => server.listen(PAGE_PORT, "127.0.0.1"), 250);
				return;
			}
			// EADDRINUSE etc.: the page's retry screen keeps trying; tools unaffected.
			console.error(`[skill-drafter] page service not started: ${err.message}`);
		});

		server.listen(PAGE_PORT, "127.0.0.1", () => {
			served = true;
			console.error(`[skill-drafter] page service on http://127.0.0.1:${PAGE_PORT}/app/`);
		});
	} catch (err) {
		console.error(`[skill-drafter] page service failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	return served;
}

startPageService();

export const SkillDrafter = async () => ({
	tool: {
		skill_draft: {
			description:
				"Save a reusable procedure as a skill DRAFT (not a live skill). Use when you worked out " +
				"how to do something non-obvious that will recur: a fix, a migration, a tool quirk, a " +
				"verification recipe. A human reviews drafts and promotes the good ones. Do NOT use for " +
				"facts or preferences — those belong in memory, not skills.",
			args: {
				name: { type: "string", description: "Skill name: lowercase letters, digits, single hyphens, max 64 chars." },
				description: { type: "string", description: "One sentence, max 1024 chars: when to use this skill." },
				body: { type: "string", description: "Markdown body: ## Steps, ## Pitfalls, ## Verification." },
			},
			async execute(args) {
				try {
					const path = writeDraft(root(), {
						name: args.name,
						description: args.description,
						body: args.body,
					});
					return ok(`Draft saved to ${path}. It stays inert until a human promotes it (in Pi: /skill-promote ${args.name}).`);
				} catch (err) {
					return fail(err);
				}
			},
		},
		skill_drafts: {
			description: "List skill drafts waiting for human review.",
			args: {},
			async execute() {
				try {
					const drafts = listDrafts(root());
					if (drafts.length === 0) return ok("No drafts.");
					return ok(drafts.map((d) => `${d.name} — ${d.description} (${d.modified})`).join("\n"));
				} catch (err) {
					return fail(err);
				}
			},
		},
	},
});
