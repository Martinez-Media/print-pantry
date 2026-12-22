#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/deploy/release-common.sh"

usage='usage: scripts/deploy.sh {dry-run|update} RELEASE_DIR | verify [RELEASE_DIR] | rollback'
action=${1:-}
case $action in
  dry-run|update) [[ $# == 2 ]] || fail "$usage" ;;
  verify) [[ $# -le 2 ]] || fail "$usage" ;;
  rollback) [[ $# == 1 ]] || fail "$usage" ;;
  *) fail "$usage" ;;
esac

# SSH passes the command through the login shell. Only allow plain tokens.
[[ ${PP_SSH:-} =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail 'set PP_SSH to an existing SSH alias'
[[ ${PP_PROJECT:-} =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail 'set PP_PROJECT to the existing Compose project'
[[ ${PP_DIR:-} =~ ^/[A-Za-z0-9_./-]+$ && $PP_DIR != *..* ]] || fail 'set PP_DIR to the absolute stack directory'
docker=${PP_DOCKER:-docker}
[[ $docker == docker || $docker =~ ^/[A-Za-z0-9_./-]+$ ]] || fail 'PP_DOCKER must be an absolute executable path'
if [[ $action == update || $action == rollback ]]; then
  [[ ${PP_CONFIRM:-} == "$PP_SSH:$PP_PROJECT" ]] || fail 'confirm the target with PP_CONFIRM=alias:project'
  [[ ${PP_VERIFIED_BACKUP:-} =~ ^[A-Za-z0-9][A-Za-z0-9._:-]+$ ]] || fail 'set PP_VERIFIED_BACKUP to the verified coordinated backup ID'
fi

ref() { git -C "$root" rev-parse --verify --end-of-options "$1^{commit}"; }
schema_guard() {
  git -C "$root" diff --quiet "$1" "$2" -- packages/db/drizzle packages/db/src/{schema,migrate,migration-ledger}.ts ||
    fail 'schema or migration changes: use a separate reviewed migration and recovery plan'
}
current=-
target=-
digest=-
input=/dev/null
if [[ $action != verify || $# == 1 ]]; then
  [[ -n ${PP_CURRENT:-} ]] || fail 'set PP_CURRENT to the deployed revision'
  current=$(ref "$PP_CURRENT")
fi
if [[ $action == rollback ]]; then
  [[ -n ${PP_PREVIOUS:-} ]] || fail 'set PP_PREVIOUS to the pre-update revision'
  target=$(ref "$PP_PREVIOUS")
  schema_guard "$current" "$target"
fi
if [[ $# == 2 ]]; then
  dir=${2%/}
  target=${dir##*/}
  [[ $target =~ ^[a-f0-9]{40}$ && $(ref "$target") == "$target" ]] || fail 'expected a release directory named for a known full Git revision'
  release_tags "$target"
  release_images "$api" "$web" | cmp -s - "$dir/images.json" || fail 'unexpected image override'
  sums=$(cd "$dir" && checksums)
  printf '%s\n' "$sums" | cmp -s - "$dir/SHA256SUMS" || fail 'release checksum mismatch'
  digest=${sums%% *}
  if [[ $action != verify ]]; then
    schema_guard "$current" "$target"
  fi
  if [[ $action == update ]]; then input=$dir/images.tar.gz; fi
fi
echo "$action: $PP_SSH:$PP_PROJECT in $PP_DIR (current=$current target=$target)"
if [[ $action == dry-run ]]; then
  echo 'Offline checks passed. Update will validate the live stack, load images, save rollback state and replace only api and web.'
  exit 0
fi

# Keep stdin free for the compressed archive. No source tree or secret files cross SSH.
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "$PP_SSH" \
  "set -- $action $PP_DIR $PP_PROJECT $docker $current $target $digest
$(cat "$root/deploy/release-common.sh" "$root/deploy/deploy-remote.sh")" < "$input"
