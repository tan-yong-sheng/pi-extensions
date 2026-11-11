#!/usr/bin/env bash
# bootstrap-vm.sh — Headless/VM setup for Tailscale, T3 Code, and Magpie
# Runs ON the target VM. Can be run interactively or with non-interactive flags.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Modes & options
MODE_INTERACTIVE=true
DRY_RUN=false

# Selections
DO_TAILSCALE=false
DO_T3=false
T3_MODE="headless"     # headless | gui
T3_DAEMON=true
# Set when the operator passed an explicit daemon flag, so the interactive
# prompt does not silently override it with its own default.
T3_DAEMON_SET=false
DO_MAGPIE=false
MAGPIE_DAEMON=true
MAGPIE_DAEMON_SET=false

# Provider config
DO_PROVIDER=false
PROVIDER_ID="hub"
PROVIDER_URL=""
PROVIDER_KEY=""
PROVIDER_KEY_ENV="MAGPIE_GATEWAY_KEY"
PROVIDER_KEY_FILE=""

# Additional magpie steps
DO_AGENTS=false
DO_LIBRARY=false
DO_PI=false
DO_DEPS=false

# Auth keys
TAILSCALE_AUTH_KEY="${TAILSCALE_AUTH_KEY:-}"

# Parse flags
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --non-interactive)
      MODE_INTERACTIVE=false
      shift
      ;;
    --all)
      MODE_INTERACTIVE=false
      DO_TAILSCALE=true
      DO_T3=true
      T3_MODE="headless"
      DO_MAGPIE=true
      DO_PROVIDER=true
      DO_AGENTS=true
      DO_LIBRARY=true
      DO_PI=true
      DO_DEPS=true
      shift
      ;;
    --tailscale)
      MODE_INTERACTIVE=false
      DO_TAILSCALE=true
      shift
      ;;
    --t3=*)
      MODE_INTERACTIVE=false
      DO_T3=true
      T3_MODE="${1#*=}"
      shift
      ;;
    --t3)
      MODE_INTERACTIVE=false
      DO_T3=true
      T3_MODE="headless"
      shift
      ;;
    --no-t3-daemon)
      T3_DAEMON=false
      T3_DAEMON_SET=true
      shift
      ;;
    --magpie)
      MODE_INTERACTIVE=false
      DO_MAGPIE=true
      shift
      ;;
    --no-magpie-daemon)
      MAGPIE_DAEMON=false
      MAGPIE_DAEMON_SET=true
      shift
      ;;
    --provider)
      DO_PROVIDER=true
      shift
      ;;
    --provider-id=*)
      DO_PROVIDER=true
      PROVIDER_ID="${1#*=}"
      shift
      ;;
    --provider-url=*)
      DO_PROVIDER=true
      PROVIDER_URL="${1#*=}"
      shift
      ;;
    --provider-key-env=*)
      DO_PROVIDER=true
      PROVIDER_KEY_ENV="${1#*=}"
      shift
      ;;
    --provider-key-file=*)
      DO_PROVIDER=true
      PROVIDER_KEY_FILE="${1#*=}"
      shift
      ;;
    --agents)
      DO_AGENTS=true
      shift
      ;;
    --library)
      DO_LIBRARY=true
      shift
      ;;
    --pi)
      DO_PI=true
      shift
      ;;
    --deps)
      DO_DEPS=true
      shift
      ;;
    --help|-h)
      echo "Usage: ./bootstrap-vm.sh [OPTIONS]"
      echo ""
      echo "Options:"
      echo "  --dry-run                 Inspect system and print execution plan without changing state"
      echo "  --non-interactive         Run without interactive prompts"
      echo "  --all                     Select all components non-interactively"
      echo "  --tailscale               Install/configure Tailscale"
      echo "  --t3[=headless|gui]       Install T3 Code (default: headless)"
      echo "  --no-t3-daemon            Do not enable systemd background service for T3"
      echo "  --magpie                  Install Magpie (TUI/headless)"
      echo "  --no-magpie-daemon        Do not enable systemd web daemon for Magpie"
      echo "  --provider                Configure remote-magpie provider"
      echo "  --provider-id=<name>      Provider identifier (default: hub)"
      echo "  --provider-url=<url>      Gateway base URL (required for provider config)"
      echo "  --provider-key-env=<var>  Environment variable holding the gateway key (default: MAGPIE_GATEWAY_KEY)"
      echo "  --provider-key-file=<p>   File holding the gateway key"
      echo "  --agents                  Apply agent model & effort settings (agents-setup.sh)"
      echo "  --library                 Sync Magpie library & install RTK"
      echo "  --pi                      Install Pi agent binary via detected package manager (bun/pnpm/npm)"
      echo "  --deps                    Install external CLI dependencies the Pi extensions need (pueue, dcg)"
      exit 0
      ;;
    *)
      echo "Unknown flag: $1"
      exit 1
      ;;
  esac
