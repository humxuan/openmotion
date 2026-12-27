#!/usr/bin/env bash
# Daily PostgreSQL backup for OpenMotion (RPO <= 24h; pair with WAL/PITR for <=15min).
# Required: DATABASE_URL. Optional: BACKUP_DIR (default /var/backups/openmotion),
# RETENTION_DAYS (default 14), BACKUP_S3_URI (s3://bucket/prefix), AWS_CLI (default aws).
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/openmotion}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
AWS_CLI="${AWS_CLI:-aws}"

mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/openmotion-$stamp.dump"

pg_dump --dbname="$DATABASE_URL" --format=custom --no-owner --no-privileges --file="$file"
sha256sum "$file" > "$file.sha256"

if [[ -n "${BACKUP_S3_URI:-}" ]]; then
  "$AWS_CLI" s3 cp "$file" "${BACKUP_S3_URI%/}/$(basename "$file")" --only-show-errors
  "$AWS_CLI" s3 cp "$file.sha256" "${BACKUP_S3_URI%/}/$(basename "$file").sha256" --only-show-errors
fi

find "$BACKUP_DIR" -maxdepth 1 -type f -name 'openmotion-*.dump*' -mtime "+$RETENTION_DAYS" -delete
size="$(wc -c < "$file" | tr -d ' ')"
printf '{"status":"ok","file":"%s","bytes":%s,"createdAt":"%s","retentionDays":%s}\n' "$file" "$size" "$stamp" "$RETENTION_DAYS"
