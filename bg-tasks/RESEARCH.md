# `/list-agents` — implementation research (Claude Code native binary v2.1.289)

> Provenance: reverse-engineered 2026-10-09 from the `claude` 2.1.289 ELF
> (`// @bun @bytecode` chunk extraction) in a scratch session. Sources of truth
> were the extracted `claude-js/` chunks, **not** the local checkout — the
> `claude-js/` tree and versioned ELFs under `claude-folder/` were not
> committed here, only the cited chunk symbols. Status: research only, no
> build proposed; re-enter via `/grill-with-docs` + `/to-spec` when a
> `bg-tasks` peer-listing feature is scoped (see `plan.md` status index).

Source of truth: `claude` ELF (Bun single-file executable, ~246 MB). The app's JS
is embedded as readable chunks in `.rodata` (marker `// @bun @bytecode`). All ~1,340
embedded chunks were extracted to `claude-js/` (~41 MB) for direct analysis.
Evidence below cites extracted chunk files; bunfs chunk names (e.g.
`chunk-aqzqatrs.js`) are the runtime names mapped to those files by the embedded
module table.

## TL;DR

`/list-agents` (alias `/peers`) is **not a React terminal overlay / dedicated
screen**. It is a built-in **text command** (`type:"local"`): `call()` gathers peer
sessions in parallel from four sources, formats a plain-text listing, and returns
`{type:"text", value}` which the TUI renders as an ordinary transcript line. There
is no `PeersOverlay`/`AgentsOverlay` component anywhere in the bundle. (The
`/agents` command is explicitly `removed`/hidden and just posts a text hint.)

## 1. Command registration

`claude-js/chunk_1112_d3aaac5.js` (whole file is the lazy chunk, target of
`import("/$bunfs/root/chunk-aqzqatrs.js")` in the registry):

```js
var s = {
  type: "local",
  name: "list-agents",
  aliases: ["peers"],
  description: "List subagents, teammates, and other Claude sessions you can message",
  supportsNonInteractive: true,
  isEnabled: () => ci(),
  load: () => import("/$bunfs/root/chunk-aqzqatrs.js")
};
```

Registry (command object with `type/description/isHidden/load`) lives in
`claude-js/chunk_369_c5e2d74.js` (~580 KB, all built-in commands). The name→kind
alias map (which classifies `list-agents` as an "agent" command) is in
`claude-js/chunk_42_beb63ad.js`:

```js
{"__remote-workflow":"agent","workflow-launch-exec":"agent",...,"list-agents":"agent","loops":"agent","tasks":"agent",...}
```

### The `isEnabled` gate

`claude-js/chunk_262_c545c99.js`:

```js
function ci(){
  let e = a.CLAUDE_CODE_HARBOR_KITE;            // env override
  if (e !== undefined) return Le(e);
  if (O()==="windows" && !A("tengu_harbor_kite_win", true)) return false;
  return A("tengu_harbor_kite", true);          // feature flag, default-on
}
```

When off, the command is disabled and the peer-messaging feature string
`hjt = "Cross-session messaging is not available in this session."` is available
to callers.

## 2. `call()` — the orchestrator

`claude-js/chunk_1737_df2f305.js` (exports `export{u as call}`, i.e. it *is*
`chunk-aqzqatrs.js`):

```js
var u = async (d, s) => {
  let [
    { peers: a, bridgeWalkFailed: e, cloudListFailed: l, localListFailed: r,
      ownEndpointShadowed: i, messagingDisabled: o, listTruncated: t },
    m
  ] = await Promise.all([
    DSr(s.session, undefined, s.credentials),   // listAllPeers
    LSr(s, qR(s))                                // buildSubagentExtras
  ]);
  return {
    type: "text",
    value: NSr(a, m, {                           // formatForUser
      bridgeWalkFailed: e, cloudListFailed: l, localListFailed: r,
      ownEndpointShadowed: i, messagingDisabled: o, listTruncated: t,
      omitDirectories: Vo(s.session)
    })
  };
};
```

Clean re-exports confirming symbol names: `claude-js/chunk_2060_e488d48.js`

```js
export { LSr as buildSubagentExtras, Wds as formatForModel,
         NSr as formatForUser, DSr as listAllPeers };
```

## 3. `listAllPeers` (`DSr`) — four peer sources, parallel

`claude-js/chunk_1736_df2bec8.js` (one 13 KB chunk contains all four
`DSr/LSr/Wds/NSr` plus the helpers).

