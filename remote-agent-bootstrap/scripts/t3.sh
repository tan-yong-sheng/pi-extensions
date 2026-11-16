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
  # Reads existing content, adds enabled providers, writes back merged.
  python3 -c "
import json, sys, subprocess

settings_file = '$settings_file'

# Read existing settings or start fresh
d = {}
try:
    with open(settings_file, 'r') as f:
        d = json.load(f)
except Exception:
    pass
if not isinstance(d, dict):
    d = {}

# Ensure providerInstances exists
if 'providerInstances' not in d or not isinstance(d.get('providerInstances'), dict):
    d['providerInstances'] = {}

changed = False

# Linked environments must be on for the control machine to link this
# server: a peer without it refuses the registration.
if d.get('linkedEnvironmentsEnabled') is not True:
    d['linkedEnvironmentsEnabled'] = True
    changed = True
    print('    [OK] linkedEnvironmentsEnabled=true in T3 settings')

# Pi: enable if the CLI is on PATH (same probe T3 uses: non-interactive login shell)
if 'pi' not in d['providerInstances'] or not d['providerInstances'].get('pi', {}).get('enabled'):
    result = subprocess.run(['sh', '-lc', 'command -v pi'], capture_output=True)
    if result.returncode == 0:
        d['providerInstances']['pi'] = {
            'driver': 'pi',
            'displayName': 'Pi',
            'enabled': True
        }
        changed = True
        print('    [OK] Pi provider enabled in T3 settings')

# Always write if we changed something
if changed:
    with open(settings_file, 'w') as f:
        json.dump(d, f, indent=2)
        f.write('\n')
sys.exit(0)
" 2>/dev/null || echo "    [WARN] could not update T3 provider settings"
}

export PATH="$HOME/.local/bin:$PATH"
if ! command -v t3 >/dev/null 2>&1; then
  curl -fsSL https://t3.codes/install.sh | bash
  export PATH="$HOME/.local/bin:$PATH"
fi
if command -v t3 >/dev/null 2>&1; then
  echo "    [OK] t3 installed: $(t3 --version 2>/dev/null | head -1)"
  mkdir -p "$HOME/.config/systemd/user"
  cat <<EOF > "$HOME/.config/systemd/user/t3code.service"
[Unit]
Description=T3 Code Headless Server
After=network.target

[Service]
Type=simple
ExecStart=$HOME/.local/bin/t3 serve --host 0.0.0.0 --port 3773 --lan
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload || true
  systemctl --user enable --now t3code || true
  # Lingering lets the user services run without a login session. The marker
  # records that the deploy is what turned it on, so the teardown can put it
  # back; a host that already lingered keeps lingering after an uninstall.
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo unknown)" != "yes" ]; then
    sudo loginctl enable-linger "$USER" 2>/dev/null && : > "$HOME/.rb-enabled-linger" || true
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

  # Enable known providers in T3's settings.json so they're auto-detected.
  # The server reads providerInstances on startup; merging here means the
  # first probe finds the provider without a manual UI toggle.
  rb_t3_enable_providers
else
  echo "    [WARN] t3 not on PATH after install; skipping service setup"
fi
