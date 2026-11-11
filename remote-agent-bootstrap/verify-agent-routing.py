#!/usr/bin/env python3
"""Verify that agent routing profiles on this machine match the hub.

Reads the expected (agent -> model) pairs from agents-setup.sh and checks each
agent's own config file for the selected model. Prints one line per agent:

    [ok]      claude  hub/group/router-coding
    [ok]      dsh     hub/group/router-coding  (CLI not installed; config verified)
    [missing] crush   expected hub/agnes/agnes-2.5-flash - no config file

When a catalog is available (the hub's model list), each expected model is also
checked for RESOLVABILITY. A config that points at a model the gateway rejects
is reported as [unresolvable] even though the setting was written correctly:
a renamed or host-local model id is written without error but fails at call
time, so it must not be reported as ok.

Exit code is always 0: a missing agent is a warning, never a deploy blocker.

The selected model is read from the agent's own top-level setting, NOT by
searching the file for the model string - agent config files also embed the
full provider model catalog, so a substring search matches every model.
"""

import json
import os
import re
import sys

def _crush_model(c, field="model"):
    """Read a Crush model selection from Magpie's stash, not crush.json.

    Crush keeps its model choice in Magpie's own store: `crush.reconnect` is a
    JSON string whose `magpie` object holds the routed fields. `crush.json`
    only carries providers/hooks and never the selection, so reading it always
    reports "no model setting" even when the routing is correct.
    """
    raw = c.get("crush.reconnect")
    if not raw:
        return None
    try:
        inner = json.loads(raw)
    except (ValueError, TypeError):
        return None
    magpie = inner.get("magpie") or {}
    return magpie.get(field)


# agent -> (config path relative to $HOME, extractor)
# The extractor receives the parsed file content and returns the selected
# model string, or None when the agent has no model selection.
AGENTS = {
    "claude": (
        ".claude/settings.json",
        lambda c: c.get("model"),
    ),
    "codex": (
        ".codex/config.toml",
        lambda c: _toml_model(c),
    ),
    "opencode": (
        ".config/opencode/opencode.json",
        lambda c: c.get("model"),
    ),
    # Open Code Review keeps a single top-level `model` in its own config; the
    # provider prefix lives in a sibling `provider` field, so the bare id is
    # what matches() compares after hub_model_id() normalization.
    "opencodereview": (
        ".opencodereview/config.json",
        lambda c: c.get("model"),
    ),
    "pi": (
        ".pi/agent/settings.json",
        lambda c: c.get("defaultModel"),
    ),
    "dsh": (
        ".dsh/profiles/web/cordis.patch.yml",
        lambda c: _dsh_model(c),
    ),
    "hermes": (
        ".hermes/config.yaml",
        lambda c: _hermes_model(c),
    ),
    "crush": (
        ".config/magpie/stash.json",
        lambda c: _crush_model(c, "model"),
    ),
}

# Named model settings set through the 3-arg form `magpie <agent> <k> <model>`,
# where <k> is a setting name rather than the model slot itself.
# agent -> setting name -> (config path, extractor)
NAMED_SETTINGS = {
    "crush": {
        "small": (
            ".config/magpie/stash.json",
            lambda c: _crush_model(c, "small"),
        ),
    },
}

# CLIs whose presence lets magpie ls interrogate the live selection. An
# absent CLI does NOT mean the config is wrong - magpie still writes it.
CLI_BINARIES = {
    "claude": "claude",
    "codex": "codex",
    "opencode": "opencode",
    "opencodereview": "ocr",
    "pi": "pi",
    "dsh": "dsh",
    "hermes": "hermes",
    "crush": "crush",
}


def _toml_model(text):
    m = re.search(r'^\s*model\s*=\s*"([^"]+)"', text, re.M)
    return m.group(1) if m else None


def _dsh_model(text):
    # The selected model is the LAST `model:` entry in the patch layer; the
    # earlier ones belong to auxiliary provider blocks.
    hits = re.findall(r'^\s*model:\s*"([^"]+)"', text, re.M)
    return hits[-1] if hits else None


