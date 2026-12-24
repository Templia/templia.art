#!/usr/bin/env bash
# Nightly backup of the templia D1 database (bookings, journeys, subscriptions)
# to a folder on the home lab — e.g. a Synology share mounted on OptiFlex.
#
# Setup on OptiFlex (once):
#   git clone https://github.com/templia/templia.art.git ~/services/templia.art
#   cd ~/services/templia.art/worker && npm ci
#   # Cloudflare API token with "D1: Read" on the account (dash › My Profile › API Tokens)
#   echo 'CLOUDFLARE_API_TOKEN=...'  >  ~/.templia-backup.env
#   echo 'CLOUDFLARE_ACCOUNT_ID=...' >> ~/.templia-backup.env
#   echo 'DEST=/mnt/synology/backups/templia-d1' >> ~/.templia-backup.env
#   chmod 600 ~/.templia-backup.env
#   crontab -e   →   15 3 * * * ~/services/templia.art/worker/ops/backup-d1.sh >> ~/templia-backup.log 2>&1
#
# The dump contains guest names, emails, phone numbers and birth dates: keep DEST private.
set -euo pipefail

ENV_FILE="${ENV_FILE:-$HOME/.templia-backup.env}"
[ -f "$ENV_FILE" ] && set -a && . "$ENV_FILE" && set +a
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN in $ENV_FILE}"
DEST="${DEST:-$HOME/backups/templia-d1}"
# Max 20: dumps contain birth dates, which the Privacy page says are deleted
# within 30 days of checkout (see BIRTHDAY_KEEP_DAYS in src/booking-core.js).
KEEP_DAYS="${KEEP_DAYS:-20}"

cd "$(dirname "$0")/.."
mkdir -p "$DEST"
chmod 700 "$DEST"

STAMP="$(date -u +%Y-%m-%dT%H%M)"
OUT="$DEST/templia-$STAMP.sql"
npx --yes wrangler d1 export templia-subscriptions --remote --output "$OUT"
gzip -f "$OUT"
echo "$(date -u +%FT%TZ) backed up $(du -h "$OUT.gz" | cut -f1) to $OUT.gz"

# Rotate: only touches this script's own files in DEST.
find "$DEST" -maxdepth 1 -name 'templia-*.sql.gz' -mtime +"$KEEP_DAYS" -print -delete
