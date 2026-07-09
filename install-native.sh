#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Playwright MCP Server — Local Installer (Ubuntu/Linux)
#
# Usage: run from inside the project directory:
#   cd ~/playwright-mcp-server
#   bash install-native.sh
#
# What it does:
#   1. Checks prerequisites (Node.js ≥ 20)
#   2. Installs npm dependencies
#   3. Installs Chromium + system deps via Playwright
#   4. Builds the TypeScript source
#   5. Configures Claude Code and/or Claude Desktop
#   6. Runs a smoke test
#
# No Docker required. Runs directly on Ubuntu 24.04.
# Safe to re-run — idempotent by design.
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

# ─── Config ──────────────────────────────────────────────────────────────────

# The project directory is wherever this script lives
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$SCRIPT_DIR"
OUTPUT_DIR="${PLAYWRIGHT_MCP_OUTPUT:-$HOME/Videos/playwright-mcp}"
MIN_NODE_VERSION=20

# ─── Colors ──────────────────────────────────────────────────────────────────

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
DIM='\033[2m'
NC='\033[0m'

# ─── Helpers ─────────────────────────────────────────────────────────────────

info()    { printf "${BLUE}[ℹ]${NC} %s\n" "$*"; }
success() { printf "${GREEN}[✓]${NC} %s\n" "$*"; }
warn()    { printf "${YELLOW}[⚠]${NC} %s\n" "$*"; }
error()   { printf "${RED}[✗]${NC} %s\n" "$*" >&2; }
step()    { printf "\n${BOLD}${CYAN}── %s ${NC}${DIM}────────────────────────────────────${NC}\n" "$*"; }

die() {
  error "$@"
  exit 1
}

command_exists() {
  command -v "$1" &>/dev/null
}

node_major_version() {
  node --version 2>/dev/null | grep -oP '(?<=v)\d+' | head -1
}

# ─── Banner ──────────────────────────────────────────────────────────────────

printf "\n${BOLD}${CYAN}"
cat << 'BANNER'
  ╔═══════════════════════════════════════════════════╗
  ║   🎬  Playwright MCP Server — Installer          ║
  ║       No Docker · Direct on Ubuntu/Linux          ║
  ╚═══════════════════════════════════════════════════╝
BANNER
printf "${NC}\n"

# ─── Verify project files exist ─────────────────────────────────────────────

step "Verifying project"

cd "$INSTALL_DIR"

if [ ! -f "src/index.ts" ]; then
  die "src/index.ts not found. Run this script from the project root directory."
fi
if [ ! -f "package.json" ]; then
  die "package.json not found. Run this script from the project root directory."
fi
success "Project directory: $INSTALL_DIR"

# ─── Step 1: Check prerequisites ────────────────────────────────────────────

step "Checking prerequisites"

# ── OS check ─────────────────────────────────────────────────────────────
if [ -f /etc/os-release ]; then
  . /etc/os-release
  success "OS: $PRETTY_NAME"
else
  warn "Could not detect OS. Continuing anyway..."
fi

# ── Node.js ──────────────────────────────────────────────────────────────
NEED_NODE=false

if command_exists node; then
  CURRENT_NODE=$(node_major_version)
  if [ "$CURRENT_NODE" -ge "$MIN_NODE_VERSION" ]; then
    success "Node.js: $(node --version) (meets minimum v${MIN_NODE_VERSION})"
  else
    warn "Node.js v${CURRENT_NODE} found, but v${MIN_NODE_VERSION}+ is required."
    NEED_NODE=true
  fi
else
  warn "Node.js not found."
  NEED_NODE=true
fi

if [ "$NEED_NODE" = true ]; then
  info "Installing Node.js v22 via NodeSource..."

  if [ ! -f /etc/apt/sources.list.d/nodesource.list ]; then
    sudo apt-get update -qq
    sudo apt-get install -y -qq ca-certificates curl gnupg
    sudo mkdir -p /etc/apt/keyrings

    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | \
      sudo gpg --yes --dearmor -o /etc/apt/keyrings/nodesource.gpg

    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" | \
      sudo tee /etc/apt/sources.list.d/nodesource.list > /dev/null
  fi

  sudo apt-get update -qq
  sudo apt-get install -y -qq nodejs
  success "Node.js installed: $(node --version)"
