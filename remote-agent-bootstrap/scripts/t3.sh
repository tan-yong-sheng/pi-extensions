#!/usr/bin/env bash
# Install T3 Code on the target and run `t3 serve` as a systemd user service.
#
# Run on the target by deploy.sh.
set -e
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
  sudo loginctl enable-linger "$USER" 2>/dev/null || true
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