done

export PATH="$HOME/.local/bin:$PATH"

# Preflight detection
HAVE_TAILSCALE=false
TAILSCALE_STATUS=""
TAILSCALE_LOGGED_IN=false
if command -v tailscale >/dev/null 2>&1; then
  HAVE_TAILSCALE=true
  TAILSCALE_STATUS="$(tailscale status 2>/dev/null | head -n 1 || echo "installed (stopped)")"
  # Logged in = the daemon answers and reports a real tailnet IP.
  if tailscale ip -4 2>/dev/null | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
    TAILSCALE_LOGGED_IN=true
  fi
fi

HAVE_T3=false
T3_VERSION=""
if command -v t3 >/dev/null 2>&1; then
  HAVE_T3=true
  T3_VERSION="$(t3 --version 2>/dev/null || echo "cli installed")"
elif command -v t3code >/dev/null 2>&1 || [ -x "/usr/bin/t3code" ]; then
  HAVE_T3=true
  T3_VERSION="gui installed (/usr/bin/t3code)"
fi

# Detect duplicate T3 services
T3_SYSTEM_SVC=false
T3_USER_SVC=false
if systemctl is-active --quiet t3code 2>/dev/null || systemctl is-enabled --quiet t3code 2>/dev/null; then
  T3_SYSTEM_SVC=true
fi
if systemctl --user is-active --quiet t3code 2>/dev/null || systemctl --user is-enabled --quiet t3code 2>/dev/null; then
  T3_USER_SVC=true
fi

HAVE_MAGPIE=false
MAGPIE_VERSION=""
if command -v magpie >/dev/null 2>&1; then
  HAVE_MAGPIE=true
  MAGPIE_VERSION="$(magpie --version 2>/dev/null || echo "installed")"
fi

