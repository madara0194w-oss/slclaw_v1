#!/usr/bin/env bash
# ============================================================
# SLC LAW — Deploy Automation
# scripts/deploy.sh
#
# Usage:
#   ./scripts/deploy.sh                  # production deploy
#   ./scripts/deploy.sh --preview        # preview deploy
#   ./scripts/deploy.sh --migrate-only   # migrations only
#   ./scripts/deploy.sh --dry-run        # show what would happen
#   ./scripts/deploy.sh --rollback       # redeploy previous version
#
# Requires:
#   - wrangler authenticated (wrangler login or CLOUDFLARE_API_TOKEN)
#   - .env.deploy for TELEGRAM_BOT_TOKEN + TELEGRAM_SECRET_TOKEN
# ============================================================

set -euo pipefail

# ── Colours ───────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'

info()    { echo -e "${BLUE}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERROR]${NC} $*" >&2; }
step()    { echo -e "\n${BOLD}${CYAN}▶ $*${NC}"; }

# ── Parse args ────────────────────────────────────────────────
PREVIEW=false
MIGRATE_ONLY=false
DRY_RUN=false
ROLLBACK=false
SKIP_TESTS=false
SKIP_WEBHOOK=false
ENV_FLAG=""

for arg in "$@"; do
  case "$arg" in
    --preview)       PREVIEW=true;       ENV_FLAG="--env preview" ;;
    --migrate-only)  MIGRATE_ONLY=true ;;
    --dry-run)       DRY_RUN=true ;;
    --rollback)      ROLLBACK=true ;;
    --skip-tests)    SKIP_TESTS=true ;;
    --skip-webhook)  SKIP_WEBHOOK=true ;;
    *) warn "Unknown flag: $arg" ;;
  esac
done

# ── Load optional .env.deploy ─────────────────────────────────
if [[ -f ".env.deploy" ]]; then
  # shellcheck disable=SC2046
  export $(grep -v '^#' .env.deploy | xargs)
fi

# ── Validate prerequisites ────────────────────────────────────
step "Pre-flight checks"

if ! command -v wrangler &>/dev/null; then
  error "wrangler not found. Run: npm install -g wrangler"
  exit 1
fi

WRANGLER_VER=$(wrangler --version 2>&1 | grep -o '[0-9]\+\.[0-9]\+\.[0-9]\+' | head -1)
info "Wrangler: v${WRANGLER_VER}"

if ! command -v node &>/dev/null; then
  error "node not found"
  exit 1
fi

NODE_VER=$(node --version)
info "Node: ${NODE_VER}"

# ── Dry run ───────────────────────────────────────────────────
if [[ "$DRY_RUN" == "true" ]]; then
  echo ""
  echo -e "${BOLD}Dry run — would execute:${NC}"
  echo "  1. npm ci"
  echo "  2. npx tsc --noEmit"
  echo "  3. npx vitest run --project=node"
  echo "  4. wrangler deploy ${ENV_FLAG}"
  echo "  5. wrangler d1 execute slclaw-db ${ENV_FLAG} --file=migrations/*.sql"
  echo "  6. bash scripts/seed-r2.sh"
  echo "  7. curl /api/set-webhook"
  echo ""
  exit 0
fi

# ── Install deps ──────────────────────────────────────────────
step "Installing dependencies"
npm ci --prefer-offline 2>&1 | tail -3
success "Dependencies ready"

# ── Type check ────────────────────────────────────────────────
step "TypeScript check"
if npx tsc --noEmit 2>&1; then
  success "No type errors"
else
  error "TypeScript errors found. Fix before deploying."
  exit 1
fi

# ── Tests ─────────────────────────────────────────────────────
if [[ "$SKIP_TESTS" == "false" && "$MIGRATE_ONLY" == "false" ]]; then
  step "Running unit tests"
  if npx vitest run --project=node 2>&1; then
    success "All tests passed"
  else
    error "Tests failed. Use --skip-tests to bypass (emergency only)."
    exit 1
  fi
fi

