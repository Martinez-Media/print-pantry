# POSIX login shell; invoked by scripts/deploy.sh with release-common.sh prepended.
set -eu
umask 077
action=$1 dir=$2 project=$3 docker=$4 current=$5 target=$6 digest=$7
# Reserve the SSH stream for the archive, not Docker CLI subprocesses.
exec 3<&0 </dev/null
case $docker in /*) PATH="${docker%/*}:$PATH"; export PATH ;; esac
unset DOCKER_HOST DOCKER_CONTEXT
export COMPOSE_REMOVE_ORPHANS=false
cd "$dir"
[ -f compose.json ] && [ -f ingress.json ] || fail 'missing runtime Compose files'

compose() {
  if [ -f release.json ]; then set -- -f release.json "$@"; fi
  "$docker" compose -p "$project" -f compose.json -f ingress.json "$@"
}
check_location() {
  case $id in ''|*[!0-9a-f]*) fail "expected one $1 container" ;; esac
  location=$("$docker" inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$id")
  case $location in /*) ;; *) fail "missing $1 project directory" ;; esac
  [ "$(cd "$location" && pwd -P)" = "$(pwd -P)" ] || fail "$1 belongs to another stack directory"
}
container() {
  id=$(compose ps -q "$1")
  check_location "$1"
  [ "$("$docker" inspect -f '{{.State.Health.Status}}' "$id")" = healthy ] || fail "$1 is not healthy"
}
image_id() {
  "$docker" image inspect -f '{{.Id}}' "$1"
}
check_revision() {
  label=$("$docker" image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1")
  [ "$label" = "$2" ] || [ "$label" = "$(printf '%.7s' "$2")" ] || fail "unexpected revision for $1"
}
running_image() {
  container "$1"
  name=$("$docker" inspect -f '{{.Config.Image}}' "$id")
  case $name in ''|*[!A-Za-z0-9._:/-]*) fail "invalid $1 image reference" ;; esac
  actual=$("$docker" inspect -f '{{.Image}}' "$id")
  [ "$(image_id "$name")" = "$actual" ] || fail "$1 image tag has moved"
  check_revision "$actual" "$2"
  printf '%s\n' "$name"
}
check_rollback_source() {
  # A failed up may leave either version stopped, or no container at all.
  id=$(compose ps --all -q "$1")
  if [ -n "$id" ]; then
    check_location "$1"
    actual=$("$docker" inspect -f '{{.Image}}' "$id")
    [ "$actual" = "$2" ] || [ "$actual" = "$3" ] || fail "unrecorded $1 image; refusing rollback"
  fi
}
check_release() {
  release_tags "$1"
  for image in "$api" "$web"; do
    label=$("$docker" image inspect -f '{{.Os}}/{{.Architecture}}:{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
    [ "$label" = "linux/amd64:$1" ] || fail "unexpected platform or revision for $image"
  done
}
verify() {
  container db
  [ "$id" = "$database" ] || fail 'database container changed'
  live_api=$(running_image api "$target")
  live_web=$(running_image web "$target")
  [ "$live_api" = "$api" ] && [ "$live_web" = "$web" ] || fail 'running images do not match'
  echo "Healthy db, api ($api), web ($web)"
}

if [ "$action" != verify ]; then
  mkdir .release-lock || fail 'deployment locked; inspect the previous operation first'
  trap 'rm -f .release-lock/images.tar.gz .release-lock/images.json .release-lock/previous; rmdir .release-lock' EXIT
fi
container db
database=$id
if [ "$action" = rollback ]; then
  read -r previous_db from to api api_id web web_id attempted_api_id attempted_web_id < release.previous
  [ "$database:$target:$current" = "$previous_db:$from:$to" ] || fail 'stale rollback record'
  expected=$(release_images "localhost/print-pantry-api:$current" "localhost/print-pantry-web:$current")
  restored=$(release_images "$api" "$web")
  active=$(cat release.json)
  [ "$active" = "$expected" ] || [ "$active" = "$restored" ] || fail 'rollback does not match active override'
  [ "$(image_id "$api")" = "$api_id" ] && [ "$(image_id "$web")" = "$web_id" ] || fail 'rollback images missing or changed'
  check_revision "$api_id" "$target"
  check_revision "$web_id" "$target"
  # Older records store only the original pair. Resolve the attempted pair
  # from the revision-specific tags before validating any surviving containers.
  if [ -z "$attempted_api_id$attempted_web_id" ]; then
    attempted_api_id=$(image_id "localhost/print-pantry-api:$current")
    attempted_web_id=$(image_id "localhost/print-pantry-web:$current")
  fi
  check_revision "$attempted_api_id" "$current"
  check_revision "$attempted_web_id" "$current"
  check_rollback_source api "$api_id" "$attempted_api_id"
  check_rollback_source web "$web_id" "$attempted_web_id"
  if [ "$active" = "$restored" ] && [ -f release.rollback-complete ] &&
     cmp -s release.previous release.rollback-complete; then
    verify
    exit 0
  fi
elif [ "$action" = verify ] && [ "$target" != - ]; then
  check_release "$target"
else
  api=$(running_image api "$current")
  web=$(running_image web "$current")
  if [ -f release.json ]; then
    [ "$(cat release.json)" = "$(release_images "$api" "$web")" ] || fail 'active override disagrees with running images'
  fi
  if [ "$action" = update ]; then
    [ "$current" != "$target" ] || fail 'already at requested revision'
    api_id=$(image_id "$api")
    web_id=$(image_id "$web")
    previous="$database $current $target $api $api_id $web $web_id"
    cat <&3 > .release-lock/images.tar.gz
    checksum=$(sha256sum .release-lock/images.tar.gz)
    [ "${checksum%% *}" = "$digest" ] || fail 'transferred archive checksum mismatch'
    "$docker" load -i .release-lock/images.tar.gz
    check_release "$target"
    next_api_id=$(image_id "$api")
    next_web_id=$(image_id "$web")
    printf '%s %s %s\n' "$previous" "$next_api_id" "$next_web_id" > .release-lock/previous
  else
    target=$current
  fi
fi

if [ "$action" != verify ]; then
  release_images "$api" "$web" > .release-lock/images.json
  "$docker" compose -p "$project" -f compose.json -f ingress.json -f .release-lock/images.json config -q
  if [ "$action" = update ]; then
    rm -f release.rollback-complete
    mv .release-lock/previous release.previous
  fi
  mv .release-lock/images.json release.json
  compose up -d --no-build --no-deps --force-recreate --pull never --wait --wait-timeout 180 api web
fi
verify
if [ "$action" = rollback ]; then cp release.previous release.rollback-complete; fi