# Interactive menu
if [ "$MODE_INTERACTIVE" = true ] && [ "$DRY_RUN" = false ]; then
  echo "=========================================================="
  echo "           VM Bootstrap & Magpie Config Menu              "
  echo "=========================================================="
  echo "System Preflight:"
  [ "$HAVE_TAILSCALE" = true ] && echo "  - Tailscale : INSTALLED ($TAILSCALE_STATUS)" || echo "  - Tailscale : NOT INSTALLED"
  if [ "$HAVE_T3" = true ]; then
    echo -n "  - T3 Code   : INSTALLED ($T3_VERSION)"
    if [ "$T3_SYSTEM_SVC" = true ] && [ "$T3_USER_SVC" = true ]; then
      echo " [WARN: duplicate service detected (system + user)]"
    else
      echo ""
    fi
  else
    echo "  - T3 Code   : NOT INSTALLED"
  fi
  [ "$HAVE_MAGPIE" = true ] && echo "  - Magpie    : INSTALLED ($MAGPIE_VERSION)" || echo "  - Magpie    : NOT INSTALLED"
  echo "----------------------------------------------------------"
  
  # Component 1: Tailscale
  read -r -p "Install/re-auth Tailscale? [y/N]: " ans_ts
  if [[ "$ans_ts" =~ ^[Yy]$ ]]; then
    DO_TAILSCALE=true
    if [ -z "$TAILSCALE_AUTH_KEY" ]; then
      read -r -s -p "Enter Tailscale Auth Key (leave empty to auth manually via URL): " TAILSCALE_AUTH_KEY
      echo ""
    fi
  fi

  # Component 2: T3 Code
  read -r -p "Install T3 Code? [y/N]: " ans_t3
  if [[ "$ans_t3" =~ ^[Yy]$ ]]; then
    DO_T3=true
    read -r -p "Install mode (1: headless, 2: gui) [default: 1]: " ans_t3_mode
    [ "$ans_t3_mode" = "2" ] && T3_MODE="gui" || T3_MODE="headless"
    if [ "$T3_DAEMON_SET" = false ]; then
      read -r -p "Enable background service (t3 serve)? [Y/n]: " ans_t3_daemon
      [[ "$ans_t3_daemon" =~ ^[Nn]$ ]] && T3_DAEMON=false || T3_DAEMON=true
    fi
  fi

  # Component 3: Magpie
  read -r -p "Install Magpie binary (headless/TUI)? [y/N]: " ans_magpie
  if [[ "$ans_magpie" =~ ^[Yy]$ ]]; then
    DO_MAGPIE=true
    if [ "$MAGPIE_DAEMON_SET" = false ]; then
      read -r -p "Enable Magpie web background service? [Y/n]: " ans_magpie_daemon
      [[ "$ans_magpie_daemon" =~ ^[Nn]$ ]] && MAGPIE_DAEMON=false || MAGPIE_DAEMON=true
    fi
  fi

  # Component 4: Remote Magpie Provider
  read -r -p "Configure remote-magpie provider? [y/N]: " ans_prov
  if [[ "$ans_prov" =~ ^[Yy]$ ]]; then
    DO_PROVIDER=true
    read -r -p "Provider ID [default: hub]: " ans_prov_id
    [ -n "$ans_prov_id" ] && PROVIDER_ID="$ans_prov_id"
    
    while [ -z "$PROVIDER_URL" ]; do
      read -r -p "Provider Base URL (required, e.g. http://<gateway-ip>:3425): " PROVIDER_URL
    done

    read -r -s -p "Gateway API Key (leave empty to read from \$MAGPIE_GATEWAY_KEY): " PROVIDER_KEY
    echo ""
  fi

  # Component 5: Agents settings
  read -r -p "Import agent routing & model settings? [y/N]: " ans_agents
  [[ "$ans_agents" =~ ^[Yy]$ ]] && DO_AGENTS=true

  # Component 6: Library & RTK
  read -r -p "Import Magpie Library bundle & install RTK? [y/N]: " ans_lib
  [[ "$ans_lib" =~ ^[Yy]$ ]] && DO_LIBRARY=true

  # Component 7: Pi Agent
  read -r -p "Install Pi agent binary (@earendil-works/pi-coding-agent)? [y/N]: " ans_pi
  [[ "$ans_pi" =~ ^[Yy]$ ]] && DO_PI=true

  # Component 8: Extension binary dependencies
  read -r -p "Install Pi extension CLI dependencies (pueue, dcg)? [Y/n]: " ans_deps
  [[ "$ans_deps" =~ ^[Nn]$ ]] || DO_DEPS=true

  echo "=========================================================="
fi

# Resolve gateway key if provider selected
if [ "$DO_PROVIDER" = true ]; then
  if [ -z "$PROVIDER_KEY" ]; then
    if [ -n "$PROVIDER_KEY_FILE" ] && [ -f "$PROVIDER_KEY_FILE" ]; then
      PROVIDER_KEY="$(cat "$PROVIDER_KEY_FILE" | tr -d '\r\n')"
    elif [ -n "$PROVIDER_KEY_ENV" ] && [ -n "${!PROVIDER_KEY_ENV:-}" ]; then
      PROVIDER_KEY="${!PROVIDER_KEY_ENV}"
    fi
  fi
fi

# Dry run printout
if [ "$DRY_RUN" = true ]; then
  echo "[DRY-RUN] Execution plan for $(hostname):"
  echo "  Tailscale       : $([ "$DO_TAILSCALE" = true ] && ([ "$HAVE_TAILSCALE" = true ] && echo "SKIP (already installed)" || echo "INSTALL") || echo "SKIP")"
  echo "  T3 Code         : $([ "$DO_T3" = true ] && ([ "$HAVE_T3" = true ] && echo "SKIP (already installed)" || echo "INSTALL ($T3_MODE, daemon: $T3_DAEMON)") || echo "SKIP")"
  echo "  Magpie Binary   : $([ "$DO_MAGPIE" = true ] && ([ "$HAVE_MAGPIE" = true ] && echo "SKIP (already installed)" || echo "INSTALL (headless, daemon: $MAGPIE_DAEMON)") || echo "SKIP")"
  echo "  Provider Setup  : $([ "$DO_PROVIDER" = true ] && echo "CONFIGURE ($PROVIDER_ID @ ${PROVIDER_URL:-[URL_UNSET]})" || echo "SKIP")"
  echo "  Agents Settings : $([ "$DO_AGENTS" = true ] && echo "APPLY (agents-setup.sh)" || echo "SKIP")"
  echo "  Library & RTK   : $([ "$DO_LIBRARY" = true ] && echo "IMPORT (magpie-library-import.sh)" || echo "SKIP")"
  echo "  Pi Agent Binary : $([ "$DO_PI" = true ] && echo "INSTALL (auto pkg manager)" || echo "SKIP")"
  echo "  Extension Deps  : $([ "$DO_DEPS" = true ] && echo "INSTALL (pueue, dcg)" || echo "SKIP")"
  exit 0
