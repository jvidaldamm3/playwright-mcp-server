#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Playwright MCP Server — Native Uninstaller
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/YOUR_USER/playwright-mcp-server/main/uninstall-native.sh | bash
#   # or:
#   ~/playwright-mcp-server/uninstall-native.sh
#
# What it removes:
#   ✓ Project directory  ~/playwright-mcp-server/
#   ✓ Playwright browsers  ~/.cache/ms-playwright/
#   ✓ CLI symlink  ~/.local/bin/playwright-mcp
#   ✓ Claude config entries (playwright-video)
#   ? Output videos (asks first)
#
# What it keeps:
#   • Node.js
#   • System libraries (fonts, libnss3, etc.)
#   • Everything else
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

# ─── Config ──────────────────────────────────────────────────────────────────

INSTALL_DIR="${PLAYWRIGHT_MCP_DIR:-$HOME/playwright-mcp-server}"
OUTPUT_DIR="${PLAYWRIGHT_MCP_OUTPUT:-$HOME/Videos/playwright-mcp}"
PLAYWRIGHT_CACHE="$HOME/.cache/ms-playwright"
SYMLINK="$HOME/.local/bin/playwright-mcp"
CLAUDE_CODE_CONFIG="$HOME/.claude.json"
CLAUDE_DESKTOP_CONFIG="$HOME/.config/Claude/claude_desktop_config.json"

# ─── Colors ──────────────────────────────────────────────────────────────────

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
DIM='\033[2m'
NC='\033[0m'

info()    { printf "[ℹ] %s\n" "$*"; }
success() { printf "${GREEN}[✓]${NC} %s\n" "$*"; }
warn()    { printf "${YELLOW}[⚠]${NC} %s\n" "$*"; }
step()    { printf "\n${BOLD}${CYAN}── %s ${NC}${DIM}────────────────────────────────────${NC}\n" "$*"; }

ask_yn() {
  local prompt="$1"
  local default="${2:-n}"
  local yn

  # When piped via curl|bash, stdin is the script, not the terminal.
  # Read from /dev/tty if available, otherwise use default.
  if [ ! -t 0 ] && [ ! -e /dev/tty ]; then
    yn="$default"
  elif [ "$default" = "y" ]; then
    read -rp "$prompt [Y/n] " yn < /dev/tty
    yn="${yn:-y}"
  else
    read -rp "$prompt [y/N] " yn < /dev/tty
    yn="${yn:-n}"
  fi
  [[ "$yn" =~ ^[Yy]$ ]]
}

# ─── Banner ──────────────────────────────────────────────────────────────────

printf "\n${BOLD}${RED}"
cat << 'BANNER'
  ╔═══════════════════════════════════════════════════╗
  ║   🗑️  Playwright MCP Server — Uninstaller         ║
  ╚═══════════════════════════════════════════════════╝
BANNER
printf "${NC}\n"

# ─── Summary of what will be removed ────────────────────────────────────────

step "Scanning installed components"

COMPONENTS=()

[ -d "$INSTALL_DIR" ]       && COMPONENTS+=("project")    && success "Project directory: $INSTALL_DIR"
[ -d "$PLAYWRIGHT_CACHE" ]  && COMPONENTS+=("browsers")   && success "Playwright browsers: $PLAYWRIGHT_CACHE"
[ -L "$SYMLINK" ] || [ -f "$SYMLINK" ] && COMPONENTS+=("symlink") && success "CLI symlink: $SYMLINK"

if [ -f "$CLAUDE_CODE_CONFIG" ] && grep -q "playwright-video" "$CLAUDE_CODE_CONFIG" 2>/dev/null; then
  COMPONENTS+=("claude-code")
  success "Claude Code config entry found"
fi

if [ -f "$CLAUDE_DESKTOP_CONFIG" ] && grep -q "playwright-video" "$CLAUDE_DESKTOP_CONFIG" 2>/dev/null; then
  COMPONENTS+=("claude-desktop")
  success "Claude Desktop config entry found"