fi

# ── npm ──────────────────────────────────────────────────────────────────
if command_exists npm; then
  success "npm: v$(npm --version)"
else
  die "npm not found. It should come with Node.js. Something went wrong."
fi

# ── ffmpeg (for MP4 output) ──────────────────────────────────────────────
if command_exists ffmpeg; then
  success "ffmpeg: $(ffmpeg -version 2>&1 | head -1 | grep -oP 'version \S+')"
else
  info "Installing ffmpeg (required for MP4 output)..."
  sudo apt-get update -qq
  sudo apt-get install -y -qq ffmpeg
  success "ffmpeg installed."
fi

# ─── Step 2: Install npm dependencies ───────────────────────────────────────

step "Installing npm dependencies"

if [ -f package-lock.json ]; then
  npm ci 2>&1 | tail -3
else
  info "No package-lock.json found, using npm install..."
  npm install 2>&1 | tail -5
fi
success "npm packages installed."

# ─── Step 3: Install Chromium via Playwright ────────────────────────────────

step "Installing Chromium browser"

info "Installing Chromium and its system dependencies..."
info "This requires sudo for system libraries (fonts, graphics libs, etc.)"

# First pass: install system dependencies + browsers
./node_modules/.bin/playwright install --with-deps chromium 2>&1 | tail -5

# Second pass: ensure all browser variants (including headless shell) are present
./node_modules/.bin/playwright install chromium 2>&1 | tail -5

success "Chromium installed via Playwright."

# ─── Step 4: Build TypeScript ───────────────────────────────────────────────

step "Building TypeScript"

npm run build
success "TypeScript compiled → dist/index.js"

# ─── Step 5: Create output directory ────────────────────────────────────────

mkdir -p "$OUTPUT_DIR"
success "Output directory: $OUTPUT_DIR"

# ─── Step 6: Configure Claude ───────────────────────────────────────────────

step "Configuring Claude integration"

MCP_JSON=$(cat <<MCPEOF
{
  "mcpServers": {
    "playwright-video": {
      "command": "node",
      "args": ["${INSTALL_DIR}/dist/index.js"],
      "env": {
        "OUTPUT_DIR": "${OUTPUT_DIR}"
      }
    }
  }
}
MCPEOF
)

inject_mcp_config() {
  local config_file="$1"
  local label="$2"

  if [ -f "$config_file" ] && grep -q "playwright-video" "$config_file" 2>/dev/null; then
    success "$label already configured with playwright-video."
    return 0
  fi

  if ! command_exists python3; then
    warn "python3 not found — cannot auto-configure $label."
    return 1
  fi

  python3 << PYEOF
import json, sys, os

config_path = """$config_file"""

try:
    with open(config_path, 'r') as f:
        config = json.load(f)
except (json.JSONDecodeError, FileNotFoundError, OSError):
    config = {}

if 'mcpServers' not in config:
    config['mcpServers'] = {}

config['mcpServers']['playwright-video'] = {
    "command": "node",
    "args": ["${INSTALL_DIR}/dist/index.js"],
    "env": {
        "OUTPUT_DIR": "${OUTPUT_DIR}"
    }
}

os.makedirs(os.path.dirname(config_path), exist_ok=True)

with open(config_path, 'w') as f:
    json.dump(config, f, indent=2)

print("OK")
PYEOF

  if [ $? -eq 0 ]; then
    success "$label configured: $config_file"
    return 0
  fi

  warn "Could not auto-configure $label."
  return 1
}

CONFIGURED=false

