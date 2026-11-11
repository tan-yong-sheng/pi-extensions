#!/usr/bin/env bash
# Exports this machine's per-agent model/effort settings (profiles.json)
# into agents-setup.sh — replayed on each VM by ship-to-vms.sh.
#
# Model refs are remapped to the remote-magpie 'hub' provider:
#   group/X, magpie/group/X   -> hub/group/X
#   magpie/<p>/<m>            -> hub/<p>/<m>
#   <p>/<m>                   -> hub/<p>/<m>
#
# Every remapped model is validated against the LIVE Magpie catalog before it
# is written. A model the catalog does not know is a hard error: it cannot
# exist on a remote, and emitting it would deploy a config that points at a
# model the gateway rejects. Models that belong to a host-local provider (one
# Magpie does not serve, e.g. a provider defined only in an agent's own rc
# file) are rejected for the same reason.
#
# Non-model values (auto, default, none, efforts, toggles) pass through.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="$DIR/agents-setup.sh"
PROFILES="${PROFILES:-$HOME/.config/magpie/profiles.json}"
HUB="${HUB_PROVIDER:-hub}"
PROFILE="${PROFILE:-coding}"
export PATH="$HOME/.local/bin:$PATH"

[ -f "$PROFILES" ] || { echo "ERROR: $PROFILES not found"; exit 1; }

# The live catalog is the source of truth for which models a remote can use.
CATALOG="$(mktemp)"
trap 'rm -f "$CATALOG"' EXIT
# Accept IDs at column 1 as well as indented table output: the column layout
# is a magpie version detail, and a catalog parsed as empty aborts the export.
magpie models 2>/dev/null \
  | grep -oE '^[[:space:]]*[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.:/-]+' \
  | sed 's/^[[:space:]]*//' \
  | sort -u > "$CATALOG"

if [ ! -s "$CATALOG" ]; then
  echo "ERROR: could not read the live Magpie catalog via 'magpie models'." >&2
  echo "       Refusing to export an unvalidated agents-setup.sh." >&2
  exit 1
fi
echo "==> live catalog: $(wc -l < "$CATALOG") models"

python3 - "$PROFILES" "$OUT" "$HUB" "$PROFILE" "$CATALOG" <<'PY'
import json, sys, re, shlex

src, out, hub, profile, catalog_path = sys.argv[1:6]
catalog = set(open(catalog_path).read().split())


def comment_safe(s):
    """Make a value safe to embed in a generated shell comment.

    src/profile come from the operator and from profiles.json; a newline in
    either would end the comment and turn the remainder into executable code
    when agents-setup.sh is replayed. Applied only at write time: the original
    values are still needed to open the files above.
    """
    return re.sub(r'[\x00-\x1f\x7f]', ' ', str(s))

d = json.load(open(src))
fields = d.get(profile)
if fields is None:
    # single-profile file or unknown name: use the first/only profile
    fields = next(iter(d.values())) if d else {}
    profile = next(iter(d.keys()), profile) if d else profile

MODEL_FIELDS = re.compile(r'(^|\.)(model|subagent_model|small|large|.*_model)$')
SKIP_FIELDS = {'login', 'statusline', 'memories', 'provider', 'seenSkills'}
# Provider prefixes that exist only on the host (agent-local proxies). Stripped
# before catalog validation so cliproxyapi/agnes/x resolves as agnes/x.
HOST_LOCAL_PREFIXES = ('cliproxyapi/',)
# Values that are agent preferences, not model references.
PASSTHROUGH = {'', 'auto', 'default', 'none', 'off', 'on', 'true', 'false'}


def _tokens(s):
    return set(re.split(r'[^a-z0-9]+', s.lower())) - {'', 'v', 'model', 'models'}


def suggest(missing, catalog, limit=5):
    """Rank catalog ids by similarity to a missing model id.

    Handles the common renames: a token reordering
    ("group/group-coding-router" -> "group/router-coding") and a provider
    swap ("cliproxyapi/agnes/x" -> "agnes/x").
    """
    want = _tokens(missing)
    scored = []
    for cand in catalog:
        got = _tokens(cand)
        if not got:
            continue
        overlap = len(want & got)
        if not overlap:
            continue
        # Prefer sharing the leaf (the model name) over sharing the provider.
        leaf_want = missing.split('/')[-1]
        leaf_bonus = 2 if leaf_want == cand.split('/')[-1] else 0
        scored.append((-(overlap + leaf_bonus), len(cand), cand))
    scored.sort()
    return [c for _, _, c in scored[:limit]]


def remap(field, val):
    """Return (model_ref, problem). model_ref is None when the field is skipped."""
    if not isinstance(val, str) or not val:
        return None, None
    if field in SKIP_FIELDS:
        return None, None
    is_model = bool(MODEL_FIELDS.search(field)) or field.endswith('model')
    if val in PASSTHROUGH:
        return (val, None) if is_model else (val, None)
    if not is_model:
        return val, None

    # Strip the local gateway prefix; the rest must be a catalog model id.
    v = val
    if v.startswith('magpie/'):
        v = v[len('magpie/'):]
    if v.startswith(hub + '/'):
        v = v[len(hub) + 1:]
    # Host-local provider prefixes name a provider that only exists on this
    # machine (e.g. cliproxyapi is Crush's localhost:8317 proxy). The hub
    # serves the same upstream model without that prefix, so strip it and let
    # the catalog check below validate the remainder.
    for prefix in HOST_LOCAL_PREFIXES:
        if v.startswith(prefix):
            v = v[len(prefix):]
            break
    if '/' not in v:
        # A bare model name has no provider; the agent resolves it locally.
        return val, None

    if v not in catalog:
        # Offer the closest known ids so the operator can fix the profile.
        problem = f"model {v!r} is not in the live Magpie catalog"
        suggestions = suggest(v, catalog)
        if suggestions:
            problem += "\n           did you mean: " + ", ".join(suggestions)
        else:
            provider = v.split('/', 1)[0]
            if not any(c.startswith(provider + '/') for c in catalog):
                problem += (
                    f"\n           provider {provider!r} is host-local and not "
                    f"served by the hub"
                )
        return None, problem
    return f'{hub}/{v}', None