fi

# Execution track records
RESULTS=()

# 1. Tailscale
if [ "$DO_TAILSCALE" = true ]; then
  if [ "$HAVE_TAILSCALE" = false ]; then
    echo "[+] Installing Tailscale..."
    if curl -fsSL https://tailscale.com/install.sh | sh; then
      HAVE_TAILSCALE=true
    else
      RESULTS+=("Tailscale: FAILED (install)")
    fi
  else
    echo "[-] Tailscale already installed. Checking status..."
  fi

  if [ "$HAVE_TAILSCALE" = true ]; then
    # The daemon must be running before `tailscale up` can do anything.
    if ! systemctl is-active --quiet tailscaled 2>/dev/null; then
      echo "    [*] tailscaled not running — starting it..."
      sudo systemctl enable --now tailscaled 2>/dev/null || true
    fi

    if [ "$TAILSCALE_LOGGED_IN" = false ]; then
      echo "[+] Tailscale not logged in — authenticating..."
      if [ -n "$TAILSCALE_AUTH_KEY" ]; then
        sudo tailscale up --auth-key="$TAILSCALE_AUTH_KEY" 2>&1 | tail -3 || true
      else
        echo "    [!] No Tailscale auth key available. Run 'sudo tailscale up' manually."
        RESULTS+=("Tailscale: NEEDS AUTH (no auth key; run 'sudo tailscale up')")
      fi
      if tailscale ip -4 2>/dev/null | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
        TAILSCALE_LOGGED_IN=true
        RESULTS+=("Tailscale: OK (logged in)")
      elif [ "$TAILSCALE_LOGGED_IN" = false ] && [ -z "$TAILSCALE_AUTH_KEY" ]; then
        RESULTS+=("Tailscale: NEEDS AUTH (manual)")
      else
        RESULTS+=("Tailscale: FAILED (auth did not complete)")
      fi
    else
      echo "    [+] Tailscale already logged in ($(tailscale ip -4 2>/dev/null | head -1))."
      RESULTS+=("Tailscale: SKIP (already logged in)")
    fi

    sudo tailscale set --operator="$USER" 2>/dev/null || true
    sudo tailscale set --ssh 2>/dev/null || true
  fi
else
  RESULTS+=("Tailscale: SKIP")
fi

# 2. T3 Code
if [ "$DO_T3" = true ]; then
  if [ "$HAVE_T3" = true ]; then
    echo "[-] T3 Code already installed ($T3_VERSION)."
    RESULTS+=("T3 Code: SKIP (already installed)")
  elif [ "$T3_MODE" = "gui" ]; then
    echo "[+] Installing T3 Code GUI (.deb package)..."
    ARCH="$(uname -m)"
    DEB_ARCH="amd64"
    if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
      DEB_ARCH="arm64"
    fi

    # Fetch latest deb download URL from GitHub API
    DEB_URL="$(curl -fsSL https://api.github.com/repos/pingdotgg/t3code/releases/latest 2>/dev/null \
      | grep "browser_download_url.*-${DEB_ARCH}\.deb\"" \
      | cut -d '"' -f 4 \
      | head -n 1 || true)"

    if [ -z "$DEB_URL" ]; then
      DEB_URL="https://github.com/pingdotgg/t3code/releases/download/v0.1.7/T3-Code-0.1.7-${DEB_ARCH}.deb"
    fi

    echo "    Downloading $DEB_URL..."
    TMP_DEB="/tmp/t3code-${DEB_ARCH}.deb"
    if curl -fsSL "$DEB_URL" -o "$TMP_DEB"; then
      if sudo apt-get update -y && sudo apt-get install -y "$TMP_DEB"; then
        rm -f "$TMP_DEB"
        echo "    [+] T3 Code GUI installed successfully at /usr/bin/t3code."
        RESULTS+=("T3 Code GUI: OK")
      else
        rm -f "$TMP_DEB"
        echo "    [!] Failed to install .deb via apt-get."
        RESULTS+=("T3 Code GUI: FAILED (apt install)")
      fi
    else
      RESULTS+=("T3 Code GUI: FAILED (download failed)")
    fi
  else
    echo "[+] Installing T3 Code CLI (headless)..."
    if curl -fsSL https://t3.codes/install.sh | bash; then
      export PATH="$HOME/.local/bin:$PATH"
      if [ "$T3_DAEMON" = true ]; then
        echo "[+] Setting up T3 Code user service..."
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
      fi
      RESULTS+=("T3 Code CLI: OK")
    else
      RESULTS+=("T3 Code CLI: FAILED")
    fi
  fi
