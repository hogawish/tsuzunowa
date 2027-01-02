#!/bin/sh
# Installs or updates the daily backup on this host. See DAILY.md.
#   sudo sh hosting/backup/install-daily.sh REMOTE:FOLDER
set -eu
HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
ROOT=${DESTDIR:-}
CONFIG=$ROOT/etc/tsuzunowa-backup.conf
LIBRARY=$ROOT/usr/local/lib/tsuzunowa-backup
die() { echo "$*" >&2; exit 1; }
python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || die 'Python 3.11 or later is needed'
for tool in docker rclone; do
  command -v "$tool" >/dev/null || die "$tool is not installed"
done
if [ ! -e "$CONFIG" ]; then
  case "${1:-}" in
    *:*) ;;
    *) die 'Name the rclone remote and a folder, for example drive:tsuzunowa-backup' ;;
  esac
fi

mkdir -p "$LIBRARY" "$ROOT/usr/local/bin" "$ROOT/etc/systemd/system"
for file in daily.py volumes.py files.py counts.sql external.sql attachments.sql restore-test.sh common.sh; do
  install -m 644 "$HERE/$file" "$LIBRARY/$file"
done
printf '#!/bin/sh\nexec python3 -B /usr/local/lib/tsuzunowa-backup/daily.py "$@"\n' > "$ROOT/usr/local/bin/tsuzunowa-backup"
chmod 755 "$ROOT/usr/local/bin/tsuzunowa-backup"
install -m 644 "$HERE/tsuzunowa-backup.service" "$HERE/tsuzunowa-backup.timer" "$ROOT/etc/systemd/system/"
if [ ! -e "$CONFIG" ]; then
  printf '# All settings: hosting/backup/DAILY.md\nBACKUP_REMOTE=%s\n' "$1" > "$CONFIG"
  chmod 600 "$CONFIG"
fi
[ -n "$ROOT" ] || systemctl daemon-reload
echo "Installed. Settings: $CONFIG"