fi

[ -d "$OUTPUT_DIR" ] && COMPONENTS+=("videos") && success "Output videos: $OUTPUT_DIR"

if [ ${#COMPONENTS[@]} -eq 0 ]; then
  info "Nothing to uninstall. Playwright MCP Server doesn't appear to be installed."
  exit 0
fi

printf "\n"
info "Node.js and system libraries will NOT be removed."

# ─── Confirmation ───────────────────────────────────────────────────────────

printf "\n"
if ! ask_yn "Proceed with uninstall?"; then
  info "Cancelled."
  exit 0
fi

# ─── Remove Claude config entries ───────────────────────────────────────────

remove_mcp_from_config() {
  local config_file="$1"
  local label="$2"

  if ! command -v python3 &>/dev/null; then
    warn "python3 not available — remove 'playwright-video' from $config_file manually."
    return 1
  fi

  python3 << PYEOF
import json, sys

config_path = """$config_file"""
try:
    with open(config_path, 'r') as f:
        config = json.load(f)
except Exception:
    sys.exit(1)

if 'mcpServers' in config and 'playwright-video' in config['mcpServers']:
    del config['mcpServers']['playwright-video']
    # Clean up empty mcpServers
    if not config['mcpServers']:
        del config['mcpServers']
    with open(config_path, 'w') as f:
        json.dump(config, f, indent=2)
PYEOF
  success "Removed playwright-video from $label"
}

step "Removing components"

# ── Claude configs ───────────────────────────────────────────────────────
for comp in "${COMPONENTS[@]}"; do
  case "$comp" in
    claude-code)
      remove_mcp_from_config "$CLAUDE_CODE_CONFIG" "Claude Code" || true
      ;;
    claude-desktop)
      remove_mcp_from_config "$CLAUDE_DESKTOP_CONFIG" "Claude Desktop" || true
      ;;
  esac
done

# ── CLI symlink ──────────────────────────────────────────────────────────
if [[ " ${COMPONENTS[*]} " =~ " symlink " ]]; then
  rm -f "$SYMLINK"
  success "Removed symlink: $SYMLINK"
fi

# ── Playwright browser cache ────────────────────────────────────────────
if [[ " ${COMPONENTS[*]} " =~ " browsers " ]]; then
  CACHE_SIZE=$(du -sh "$PLAYWRIGHT_CACHE" 2>/dev/null | cut -f1)
  info "Playwright browser cache: $CACHE_SIZE"
  rm -rf "$PLAYWRIGHT_CACHE"
  success "Removed Playwright browsers."
fi

# ── Output videos (ask first) ───────────────────────────────────────────
if [[ " ${COMPONENTS[*]} " =~ " videos " ]]; then
  VIDEO_COUNT=$(find "$OUTPUT_DIR" -name "*.webm" 2>/dev/null | wc -l)
  if [ "$VIDEO_COUNT" -gt 0 ]; then
    printf "\n"
    warn "Found $VIDEO_COUNT video(s) in $OUTPUT_DIR"
    if ask_yn "  Delete recorded videos?"; then
      rm -rf "$OUTPUT_DIR"
      success "Removed output videos."
    else
      info "Kept videos at: $OUTPUT_DIR"
    fi
  else
    rm -rf "$OUTPUT_DIR"
    success "Removed empty output directory."
  fi
fi

# ── Project directory (last, since this script lives there) ─────────────
if [[ " ${COMPONENTS[*]} " =~ " project " ]]; then
  rm -rf "$INSTALL_DIR"
  success "Removed project directory: $INSTALL_DIR"
fi

# ─── Done ────────────────────────────────────────────────────────────────────

step "Uninstall complete 🧹"

printf "\n"
info "Removed: project, Playwright browsers, Claude config entries, CLI symlink."
info "Kept: Node.js, system libraries (fonts, libnss3, etc.)."
printf "\n"