else
  RESULTS+=("T3 Code: SKIP")
fi

# 3. Magpie
if [ "$DO_MAGPIE" = true ]; then
  if [ "$HAVE_MAGPIE" = true ]; then
    echo "[-] Magpie already installed ($MAGPIE_VERSION)."
    RESULTS+=("Magpie: SKIP (already installed)")
  else
    echo "[+] Installing Magpie binary (headless)..."
    if curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui; then
      export PATH="$HOME/.local/bin:$PATH"
      if [ "$MAGPIE_DAEMON" = true ]; then
        echo "[+] Setting up Magpie web daemon..."
        magpie daemon install --web 2>/dev/null || true
        sudo loginctl enable-linger "$USER" 2>/dev/null || true
      fi
      RESULTS+=("Magpie: OK")
    else
      RESULTS+=("Magpie: FAILED")
    fi
  fi
else
  RESULTS+=("Magpie: SKIP")
fi

# Refresh PATH & Magpie presence
export PATH="$HOME/.local/bin:$PATH"
if command -v magpie >/dev/null 2>&1; then
  HAVE_MAGPIE=true
fi

# Verify that the agent routing profiles were actually applied.
#
# agents-setup.sh swallows every error with `|| true`, so a failed model
# assignment is invisible: the replay exits 0 even when magpie could not
# resolve the model. This reads each agent's own config back and reports
# what did not land.
#
# A missing agent is a WARNING, never a deploy blocker: the config may be
# absent simply because the agent's CLI is not installed on this machine.
verify_agent_routing() {
  local setup_script="$1"
  local verifier=""
  for candidate in "$SCRIPT_DIR/verify-agent-routing.py" "/tmp/verify-agent-routing.py"; do
    [ -f "$candidate" ] && { verifier="$candidate"; break; }
  done
  if [ -z "$verifier" ]; then
    echo "[!] verify-agent-routing.py not found; skipping agent routing verification"
    RESULTS+=("Agent Routing Check: SKIP (verifier not found)")
    return 0
  fi

  # The catalog of models the hub serves. When present, each expected model is
  # also checked for resolvability: a config pointing at a renamed or
  # host-local model id is written without error but fails at call time.
  local catalog=""
  for c in "$SCRIPT_DIR/hub-catalog.txt" "/tmp/hub-catalog.txt" "$HOME/.config/magpie/hub-catalog.txt"; do
    [ -f "$c" ] && { catalog="$c"; break; }
  done

  echo ""
  echo "[+] Verifying agent routing profiles..."
  local out
  if [ -n "$catalog" ]; then
    out="$(python3 "$verifier" "$setup_script" "$catalog" 2>&1 || true)"
  else
    out="$(python3 "$verifier" "$setup_script" 2>&1 || true)"
  fi
  echo "$out"

  # The verifier always exits 0. Derive the warning summary from its output.
  local missing_count unresolvable_count
  missing_count="$(printf '%s\n' "$out" | grep -c '^\[missing\]' || true)"
  missing_count="$(printf '%s' "$missing_count" | grep -Eo '^[0-9]+$' | head -1 || true)"
  missing_count="${missing_count:-0}"
  unresolvable_count="$(printf '%s\n' "$out" | grep -c '^\[unresolvable\]' || true)"
  unresolvable_count="$(printf '%s' "$unresolvable_count" | grep -Eo '^[0-9]+$' | head -1 || true)"
  unresolvable_count="${unresolvable_count:-0}"

  if [ "$missing_count" -gt 0 ] || [ "$unresolvable_count" -gt 0 ]; then
    RESULTS+=("Agent Routing Check: WARN ($missing_count not applied, $unresolvable_count unresolvable)")
  else
    RESULTS+=("Agent Routing Check: OK")
  fi
}

