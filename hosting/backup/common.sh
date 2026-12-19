# Shared Docker helper. The host needs only sh and Docker.
HELPER=${BACKUP_HELPER_IMAGE:-python:3.13-alpine}
die() { echo "$*" >&2; exit 1; }