def _hermes_model(text):
    m = re.search(r"^\s+default:\s*(\S+)", text, re.M)
    return m.group(1) if m else None


def parse_setup(path):
    """Extract expected agent -> (model, config path, extractor) from agents-setup.sh."""
    try:
        with open(path) as f:
            lines = f.readlines()
    except OSError:
        return {}, {}, set()
    return parse_setup_lines(lines)


def parse_setup_lines(lines):
    """Extract expected agent -> (model, config path, extractor) from setup lines.

    Also returns the set of agents that carry a model assignment this verifier
    has no config mapping for, so the gap is reported instead of silently
    omitting the agent from the check.
    """
    expected = {}
    named = {}
    unknown = set()

    for line in lines:
        line = line.strip()
        if not line.startswith("magpie "):
            continue
        # The generated setup script wraps each command in a fail-fast guard:
        #   magpie <agent> <model> || { echo ...; fail=1; }
        # Strip that wrapper (and any trailing comment) so the command itself
        # is what gets parsed. The wrapper may also appear without spaces
        # around the braces, so match loosely.
        line = re.sub(r"\s*\|\|\s*\{.*$", "", line).rstrip()
        # A generated command is a single statement; drop a trailing comment.
        line = re.sub(r"\s+#.*$", "", line).rstrip()
        m2 = re.match(r"^magpie\s+([a-zA-Z0-9_-]+)\s+(\S+)$", line)
        m3 = re.match(r"^magpie\s+([a-zA-Z0-9_-]+)\s+(\S+)\s+(\S+)$", line)
        if m3:
            agent, setting, value = m3.group(1), m3.group(2), m3.group(3)
            entry = NAMED_SETTINGS.get(agent, {}).get(setting)
            if entry and "/" in value:
                named[(agent, setting)] = (value, entry[0], entry[1])
            continue
        if m2:
            agent, value = m2.group(1), m2.group(2)
            # 2-arg form sets the agent's model slot.
            if "/" not in value:
                continue
            if agent in AGENTS:
                rel, extractor = AGENTS[agent]
                expected[agent] = (value, rel, extractor)
            else:
                unknown.add(agent)
    return expected, named, unknown


def read_selected(rel_path, extractor):
    full = os.path.expanduser("~/" + rel_path)
    if not os.path.exists(full):
        return None, False
    try:
        with open(full) as f:
            raw = f.read()
    except OSError:
        return None, False
    if rel_path.endswith(".json"):
        try:
            data = json.loads(raw)
        except ValueError:
            return None, False
        return extractor(data), True
    return extractor(raw), True


def has_cli(agent):
    binary = CLI_BINARIES.get(agent)
    if not binary:
        return False
    for d in os.environ.get("PATH", "").split(os.pathsep):
        if not d:
            continue
        candidate = os.path.join(d, binary)
        # A directory or a non-executable file with the CLI's name is not an
        # installed CLI; reporting it as present would overstate the check.
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return True
    return False


def load_catalog(path=None):
    """Load the set of model ids the hub serves.

    Returns (catalog, error). `error` is None when no catalog was requested or
    the file was usable. A REQUESTED but missing/unreadable/empty catalog is
    reported as an error: treating it as "no catalog" would let every profile
    pass as resolvable when the caller explicitly asked for that check.
    """
    if not path:
        return set(), None
    if not os.path.isfile(path):
        return set(), f"{path} is not a file"
    try:
        with open(path) as f:
            catalog = {ln.strip() for ln in f if ln.strip()}
    except OSError as exc:
        return set(), f"{path} is unreadable ({exc})"
    if not catalog:
        return set(), f"{path} is empty"
    return catalog, None


def hub_model_id(model):
    """Strip the known optional provider prefix: 'hub/x' or 'magpie/hub/x' -> 'x'."""
    for prefix in ("magpie/hub/", "hub/"):
        if model.startswith(prefix):
            return model[len(prefix):]
    return model