# 4. Provider Setup
if [ "$DO_PROVIDER" = true ]; then
  if [ "$HAVE_MAGPIE" = false ]; then
    echo "[!] Magpie binary not found. Cannot configure provider."
    RESULTS+=("Provider Setup: SKIP (Magpie not installed)")
  elif [ -z "$PROVIDER_URL" ]; then
    echo "[!] Provider base URL not supplied."
    RESULTS+=("Provider Setup: FAILED (missing URL)")
  elif [ -z "$PROVIDER_KEY" ]; then
    echo "[!] Provider API key not supplied."
    RESULTS+=("Provider Setup: FAILED (missing API key)")
  else
    echo "[+] Configuring remote-magpie provider '$PROVIDER_ID' -> $PROVIDER_URL..."
    # If exists, remove or re-add
    if magpie providers 2>/dev/null | grep -qE "[[:space:]]$PROVIDER_ID[[:space:]]"; then
      echo "    [-] Provider $PROVIDER_ID exists, updating..."
      magpie provider rm "$PROVIDER_ID" 2>/dev/null || true
    fi
    if magpie provider add remote-magpie "$PROVIDER_KEY" url="$PROVIDER_URL" id="$PROVIDER_ID" 2>&1; then
      echo "    [+] Testing provider '$PROVIDER_ID'..."
      if magpie provider test "$PROVIDER_ID" 2>&1; then
        RESULTS+=("Provider Setup: OK")
      else
        RESULTS+=("Provider Setup: WARN (add OK, connectivity test failed)")
      fi
    else
      RESULTS+=("Provider Setup: FAILED")
    fi
  fi
else
  RESULTS+=("Provider Setup: SKIP")
fi

# 5. Agents setup
if [ "$DO_AGENTS" = true ]; then
  if [ "$HAVE_MAGPIE" = false ]; then
    RESULTS+=("Agents Setup: SKIP (Magpie not installed)")
  elif [ -f "$SCRIPT_DIR/agents-setup.sh" ]; then
    echo "[+] Running agents-setup.sh..."
    if bash "$SCRIPT_DIR/agents-setup.sh" 2>&1; then
      sha256sum "$SCRIPT_DIR/agents-setup.sh" | awk '{print $1}' | cut -c 1-12 > "$HOME/.config/magpie/.last_agents_setup_hash" 2>/dev/null || true
      RESULTS+=("Agents Setup: OK")
    else
      RESULTS+=("Agents Setup: FAILED")
    fi
    verify_agent_routing "$SCRIPT_DIR/agents-setup.sh"
  elif [ -f "/tmp/agents-setup.sh" ]; then
    echo "[+] Running /tmp/agents-setup.sh..."
    if bash "/tmp/agents-setup.sh" 2>&1; then
      sha256sum "/tmp/agents-setup.sh" | awk '{print $1}' | cut -c 1-12 > "$HOME/.config/magpie/.last_agents_setup_hash" 2>/dev/null || true
      RESULTS+=("Agents Setup: OK")
    else
      RESULTS+=("Agents Setup: FAILED")
    fi
    verify_agent_routing "/tmp/agents-setup.sh"
  else
    RESULTS+=("Agents Setup: SKIP (agents-setup.sh not found)")
  fi
else
  RESULTS+=("Agents Setup: SKIP")
fi

# 6. Library & RTK
if [ "$DO_LIBRARY" = true ]; then
  if [ "$HAVE_MAGPIE" = false ]; then
    RESULTS+=("Library Import: SKIP (Magpie not installed)")
  elif [ -f "$SCRIPT_DIR/magpie-library-import.sh" ]; then
    echo "[+] Running magpie-library-import.sh..."
    if bash "$SCRIPT_DIR/magpie-library-import.sh" 2>&1; then
      RESULTS+=("Library Import: OK")
    else
      RESULTS+=("Library Import: FAILED")
    fi
  elif [ -f "/tmp/magpie-library-import.sh" ]; then
    echo "[+] Running /tmp/magpie-library-import.sh..."
    if bash "/tmp/magpie-library-import.sh" 2>&1; then
      RESULTS+=("Library Import: OK")
    else
      RESULTS+=("Library Import: FAILED")
    fi
  else
    RESULTS+=("Library Import: SKIP (magpie-library-import.sh not found)")
  fi
else
  RESULTS+=("Library Import: SKIP")
fi

