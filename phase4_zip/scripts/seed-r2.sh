#!/usr/bin/env bash
# ============================================================
# SLC LAW — R2 Workspace Seed Script
# scripts/seed-r2.sh
#
# Uploads all workspace Markdown files to R2.
# Run after `wrangler r2 bucket create slclaw-workspace`.
#
# Usage:
#   chmod +x scripts/seed-r2.sh
#   ./scripts/seed-r2.sh
#
#   For local dev (miniflare):
#   ./scripts/seed-r2.sh --local
# ============================================================

set -euo pipefail

BUCKET="slclaw-workspace"
LOCAL_FLAG="${1:-}"

# Colors
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

upload() {
  local local_path="$1"
  local r2_key="$2"
  echo -e "${BLUE}Uploading${NC} $local_path → $r2_key"
  if [[ "$LOCAL_FLAG" == "--local" ]]; then
    wrangler r2 object put "$BUCKET/$r2_key" --file "$local_path" --local
  else
    wrangler r2 object put "$BUCKET/$r2_key" --file "$local_path"
  fi
}

echo -e "${GREEN}=== SLC LAW R2 Workspace Seed ===${NC}"
echo "Bucket: $BUCKET"
echo "Mode: ${LOCAL_FLAG:-production}"
echo ""

# ── CodeClaw workspace ──
upload "workspaces/CodeClaw/SOUL.md"   "workspaces/CodeClaw/SOUL.md"
upload "workspaces/CodeClaw/AGENTS.md" "workspaces/CodeClaw/AGENTS.md"

# ── PlanBot workspace ──
upload "workspaces/PlanBot/SOUL.md"    "workspaces/PlanBot/SOUL.md"

# ── TestBot workspace ──
upload "workspaces/TestBot/SOUL.md"    "workspaces/TestBot/SOUL.md"

# ── ReviewBot workspace ──
upload "workspaces/ReviewBot/SOUL.md"  "workspaces/ReviewBot/SOUL.md"

echo ""
echo -e "${GREEN}✅ All workspace files uploaded.${NC}"
echo ""
echo "Verify with:"
echo "  wrangler r2 object list $BUCKET"