# ── Deploy ────────────────────────────────────────────────────
if [[ "$MIGRATE_ONLY" == "false" ]]; then
  step "Deploying Worker"

  if [[ "$PREVIEW" == "true" ]]; then
    info "Target: preview"
    WORKER_URL=$(wrangler deploy --env preview 2>&1 | tee /dev/stderr | grep -o 'https://[^ ]*workers\.dev' | tail -1 || echo "")
  else
    info "Target: production"
    WORKER_URL=$(wrangler deploy 2>&1 | tee /dev/stderr | grep -o 'https://[^ ]*workers\.dev' | tail -1 || echo "")
  fi

  if [[ -n "$WORKER_URL" ]]; then
    success "Deployed: ${WORKER_URL}"
  else
    warn "Could not extract worker URL from deploy output"
    WORKER_URL=""
  fi
fi

# ── Migrations ────────────────────────────────────────────────
step "Applying D1 migrations"

MIGRATION_DIR="migrations"
if [[ ! -d "$MIGRATION_DIR" ]]; then
  warn "No migrations/ directory found"
else
  MIGRATION_COUNT=0
  for f in $(ls "${MIGRATION_DIR}"/*.sql 2>/dev/null | sort); do
    info "Applying: $(basename "$f")"
    if wrangler d1 execute slclaw-db ${ENV_FLAG} --file="$f" 2>&1; then
      success "Applied: $(basename "$f")"
      MIGRATION_COUNT=$((MIGRATION_COUNT + 1))
    else
      warn "Migration may already be applied: $(basename "$f")"
    fi
  done
  success "Migrations complete (${MIGRATION_COUNT} files)"
fi

# ── Seed R2 ───────────────────────────────────────────────────
step "Seeding R2 workspace files"
if [[ "$PREVIEW" == "true" ]]; then
  bash scripts/seed-r2.sh --preview 2>&1 || warn "R2 seed skipped (files may already exist)"
else
  bash scripts/seed-r2.sh 2>&1 || warn "R2 seed skipped (files may already exist)"
fi
success "Workspace files ready"

# ── Register Telegram webhook ─────────────────────────────────
if [[ "$SKIP_WEBHOOK" == "false" && -n "${WORKER_URL:-}" && -n "${TELEGRAM_SECRET_TOKEN:-}" ]]; then
  step "Registering Telegram webhook"
  WH_RESPONSE=$(curl -s -X POST "${WORKER_URL}/api/set-webhook" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer ${TELEGRAM_SECRET_TOKEN}" \
    -d "{\"webhook_url\": \"${WORKER_URL}/api/gateway\"}")
  echo "Response: $WH_RESPONSE"
  if echo "$WH_RESPONSE" | grep -q '"ok":true'; then
    success "Webhook registered: ${WORKER_URL}/api/gateway"
  else
    warn "Webhook registration may have failed — check manually"
  fi
elif [[ "$SKIP_WEBHOOK" == "true" ]]; then
  info "Webhook registration skipped"
else
  warn "Skipping webhook (TELEGRAM_SECRET_TOKEN not set or WORKER_URL empty)"
  info "Register manually: curl -X POST \${WORKER_URL}/api/set-webhook"
fi

# ── Health check ──────────────────────────────────────────────
if [[ -n "${WORKER_URL:-}" ]]; then
  step "Health check"
  sleep 2   # give the Worker a moment to start
  HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${WORKER_URL}/api/health" || echo "000")
  if [[ "$HTTP_STATUS" == "200" ]]; then
    success "Health check passed (200)"
  else
    warn "Health check returned HTTP ${HTTP_STATUS}"
  fi
fi

# ── Summary ───────────────────────────────────────────────────
echo ""
echo -e "${BOLD}${GREEN}═══════════════════════════════════════${NC}"
echo -e "${BOLD}${GREEN}  SLC LAW Deploy Complete${NC}"
echo -e "${BOLD}${GREEN}═══════════════════════════════════════${NC}"
echo ""
[[ -n "${WORKER_URL:-}" ]] && echo -e "  Worker:  ${CYAN}${WORKER_URL}${NC}"
[[ -n "${WORKER_URL:-}" ]] && echo -e "  Admin:   ${CYAN}${WORKER_URL}/admin${NC}"
echo -e "  Time:    $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
echo ""
