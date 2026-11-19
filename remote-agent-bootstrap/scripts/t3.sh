#!/usr/bin/env bash
# Install T3 Code on the target and run `t3 serve` as a systemd user service.
#
# Also enables known providers in ~/.t3/userdata/settings.json so the T3
# server discovers them automatically on first probe, matching the UX of
# Codex/Claude where installed CLIs are detected without a manual toggle.
#
# Run on the target by deploy.sh.
set -e
# rb_t3_enable_providers — merge provider instances into T3's settings.json.
#
# For each provider we know how to install (currently just Pi), check if the
# CLI is on PATH. If so, merge an enabled instance into providerInstances.
# This is a no-op when the instance already exists with enabled:true.
#
# The server reads settings.json at startup. If it's already running, the
# caller should restart it afterward; this function does not restart.
rb_t3_enable_providers() {
  local settings_dir="$HOME/.t3/userdata"
  local settings_file="$settings_dir/settings.json"

  # Ensure the directory exists (t3 serve creates it, but we may run first)
  mkdir -p "$settings_dir"

  # Merge provider instances into settings.json. Creates the file if missing.
  #
  # The path is passed as an argument instead of being spliced into the
  # program text: a home directory containing a quote used to break the whole
  # program, and the file was then silently left untouched.
  #
  # A settings.json that exists but is not valid JSON is reported and left
  # alone. Treating it as empty and writing the result back would discard
  # every setting the user has.
  python3 - "$settings_file" <<'PY'
import json, os, subprocess, sys, tempfile

path = sys.argv[1]

try:
    with open(path) as f:
        d = json.load(f)
except FileNotFoundError:
    d = {}
except (OSError, ValueError) as e:
    sys.stderr.write("    [WARN] %s cannot be read as JSON (%s); left unchanged\n" % (path, e))
    sys.exit(1)
if not isinstance(d, dict):
    sys.stderr.write("    [WARN] %s does not hold a JSON object; left unchanged\n" % path)
    sys.exit(1)

# Ensure providerInstances exists
if not isinstance(d.get('providerInstances'), dict):
    d['providerInstances'] = {}

changed = False

# Linked environments must be on for the control machine to link this
# server: a peer without it refuses the registration.
if d.get('linkedEnvironmentsEnabled') is not True:
    d['linkedEnvironmentsEnabled'] = True
    changed = True
    print('    [OK] linkedEnvironmentsEnabled=true in T3 settings')

# Pi: enable if the CLI is on PATH (same probe T3 uses: non-interactive login shell)
#
# Only the keys this function owns are set. Replacing the whole entry used to
# throw away anything the user had configured on the instance (a model, an
# endpoint) every time the deploy ran.
pi = d['providerInstances'].get('pi')
if not isinstance(pi, dict) or pi.get('enabled') is not True:
    result = subprocess.run(['sh', '-lc', 'command -v pi'], capture_output=True)
    if result.returncode == 0:
        instance = pi if isinstance(pi, dict) else {}
        instance.setdefault('driver', 'pi')
        instance.setdefault('displayName', 'Pi')
        instance['enabled'] = True
        d['providerInstances']['pi'] = instance
        changed = True
        print('    [OK] Pi provider enabled in T3 settings')

# Write through a temporary file in the same directory and rename it into
# place, so a crash mid-write cannot leave a truncated settings.json. The file
# can carry credentials (provider keys), so it is created 0600; an existing
# file keeps its own mode.
if changed:
    try:
        mode = os.stat(path).st_mode & 0o777
    except FileNotFoundError:
        mode = 0o600
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or '.', prefix='.settings.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(d, f, indent=2)
            f.write('\n')
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
PY
}

t3_installed_by_us=false
export PATH="$HOME/.local/bin:$PATH"
if ! command -v t3 >/dev/null 2>&1; then
  # Install only what was actually downloaded: piping a failed `curl` into
  # `bash` runs an empty script and exits 0, so the deploy went on believing
  # T3 was installed.
  installer="$(curl -fsSL https://t3.codes/install.sh 2>/dev/null || true)"
  if [ -z "$installer" ]; then
    echo "    [ERROR] could not download the T3 installer from https://t3.codes/install.sh" >&2
    exit 1
  fi
  printf '%s\n' "$installer" | bash
  export PATH="$HOME/.local/bin:$PATH"
  t3_installed_by_us=true
fi
if ! command -v t3 >/dev/null 2>&1; then
  echo "    [ERROR] T3 is not on PATH after the install; see https://t3.codes" >&2
  exit 1
fi
if command -v t3 >/dev/null 2>&1; then
  t3_bin="$(command -v t3)"
  echo "    [OK] t3 installed: $(t3 --version 2>/dev/null | head -1)"
  if [ "$t3_installed_by_us" = true ]; then
    # Ownership marker: scripts/teardown.sh removes ~/.t3 and the launcher
    # only when this file is present, so a pre-existing t3 survives.
    printf 't3\n' > "$HOME/.rb-installed-t3"
  fi
  mkdir -p "$HOME/.config/systemd/user"
  # ExecStart names the binary that was actually installed: a copy outside
  # ~/.local/bin used to be installed and then not started, because the unit
  # hardcoded ~/.local/bin/t3.
  #
  # PATH is set for the service: a user unit starts with a minimal PATH, so
  # provider CLIs (pi, node) installed under the user's home were invisible to
  # the T3 server it launches.
  unit_path="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
  cat <<EOF > "$HOME/.config/systemd/user/t3code.service"
[Unit]
Description=T3 Code Headless Server
After=network.target

[Service]
Type=simple
Environment=PATH=$unit_path
ExecStart=$t3_bin serve --host 0.0.0.0 --port 3773 --lan
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  # Providers are merged before the service starts. The merge can fail, and
  # failing after `enable --now` would leave a running server reported as a
  # failed component.
  rb_t3_enable_providers

  # Neither of these is best-effort: without them the unit is not loaded and
  # not running, and a swallowed failure would report a working T3 server.
  if ! systemctl --user daemon-reload; then
    echo "    [ERROR] systemctl --user daemon-reload failed; the t3code unit is not loaded" >&2
    exit 1
  fi
  if ! systemctl --user enable --now t3code; then
    echo "    [ERROR] could not enable the t3code service (see 'systemctl --user status t3code')" >&2
    exit 1
  fi
  # Lingering lets the user services run without a login session. The marker
  # records that the deploy is what turned it on, so the teardown can put it
  # back; a host that already lingered keeps lingering after an uninstall.
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo unknown)" != "yes" ]; then
    if linger_err="$(sudo loginctl enable-linger "$USER" 2>&1)"; then
      : > "$HOME/.rb-enabled-linger"
    else
      echo "    [WARN] could not enable lingering; the t3code service stops at logout: ${linger_err:-unknown error}" >&2
    fi
  fi
  # Tailscale Serve config is denied unless this user is a node operator.
  # `t3 pair --tailscale` calls `tailscale serve` as the user, so grant the
  # operator role once or pairing fails with "serve config denied".
  if command -v tailscale >/dev/null 2>&1; then
    if sudo -n tailscale set --operator="$USER" 2>/dev/null; then
      echo "    [OK] tailscale operator set for $USER"
    else
      echo "    [WARN] could not set tailscale operator; 't3 pair --tailscale' will fail"
    fi
  fi
else
  echo "    [WARN] t3 not on PATH after install; skipping service setup"
fi