def is_resolvable(model, catalog):
    """True when the hub can serve this model id."""
    if not catalog:
        return True
    mid = hub_model_id(model)
    if mid in catalog:
        return True
    # The remote's cached list may carry the provider prefix.
    return model in catalog


def matches(want, got):
    """True when the configured model is the expected one.

    Only the known optional provider prefix is normalized away, then the ids
    must agree exactly. A suffix comparison would accept a different model id
    whose tail happens to match, hiding routing drift.
    """
    if got is None:
        return False
    return hub_model_id(got).rstrip("/") == hub_model_id(want).rstrip("/")


def check(label, want, rel_path, extractor, agent, ok, warned, missing, catalog=None,
          unresolvable=None):
    got, file_exists = read_selected(rel_path, extractor)
    cli = has_cli(agent)
    if not file_exists:
        missing[0] += 1
        print(f"[missing] {label}: expected {want} - no config file at ~/{rel_path}")
        return
    if got is None:
        missing[0] += 1
        print(f"[missing] {label}: expected {want} - no model setting in ~/{rel_path}")
        return
    if not matches(want, got):
        missing[0] += 1
        print(f"[missing] {label}: expected {want}, found {got}")
        return
    # The setting was written. Now confirm the hub can actually serve the
    # model it points at - a renamed or host-local model id is written without
    # error but fails at call time.
    if not is_resolvable(got, catalog or set()):
        unresolvable[0] += 1
        print(
            f"[unresolvable] {label}: {got} - the hub does not serve this model; "
            f"the setting is written but calls will fail"
        )
        return
    ok[0] += 1
    if not cli:
        warned[0] += 1
        print(f"[ok]      {label}  {got}  (CLI not installed; config verified)")
    else:
        print(f"[ok]      {label}  {got}")


def main():
    setup_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/agents-setup.sh"
    catalog_path = sys.argv[2] if len(sys.argv) > 2 else None
    if setup_path == "-":
        # Read the setup script from stdin so the caller need not write a file.
        expected, named, unknown = parse_setup_lines(sys.stdin.read().splitlines())
    else:
        expected, named, unknown = parse_setup(setup_path)
    if unknown:
        print(
            f"[warn]   {len(unknown)} agent(s) have a model assignment this "
            f"verifier cannot read: {', '.join(sorted(unknown))}"
        )
        print("        their routing is NOT checked by this run")
    if not expected and not named:
        print("[warn]  no agent model expectations found in " + setup_path)
        return 0

    catalog, catalog_error = load_catalog(catalog_path)
    if catalog_error:
        print(f"[warn]   catalog requested but unusable: {catalog_error}")
        print("        model resolvability was NOT checked for this run")
    elif catalog:
        print(f"[info]   catalog: {len(catalog)} models "
              f"(resolvability checked)")
    else:
        print("[info]   no catalog supplied - checking config only, "
              "not model resolvability")

    ok = [0]
    warned = [0]
    missing = [0]
    unresolvable = [0]

    for agent in sorted(expected):
        want, rel_path, extractor = expected[agent]
        check(agent, want, rel_path, extractor, agent, ok, warned, missing,
              catalog, unresolvable)

    for (agent, setting) in sorted(named):
        want, rel_path, extractor = named[(agent, setting)]
        check(f"{agent}.{setting}", want, rel_path, extractor, agent, ok,
              warned, missing, catalog, unresolvable)

    print()
    print(
        f"agent routing: {ok[0]} ok, {warned[0]} ok-without-CLI, "
        f"{missing[0]} not-applied"
        + (f", {unresolvable[0]} unresolvable" if unresolvable[0] else "")
    )
    if missing[0] or unresolvable[0]:
        print(
            "note: agents marked [missing] or [unresolvable] were not applied "
            "correctly; the deploy continues."
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