```js
async function DSr(e /*session*/, n, o /*credentials*/) {
  let s = ci();                                  // messaging gate
  if (s) await X9e({ refresh: true, credentials: o });  // refresh bridge state
  // three fetches in parallel:
  //   u = PWr()                  — local UDS session index (on this machine)
  //   l = _gn(e, o)              — cloud "bridge population" rows
  //   i = jBe(e, o)             — account/Remote-Control session walk
  //   g = K3() ? xWr() : ...     — DID peer source (behind a second gate)
  let f = u.map(r => ({ transport: "uds",  address: `uds:${r.sock}`, session: r }));
  for (let r of i.sessions) if (notMine(r.id)) f.push({ transport: "cloud", address: undefined, session: r });
  let a = Ejr(l.rows, u, i.sessions);            // dedupe local vs cloud vs bridge
  for (let r of a) f.push({ transport: "bridge", address: `bridge:${r.id}`, session: r });
  for (let r of g.peers) f.push({ transport: "did", address: r.did, session: r });
  return {
    peers: f,
    bridgeWalkFailed: ..., cloudListFailed: ..., localListFailed: h,
    ownEndpointShadowed: m, messagingDisabled: !s,
    listTruncated: i.truncated === true || l.truncated === true
  };
}
```

Per-source mechanics (inferred + observed):

| source | function | file | notes |
|---|---|---|---|
| `uds` (local) | `PWr()` | `chunk_1079_d32a63a.js` | reads a local session index (rows carry a UDS `sock` path + `pid`), probes each endpoint (`alive` / `gone` / `recycled`), **cleans up stale index rows** for dead pids, excludes own socket, excludes parked jobs |
| `cloud` | `_gn()` | `chunk_344_c5d1ba6.js` | `listBridgePeerSessions` with in-flight dedupe keyed by credential identity, page-budget truncation, `[bridge:population]` logging |
| `bridge` | `jBe()` | `chunk_344_c5d1ba6.js` | `walkCcrSessionList` (Remote Control / account list), gated by `hasCloudPeerAccess()`; warm cache + in-flight promise with **timeout that discloses** ("not ready within P ms — not searched this call, disclosing"); `CLAUDE_CODE_REMOTE` special-case |
| `did` | `K3()` → `xWr()` | not yet traced | returns `{peers, warnings}`; rows carry a `did` address; formatForUser prints them empty (case "did": return "") |

## 4. `buildSubagentExtras` (`LSr`)

```js
async function LSr(e /*ctx*/, n /*isSubagent*/) {
  let o = e.getAppState();
  let s = Da(o.teamContext);
  return {
    appState: o,
    teamFile: s ? await xy(s, e.storageV5) : null,   // team roster from storage v5
    callerTeammateId: ...,                            // teammate id only when agent===teammate
    self: U(n)   // {name, token:`name [ref]`, socketToken, sock, callerIsSubagent, nameIsUserChosen}
  };
}
```

- `U()` builds the **self descriptor**: session name + bracket ref token
  (`name [ref]`, `token` vs `socketToken` chosen by `JXo(...)`), used so other
  sessions can address this one.
- `F(appState)` extracts **subagents**: `tasks` of type `local_agent` (except
  main-session), with names resolved via `agentNameRegistry`, filtered to team
  names where relevant.
- `M(appState, teamFile, callerTeammateId)` extracts **teammates**:
  `teamContext.teammates` (backends `tmux pane` / `in-process` / `leader`,
  status from in-process tasks) + team-file roster members; computes
  `nameShadowed` ∈ `unreachable` | `bare-only` — a teammate name that collides
  with a subagent name registered in this session.

## 5. `formatForUser` (`NSr`) — the actual "listing"

Section order and exact behavior:

1. `Subagents (N):` rows — `[status] · name · agentType · started X ago`
2. `Teammates (N):` rows — `[status|backend] · name · agentType · joined/started
   X ago` + name-shadow warnings:
   - `· name held by a subagent here` (unreachable)
   - `· exact name only (a subagent holds a variant)` (bare-only)
   - capped at `G=100` rows, `(… N more not shown)`
3. `Other Claude sessions (N):` (`Q`) — one row per peer, format per transport:
   - `uds`: `[status] · name · dir · started X ago` (+ `· Claude Desktop session`)
   - `cloud`: `[offline|waiting on a human|status] · title · cloud/cloud session`
     (+ `not reachable from this cloud session`, `· <peer-msg-refused>`)
   - `bridge`: `[status] · title · <origin>`
   - `did`: (empty — not printed in user format)
   - capped at `N=100` bridge rows
   - relative time via `Qt(ms, {mostSignificantOnly:true})`