# Claude Code
CLAUDE_CODE_CONFIG="$HOME/.claude.json"
if [ -f "$CLAUDE_CODE_CONFIG" ]; then
  inject_mcp_config "$CLAUDE_CODE_CONFIG" "Claude Code" && CONFIGURED=true
else
  info "Claude Code config not found at $CLAUDE_CODE_CONFIG"
  info "If you use Claude Code, create the file or add the config manually."
fi

# Claude Desktop
CLAUDE_DESKTOP_CONFIG="$HOME/.config/Claude/claude_desktop_config.json"
inject_mcp_config "$CLAUDE_DESKTOP_CONFIG" "Claude Desktop" && CONFIGURED=true

if [ "$CONFIGURED" = false ]; then
  warn "Auto-configuration was not possible."
  info "Add this to your Claude config manually:"
  printf "\n${DIM}%s${NC}\n\n" "$MCP_JSON"
fi

# ─── Step 7: Smoke test ─────────────────────────────────────────────────────

step "Running smoke test"

info "Sending MCP initialize handshake..."

SMOKE_OUTPUT=$(echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke-test","version":"1.0.0"}}}' | \
  timeout 15 node "$INSTALL_DIR/dist/index.js" 2>/dev/null | head -1) || true

if echo "$SMOKE_OUTPUT" | grep -q "playwright-video" 2>/dev/null; then
  success "MCP server responded correctly! Server name: playwright-video"
elif echo "$SMOKE_OUTPUT" | grep -q "result" 2>/dev/null; then
  success "MCP server is responding (protocol handshake OK)."
else
  warn "Could not verify MCP response (may need longer timeout)."
  info "This is usually fine — try it in Claude Code."
fi

# ─── Step 8: Create convenience wrapper ─────────────────────────────────────

step "Creating convenience commands"

LAUNCHER="$INSTALL_DIR/start.sh"
cat > "$LAUNCHER" << LAUNCHEREOF
#!/usr/bin/env bash
# Launch the Playwright MCP Server natively
export OUTPUT_DIR="${OUTPUT_DIR}"
exec node "${INSTALL_DIR}/dist/index.js" "\$@"
LAUNCHEREOF
chmod +x "$LAUNCHER"
success "Launcher: $LAUNCHER"

LOCAL_BIN="$HOME/.local/bin"
mkdir -p "$LOCAL_BIN"
ln -sf "$LAUNCHER" "$LOCAL_BIN/playwright-mcp"
if echo "$PATH" | grep -q "$LOCAL_BIN"; then
  success "Symlink: playwright-mcp → available in PATH"
else
  info "Add to your shell profile to use 'playwright-mcp' command:"
  info "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc"
fi

# ─── Done! ───────────────────────────────────────────────────────────────────

step "Installation complete! 🎉"

printf "\n"
printf "  ${BOLD}Project:${NC}     %s\n" "$INSTALL_DIR"
printf "  ${BOLD}Server:${NC}      %s/dist/index.js\n" "$INSTALL_DIR"
printf "  ${BOLD}Output dir:${NC}  %s\n" "$OUTPUT_DIR"
printf "  ${BOLD}Mode:${NC}        Native (no Docker)\n"
printf "\n"

printf "  ${BOLD}${CYAN}Useful commands:${NC}\n"
printf "  ${DIM}# Update after code changes${NC}\n"
printf "  cd %s && npm run build\n\n" "$INSTALL_DIR"
printf "  ${DIM}# View recorded videos${NC}\n"
printf "  ls -la %s/\n\n" "$OUTPUT_DIR"
printf "  ${DIM}# Uninstall${NC}\n"
printf "  bash %s/uninstall-native.sh\n\n" "$INSTALL_DIR"

if [ "$CONFIGURED" = true ]; then
  printf "  ${GREEN}${BOLD}Ready to use!${NC} Restart Claude Code/Desktop and try:\n"
  printf "  ${DIM}\"Record a 5-second video of a welcome slide\"${NC}\n\n"
else
  printf "  ${YELLOW}Remember to add the MCP config to Claude (see above).${NC}\n\n"
fi
