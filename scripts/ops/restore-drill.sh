#!/usr/bin/env bash
# Quarter restore drill: restore a pg_dump custom backup into an isolated database,
# verify checksum and ledger invariants, and report elapsed time (RTO <= 4h target).
# Required: BACKUP_FILE, TARGET_DATABASE_URL (must differ from DATABASE_URL).
set -euo pipefail

: "${BACKUP_FILE:?BACKUP_FILE is required}"
: "${TARGET_DATABASE_URL:?TARGET_DATABASE_URL is required (isolated restore database)}"

if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "Backup file not found: $BACKUP_FILE" >&2
  exit 1
fi
if [[ -n "${DATABASE_URL:-}" && "$TARGET_DATABASE_URL" == "$DATABASE_URL" ]]; then
  echo "Refusing to restore into the live DATABASE_URL; provide an isolated TARGET_DATABASE_URL." >&2
  exit 1
fi
if [[ -f "${BACKUP_FILE}.sha256" ]]; then
  expected="$(awk '{print $1}' "${BACKUP_FILE}.sha256")"
  actual="$(sha256sum "$BACKUP_FILE" | awk '{print $1}')"
  if [[ "$expected" != "$actual" ]]; then
    echo "Backup checksum mismatch" >&2
    exit 1
  fi
fi

start="$(date +%s)"
pg_restore --clean --if-exists --no-owner --no-privileges --dbname="$TARGET_DATABASE_URL" "$BACKUP_FILE"
end="$(date +%s)"
elapsed="$((end - start))"

mismatches="$(psql "$TARGET_DATABASE_URL" -Atc "select count(*) from billing_accounts b where b.balance <> coalesce((select sum(delta) from credit_ledger l where l.workspace_id = b.workspace_id), 0);")"
workspaces="$(psql "$TARGET_DATABASE_URL" -Atc "select count(*) from workspaces;")"
orders="$(psql "$TARGET_DATABASE_URL" -Atc "select count(*) from payment_orders;")"
audit_rows="$(psql "$TARGET_DATABASE_URL" -Atc "select count(*) from audit_logs;")"
if [[ "$mismatches" == "0" ]]; then status="ok"; else status="ledger_mismatch"; fi

printf '{"status":"%s","elapsedSeconds":%s,"workspaces":%s,"paymentOrders":%s,"auditLogs":%s,"ledgerMismatches":%s}\n' \
  "$status" "$elapsed" "$workspaces" "$orders" "$audit_rows" "$mismatches"
[[ "$status" == "ok" ]]