4. **Failure disclosures** (never silent):
   - `(cloud session list could not be fetched just now — cloud sessions are
     missing from this listing; try /list-agents again shortly)`
   - `(the session list on this machine could not be read just now — …)`
   - `(the Remote Control session list for your account did not complete just
     now — …)`
   - `(session list too long to fetch completely — sessions beyond the first
     pages are missing from this listing)`
5. **Self line**: `This session: name [ref]` (main session) or
   `This process's main session: ...` when called from inside a subagent
   (`callerIsSubagent`).
6. **Privacy mode** (`omitDirectories`, `Vo(session)`): auto-chosen session
   names/directories are withheld on certain connections →
   `(session names and directories not chosen by a human are withheld on this
   connection — /rename a session on its own machine to give it an addressable name here)`
7. **Messaging disabled** (`messagingDisabled`): section
   `Cross-session messaging is switched off in this session right now — no
   sessions were listed, and this session is not reachable by name until it is
   switched back on.` is unshifted (or is the entire output when nothing else).
8. **Empty state**: `No subagents, teammates or other Claude sessions — no
   other session is running on this machine right now; peer messaging itself is
   available.`

`formatForModel` (`Wds`) is a parallel, richer variant for model context: it
builds name candidates via `cz(appState, {teamFile, sessions, cloud, bridge})`
(each candidate `kind\x00id`-keyed, rendered with `h9()` name + ref) and uses
`self`-aware "This session is X — the name other sessions use to message it"
intro text.

## 6. Design patterns worth reusing (if you're implementing your own)

- **Parallel fetch + per-source failure flags.** `Promise.all` over local /
  cloud / bridge fetchers; each source degrades independently; the formatter
  receives boolean flags and **discloses** what is missing instead of
  conflating "none found" with "fetch failed". Retry-by-re-invocation is the
  recovery story ("try /list-agents again shortly").
- **In-flight dedupe + identity-keyed cache** for remote fetches; timeouts
  *discard and disclose* rather than silently returning stale/partial data.
- **Endpoint liveness probing** (`gone` / `recycled` / alive) with stale index
  cleanup — cheap self-maintenance of the local registry.
- **Name-collision detection** (subagent vs teammate name shadowing,
  `unreachable` vs `bare-only`) instead of assuming unique names.
- **Lazy chunk import** for the command body; env-variable override over the
  feature flag (`CLAUDE_CODE_HARBOR_KITE` over `tengu_harbor_kite`).
- **Dual formatters** — `formatForUser` (compact, sections, disclosures) vs
  `formatForModel` (enriched with addressable `[ref]` tokens).

## 7. Unknowns / not traced (bounded negatives)

- `K3()` / `xWr()` DID peer source — inferred to be an addressable-identity
  ("DID") registry; not traced into `chunk-*` owners.
- `qR(ctx)` in `call()` — inferred "is this process a subagent" boolean (feeds
  `callerIsSubagent`), not confirmed.
- On-disk location of the local session index (`N()` in chunk_1079) — not
  traced to a filesystem path.
- Cloud/bridge HTTP endpoints (`chunk-v1zcahs4.js`, `chunk-eqrjy5g8.js`,
  `chunk-4b5g9pv5.js`) — not inspected; only the wrapper behavior was.
- How the TUI renders `type:"text"` command results (standard transcript
  result line) — assumed from the command framework, not verified in the
  React layer.

## 8. Version diff (available, not done)

`claude-folder/claude/versions/` holds 2.1.287 / 2.1.288 / 2.1.289 ELFs.
Re-running the extraction (`// @bun @bytecode` span walk) on the other versions
and diffing the `listAllPeers`/formatter chunks would show feature deltas.

## Reproduction steps (how this analysis was done)

```bash
# 1. locate embedded JS chunks (marker + NUL-terminated spans)
python3 -c "..."  # see /home/tys203831/Documents/Coding/test — walk the binary
# 2. extract every '// @bun @bytecode' span → claude-js/chunk_*.js
# 3. grep the extracted tree:
grep -rn 'name:"list-agents"' claude-js/          # registration chunk
grep -rn 'export{u as call}' claude-js/           # call entry (chunk_1737)
grep -rn 'DSr as listAllPeers' claude-js/         # re-export names (chunk_2060)
```