# 7. Persist ~/.local/bin to PATH for interactive/login shells
# Installers drop binaries in ~/.local/bin but don't update shell profiles.
# Add to /etc/profile.d (login shells) and /etc/bash.bashrc (interactive bash).
echo "[+] Ensuring ~/.local/bin is in PATH for future sessions..."
LOCAL_BIN_LINE='export PATH="$HOME/.local/bin:$PATH"'

# /etc/profile.d for login shells
if [ -d /etc/profile.d ]; then
  PROFILE_D="/etc/profile.d/zz-local-bin.sh"
  if ! sudo grep -q '.local/bin' "$PROFILE_D" 2>/dev/null; then
    echo "$LOCAL_BIN_LINE" | sudo tee "$PROFILE_D" > /dev/null
    sudo chmod 644 "$PROFILE_D"
    echo "    [+] Added $PROFILE_D"
  else
    echo "    [-] $PROFILE_D already configured"
  fi
fi

# /etc/bash.bashrc for interactive non-login bash shells
if [ -f /etc/bash.bashrc ]; then
  if ! sudo grep -q '.local/bin' /etc/bash.bashrc 2>/dev/null; then
    echo "" | sudo tee -a /etc/bash.bashrc > /dev/null
    echo "# User-local binaries" | sudo tee -a /etc/bash.bashrc > /dev/null
    echo "$LOCAL_BIN_LINE" | sudo tee -a /etc/bash.bashrc > /dev/null
    echo "    [+] Added to /etc/bash.bashrc"
  else
    echo "    [-] /etc/bash.bashrc already has .local/bin"
  fi
fi

RESULTS+=("PATH Setup: OK")

# 8. Magpie Web Launcher
if [ "$HAVE_MAGPIE" = true ]; then
  echo "[+] Setting up Magpie Web Console launcher..."
  LAUNCHER_SRC=""
  if [ -f "$SCRIPT_DIR/magpie-web-launcher" ]; then
    LAUNCHER_SRC="$SCRIPT_DIR/magpie-web-launcher"
  elif [ -f "/tmp/magpie-web-launcher" ]; then
    LAUNCHER_SRC="/tmp/magpie-web-launcher"
  fi

  if [ -n "$LAUNCHER_SRC" ]; then
    install -m 755 "$LAUNCHER_SRC" "$HOME/.local/bin/magpie-web-launcher"
    echo "    [+] Installed ~/.local/bin/magpie-web-launcher"
    RESULTS+=("Magpie Web Launcher: OK")
  else
    echo "    [!] magpie-web-launcher script not found in bundle; skipped"
    RESULTS+=("Magpie Web Launcher: SKIP (script not found)")
  fi
else
  RESULTS+=("Magpie Web Launcher: SKIP (Magpie not installed)")
fi

# 9. Pi Agent Binary Installation
if [ "$DO_PI" = true ]; then
  echo "[+] Installing Pi agent binary (@earendil-works/pi-coding-agent)..."

  # Detect preferred package manager:
  # 1. From ~/.pi/agent/settings.json npmCommand if set
  # 2. Otherwise priority: bun -> pnpm -> npm
  PKG_MGR=""
  if [ -f "$HOME/.pi/agent/settings.json" ]; then
    CMD_VAL="$(python3 -c "import json,sys; d=json.load(open('$HOME/.pi/agent/settings.json')); c=d.get('npmCommand'); print(c[0] if isinstance(c, list) and c else '')" 2>/dev/null || true)"
    if [ -n "$CMD_VAL" ] && command -v "$CMD_VAL" >/dev/null 2>&1; then
      PKG_MGR="$CMD_VAL"
    fi
  fi

  if [ -z "$PKG_MGR" ]; then
    if command -v bun >/dev/null 2>&1; then
      PKG_MGR="bun"
    elif command -v pnpm >/dev/null 2>&1; then
      PKG_MGR="pnpm"
    elif command -v npm >/dev/null 2>&1; then
      PKG_MGR="npm"
    fi
  fi

  if [ -z "$PKG_MGR" ]; then
    echo "    [!] No supported package manager found (bun, pnpm, npm); skipped Pi installation."
    RESULTS+=("Pi Agent Binary: SKIP (no package manager)")
  else
    echo "    [*] Using package manager: $PKG_MGR"
    PI_INSTALL_OK=false
    case "$PKG_MGR" in
      bun)
        if bun add -g --ignore-scripts @earendil-works/pi-coding-agent 2>&1; then
          PI_INSTALL_OK=true
          # Symlink to ~/.local/bin if installed under ~/.bun/bin
          if [ -f "$HOME/.bun/bin/pi" ]; then
            mkdir -p "$HOME/.local/bin"
            ln -sf "$HOME/.bun/bin/pi" "$HOME/.local/bin/pi"
          fi
        fi
        ;;
      pnpm)
        if pnpm add -g --ignore-scripts @earendil-works/pi-coding-agent 2>&1; then
          PI_INSTALL_OK=true
        fi
        ;;
      npm)
        if npm install -g --ignore-scripts @earendil-works/pi-coding-agent 2>&1; then
          PI_INSTALL_OK=true
        fi
        ;;
    esac

    # Ensure ~/.pi/agent/settings.json has npmCommand configured
    if [ "$PI_INSTALL_OK" = true ]; then
      if [ -f "$HOME/.pi/agent/settings.json" ]; then
        python3 -c "