def cmd(*parts):
    """Render one generated command with every argument shell-quoted.

    Field names and values come from profiles.json; emitting them raw would let
    a crafted key or value execute on every target during replay.
    """
    return ' '.join(shlex.quote(p) for p in parts)


cmds = []
problems = []
# Agent sub-profile assignments (e.g. hermes "profile:qa-tester") are not model
# slots. Magpie build 0.1.3430 removed the field, so a remote may reject them
# with 'has no field "profile:x"'. That is a version difference, not a broken
# routing model: these are tracked separately and do not fail the replay.
subprofile_cmds = []
for key, val in sorted(fields.items()):
    if '.' not in key or val in ('', None):
        continue
    agent, field = key.split('.', 1)
    if not agent or not field:
        continue
    if field in SKIP_FIELDS:
        # t3code.provider=magpie is a routing choice the fleet replicates.
        # Other provider fields (e.g. gemini.provider=custom) name provider
        # configs that only exist on the host, so they stay skipped.
        if field == 'provider' and agent == 't3code' and val == 'magpie':
            cmds.append(cmd('magpie', agent, field, val))
        continue
    ref, problem = remap(field, val)
    if problem:
        problems.append((key, val, problem))
        continue
    if ref is None:
        continue
    if field.startswith('profile:'):
        subprofile_cmds.append(cmd('magpie', agent, field, ref))
    elif field == 'model':
        cmds.append(cmd('magpie', agent, ref))
    else:
        cmds.append(cmd('magpie', agent, field, ref))

if problems:
    print(f"ERROR: {len(problems)} setting(s) reference models that a remote "
          f"cannot resolve:", file=sys.stderr)
    for key, val, problem in problems:
        print(f"  {key} = {val!r}\n           {problem}", file=sys.stderr)
    print(
        "\nThe exported profile is stale or references a host-local provider.\n"
        "Refresh it from live agent state, then re-run this export:\n"
        "  magpie save <new-profile>   # snapshot the CURRENT agent settings\n"
        "  PROFILE=<new-profile> ./agents-export.sh",
        file=sys.stderr,
    )
    sys.exit(1)

with open(out, 'w') as f:
    f.write('#!/usr/bin/env bash\n')
    f.write('# Generated by agents-export.sh — agent model/effort settings replayed on each VM.\n')
    f.write('#\n')
    f.write('# Every model below was validated against the live Magpie catalog at export\n')
    f.write('# time and is reachable through the hub provider on a remote.\n')
    f.write('#\n')
    f.write('# A failing magpie command is reported and aborts the replay: a silently\n')
    f.write('# skipped setting leaves the remote pointing at a model the gateway rejects.\n')
    f.write('#\n')
    f.write('# Agent sub-profile assignments are applied best-effort: a newer magpie may\n')
    f.write('# not have the field, which is a version difference and not a routing fault.\n')
    f.write('set -uo pipefail\n')
    f.write('export PATH="$HOME/.local/bin:$PATH"\n')
    f.write(f'# {len(cmds) + len(subprofile_cmds)} agent settings from {comment_safe(src)} (profile: {comment_safe(profile)})\n')
    f.write('\n')
    f.write('fail=0\n')
    for c in cmds:
        q = shlex.quote(c)
        f.write(f"{c} || {{ printf 'ERROR: failed to apply: %s\\n' {q} >&2; fail=1; }}\n")
    f.write('\n')
    f.write('# Sub-profile assignments: tolerate an unsupported field, report the rest.\n')
    f.write('skip=0\n')
    subprofile_tmpl = (
        'out=$({c} 2>&1) || {{ '
        'case "$out" in *"has no field"*) '
        "printf 'SKIP: %s (field not supported by this magpie build)\\n' {q} >&2; "
        'skip=$((skip+1));; '
        "*) printf 'ERROR: failed to apply: %s\\n' {q} >&2; fail=1;; esac; }}\n"
    )
    for c in subprofile_cmds:
        f.write(subprofile_tmpl.format(c=c, q=shlex.quote(c)))
    f.write('\n')
    f.write('if [ "$fail" -ne 0 ]; then\n')
    f.write('  echo "ERROR: one or more agent settings could not be applied." >&2\n')
    f.write('  exit 1\n')
    f.write('fi\n')
    f.write('if [ "$skip" -gt 0 ]; then\n')
    f.write('  echo "NOTE: $skip sub-profile assignment(s) skipped (unsupported field)." >&2\n')
    f.write('fi\n')

print(f'wrote {out}: {len(cmds)} settings (all models validated)'
      + (f', {len(subprofile_cmds)} sub-profile assignments' if subprofile_cmds else ''))
PY
chmod +x "$OUT"
echo "==> preview:"; grep -v '^#' "$OUT" | head -30
