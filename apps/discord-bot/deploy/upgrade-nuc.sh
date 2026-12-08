#!/usr/bin/env bash
set -euo pipefail

SERVICE_NAME="ahub-discord-bot.service"
BASE_DIR="/opt/ahub-discord-bot"
RELEASES_DIR="${BASE_DIR}/releases"
CURRENT_LINK="${BASE_DIR}/current"
STATE_DIR="/var/lib/ahub-discord-bot"
DATA_DIR="${STATE_DIR}/data"
BACKUP_ROOT="${STATE_DIR}/backups"
BOT_USER="ahub-bot"
BOT_GROUP="ahub-bot"
MAX_BACKUPS=5

NODE_BIN="/usr/bin/node"
if [[ ! -x "${NODE_BIN}" ]]; then
  NODE_BIN="$(command -v node || true)"
fi

usage() {
  cat <<'EOF'
Usage:
  upgrade-nuc.sh <version>
  upgrade-nuc.sh --rollback <timestamp> [--version <version>]

Examples:
  sudo ./upgrade-nuc.sh v0.5.4
  sudo ./upgrade-nuc.sh --rollback 20261208T100000Z
  sudo ./upgrade-nuc.sh --rollback 20261208T100000Z --version v0.5.3
EOF
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

validate_segment() {
  local label="$1"
  local val="$2"
  if [[ -z "${val}" || "${val}" == "." || "${val}" == ".." || "${val}" == *"/"* ]]; then
    die "Invalid ${label}: '${val}'"
  fi
}

backup_sqlite_file() {
  local src="$1"
  local dst="$2"

  if [[ ! -f "${src}" ]]; then
    printf 'Skipping missing database %s\n' "${src}"
    return 0
  fi

  rm -f "${dst}"

  if [[ -n "${NODE_BIN}" && -x "${NODE_BIN}" ]]; then
    "${NODE_BIN}" --no-warnings --input-type=module - "${src}" "${dst}" <<'NODE_EOF'
import { DatabaseSync } from "node:sqlite";

const [srcPath, dstPath] = process.argv.slice(2);
const escapedDst = dstPath.replace(/'/g, "''");
const db = new DatabaseSync(srcPath, { readOnly: true });
try {
  db.exec(`VACUUM INTO '${escapedDst}'`);
} finally {
  db.close();
}
NODE_EOF
  elif command -v sqlite3 >/dev/null 2>&1; then
    local escaped_dst="${dst//\'/\'\'}"
    sqlite3 -readonly "${src}" "VACUUM INTO '${escaped_dst}';"
  else
    die "Neither node (node:sqlite) nor sqlite3 is available to run VACUUM INTO."
  fi

  if [[ ! -f "${dst}" ]]; then
    die "Backup failed: ${dst} was not created."
  fi
}

prune_old_backups() {
  if [[ ! -d "${BACKUP_ROOT}" ]]; then
    return 0
  fi

  local -a dirs=()
  while IFS= read -r entry; do
    [[ -n "${entry}" ]] && dirs+=("${entry}")
  done < <(find "${BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -r)

  if (( ${#dirs[@]} <= MAX_BACKUPS )); then
    return 0
  fi

  local idx
  for (( idx = MAX_BACKUPS; idx < ${#dirs[@]}; idx++ )); do
    local stale="${BACKUP_ROOT}/${dirs[idx]}"
    printf 'Pruning old backup %s\n' "${stale}"
    rm -rf -- "${stale}"
  done
}

atomic_switch_current() {
  local target_dir="$1"
  local tmp_link="${CURRENT_LINK}.tmp.$$"
  ln -sfn "${target_dir}" "${tmp_link}"
  mv -Tf "${tmp_link}" "${CURRENT_LINK}"
}

ensure_data_permissions() {
  if id -u "${BOT_USER}" >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
    chown -R "${BOT_USER}:${BOT_GROUP}" "${DATA_DIR}"
  fi
}

verify_service_health() {
  local attempts=10
  local active=1
  local i
  for (( i = 1; i <= attempts; i++ )); do
    if systemctl is-active --quiet "${SERVICE_NAME}"; then
      active=0
      break
    fi
    sleep 1
  done

  printf -- '--- recent journalctl (%s) ---\n' "${SERVICE_NAME}"
  journalctl -u "${SERVICE_NAME}" -n 40 --no-pager || true

  if [[ "${active}" -ne 0 ]]; then
    die "${SERVICE_NAME} failed to become active."
  fi
  printf '%s is active.\n' "${SERVICE_NAME}"
}

do_upgrade() {
  local version="$1"
  validate_segment "version" "${version}"

  local target_release="${RELEASES_DIR}/${version}"
  if [[ ! -f "${target_release}/dist/index.mjs" ]]; then
    die "Release entrypoint not found: ${target_release}/dist/index.mjs"
  fi

  local prev_release=""
  if [[ -L "${CURRENT_LINK}" || -e "${CURRENT_LINK}" ]]; then
    prev_release="$(readlink -f "${CURRENT_LINK}" || true)"
  fi

  printf 'Stopping %s...\n' "${SERVICE_NAME}"
  systemctl stop "${SERVICE_NAME}"

  local ts
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  local backup_dir="${BACKUP_ROOT}/${ts}"
  mkdir -p "${backup_dir}"
  if [[ -n "${prev_release}" ]]; then
    printf '%s\n' "${prev_release}" > "${backup_dir}/previous-release.txt"
  fi

  printf 'Backing up SQLite databases to %s...\n' "${backup_dir}"
  backup_sqlite_file "${DATA_DIR}/pi-durable.sqlite" "${backup_dir}/pi-durable.sqlite"
  backup_sqlite_file "${DATA_DIR}/bot-state.sqlite" "${backup_dir}/bot-state.sqlite"
  prune_old_backups

  printf 'Switching %s -> %s...\n' "${CURRENT_LINK}" "${target_release}"
  atomic_switch_current "${target_release}"

  printf 'Starting %s...\n' "${SERVICE_NAME}"
  systemctl start "${SERVICE_NAME}"
  verify_service_health
}

do_rollback() {
  local ts="$1"
  local explicit_version="$2"
  validate_segment "rollback timestamp" "${ts}"

  local backup_dir="${BACKUP_ROOT}/${ts}"
  if [[ ! -d "${backup_dir}" ]]; then
    die "Backup directory not found: ${backup_dir}"
  fi

  local target_release=""
  if [[ -n "${explicit_version}" ]]; then
    validate_segment "version" "${explicit_version}"
    target_release="${RELEASES_DIR}/${explicit_version}"
  elif [[ -f "${backup_dir}/previous-release.txt" ]]; then
    target_release="$(<"${backup_dir}/previous-release.txt")"
  else
    die "No previous-release.txt in ${backup_dir}; pass --version <version>."
  fi

  if [[ ! -f "${target_release}/dist/index.mjs" ]]; then
    die "Rollback target entrypoint not found: ${target_release}/dist/index.mjs"
  fi

  printf 'Stopping %s for rollback...\n' "${SERVICE_NAME}"
  systemctl stop "${SERVICE_NAME}"

  mkdir -p "${DATA_DIR}"
  for db_name in pi-durable.sqlite bot-state.sqlite; do
    if [[ -f "${backup_dir}/${db_name}" ]]; then
      printf 'Restoring %s from %s...\n' "${db_name}" "${backup_dir}"
      rm -f "${DATA_DIR}/${db_name}-wal" "${DATA_DIR}/${db_name}-shm"
      cp -f "${backup_dir}/${db_name}" "${DATA_DIR}/${db_name}"
      chmod 0640 "${DATA_DIR}/${db_name}"
    fi
  done
  ensure_data_permissions

  printf 'Switching %s -> %s...\n' "${CURRENT_LINK}" "${target_release}"
  atomic_switch_current "${target_release}"

  printf 'Starting %s...\n' "${SERVICE_NAME}"
  systemctl start "${SERVICE_NAME}"
  verify_service_health
}

main() {
  if [[ $# -lt 1 ]]; then
    usage
    exit 2
  fi

  local mode="upgrade"
  local version=""
  local rollback_ts=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --rollback)
        mode="rollback"
        [[ $# -ge 2 ]] || die "--rollback requires <timestamp>"
        rollback_ts="$2"
        shift 2
        ;;
      --version)
        [[ $# -ge 2 ]] || die "--version requires <version>"
        version="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      -*)
        die "Unknown option: $1"
        ;;
      *)
        if [[ "${mode}" == "upgrade" && -z "${version}" ]]; then
          version="$1"
          shift
        else
          die "Unexpected positional argument: $1"
        fi
        ;;
    esac
  done

  if [[ "${mode}" == "rollback" ]]; then
    do_rollback "${rollback_ts}" "${version}"
  else
    [[ -n "${version}" ]] || die "Missing <version> argument."
    do_upgrade "${version}"
  fi
}

main "$@"