import json
p = '$HOME/.pi/agent/settings.json'
try:
    with open(p, 'r') as f:
        d = json.load(f)
    if 'npmCommand' not in d:
        d['npmCommand'] = ['$PKG_MGR']
        with open(p, 'w') as f:
            json.dump(d, f, indent=2)
            f.write('\n')
except Exception:
    pass
" 2>/dev/null || true
      fi
      RESULTS+=("Pi Agent Binary: OK ($PKG_MGR)")
    else
      RESULTS+=("Pi Agent Binary: FAILED ($PKG_MGR)")
    fi
  fi
fi

# 10. Extension Binary Dependencies
# The Pi extensions rely on external CLIs (pueue, dcg) that live outside the
# extension tree. Without dcg the destructive-command guard fails OPEN, so the
# target would silently run unguarded commands — hence this is not optional.
# The contract (which binary, how severe, install recipe, sha256 pin) lives in
# the extensions repo at lib/binary-deps.ts, and lib/install-deps.ts applies it.
if [ "$DO_DEPS" = true ]; then
  echo "[+] Installing extension binary dependencies..."
  DEPS_SRC=""
  for cand in "$SCRIPT_DIR/install-deps.ts" "$SCRIPT_DIR/lib/install-deps.ts" "/tmp/install-deps.ts" "/tmp/deps/lib/install-deps.ts"; do
    if [ -f "$cand" ]; then DEPS_SRC="$cand"; break; fi
  done

  if [ -z "$DEPS_SRC" ]; then
    echo "    [!] install-deps.ts not found in bundle; skipped"
    RESULTS+=("Extension Deps: SKIP (installer not found)")
  elif ! command -v bun >/dev/null 2>&1; then
    echo "    [!] bun not available to run the installer; skipped"
    RESULTS+=("Extension Deps: SKIP (bun not found)")
  else
    DEPS_DIR="$(dirname "$DEPS_SRC")"
    # The installer imports ./binary-deps.ts and ./resolve-bin.ts beside it.
    for helper in binary-deps.ts resolve-bin.ts; do
      if [ ! -f "$DEPS_DIR/$helper" ] && [ -f "$SCRIPT_DIR/lib/$helper" ]; then
        cp "$SCRIPT_DIR/lib/$helper" "$DEPS_DIR/$helper" 2>/dev/null || true
      fi
    done
    # pipefail: without it the `if` would see only sed's status, so a failing
    # installer would be recorded as OK and the guard would be left inactive.
    if ( set -o pipefail; bun run "$DEPS_SRC" 2>&1 | sed 's/^/    /' ); then
      RESULTS+=("Extension Deps: OK")
    else
      # Not fatal: the target is still usable, but dcg's absence means the
      # destructive-command guard is inactive. Say so loudly.
      echo "    [!] some dependencies could not be installed."
      echo "    [!] If dcg is missing, the destructive-command guard FAILS OPEN:"
      echo "    [!] destructive commands will run unguarded on this machine."
      RESULTS+=("Extension Deps: FAILED (see warnings above)")
    fi
  fi
else
  RESULTS+=("Extension Deps: SKIP")
fi

# Summary
echo ""
echo "=========================================================="
echo "                   Execution Summary                      "
echo "=========================================================="
HAS_ERRORS=false
for res in "${RESULTS[@]}"; do
  echo "  - $res"
  if [[ "$res" =~ FAILED ]]; then
    HAS_ERRORS=true
  fi
done
echo "=========================================================="

if [ "$HAS_ERRORS" = true ]; then
  exit 1
fi
exit 0
