#!/usr/bin/env bash
# Offline integration test: execute the remote command under /bin/sh, with fake engines and SSH.
set -euo pipefail
cd "$(dirname "$0")/.."
export fixture="$PWD/.pantry-data/deploy-test-$$"
mkdir -p .pantry-data
mkdir "$fixture"
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture/bin" "$fixture/stack"
export PP_RELEASE_ROOT="$fixture/releases" HOST_NPM_CONFIG_FILE="$fixture/host.npmrc"
export PP_SSH=test.invalid PP_DIR="$fixture/stack" PP_PROJECT=test_pantry PP_DOCKER="$fixture/bin/docker"
export new=$(git rev-parse HEAD) old=1111111111111111111111111111111111111111
export PP_CURRENT=$old
unset PP_CONFIRM PP_VERIFIED_BACKUP HOST_NPM_CA_FILE HOST_NPM_PROXY_ENV_FILE
touch "$HOST_NPM_CONFIG_FILE" "$PP_DIR/compose.json" "$PP_DIR/ingress.json"
export git_bin=$(command -v git)
cat > "$fixture/bin/git" <<'SH'
#!/bin/sh
case " $* " in
  *" rev-parse "*" $old^"*) echo "$old" ;;
  *" diff --quiet "*" -- packages/db/drizzle packages/db/src/schema.ts packages/db/src/migrate.ts packages/db/src/migration-ledger.ts "*) test "${changed:-no}" = no ;;
  *) exec "$git_bin" "$@" ;;
esac
SH
cat > "$fixture/bin/podman" <<'SH'
#!/bin/sh
set -eu
case $1 in
  build)
    test -e Dockerfile.prod
    test ! -e .git
    test ! -e .pantry-data
    test -n "$(find deploy/nginx.conf deploy/entrypoint.sh -perm -004 -print | sed -n '2p')"
    touch ../podman-build-secret-test
    case "$*" in
      *"--platform linux/amd64 --layers --secret id=npmrc,src=$HOST_NPM_CONFIG_FILE -f Dockerfile.prod --label org.opencontainers.image.revision=$new --target "*) ;;
      *) exit 2 ;;
    esac ;;
  run)
    case "$*" in
      *"--entrypoint nginx localhost/print-pantry-web:$new -t") test "${broken_image:-no}" = no ;;
      *"--user 65534:65534 --entrypoint sh localhost/print-pantry-api:$new "*) ;;
      *) exit 3 ;;
    esac ;;
  save)
    test "$*" = "save -m --format docker-archive localhost/print-pantry-api:$new localhost/print-pantry-web:$new"
    echo payload ;;
  *) exit 3 ;;
esac
SH
cat > "$fixture/bin/ssh" <<'SH'
#!/bin/sh
set -eu
echo ssh >> "$fixture/log"
test "$6" = test.invalid
if [ "${broken_transfer:-no}" = yes ]; then
  /bin/sh -c "$7" </dev/null
else
  /bin/sh -c "$7"
fi
SH
cat > "$PP_DOCKER" <<'SH'
#!/bin/sh
set -eu
echo "$*" >> "$fixture/log"
short=$(printf '%.7s' "$old")
case "$1" in
  compose)
    test "$2 $3 $4 $5 $6 $7" = '-p test_pantry -f compose.json -f ingress.json'
    shift 7
    if [ "$1" = -f ]; then shift 2; fi
    case "$*" in
      'ps -q db') echo db ;;
      'ps -q api'|'ps --all -q api') if [ "${missing:-}" != api ]; then echo a; fi ;;
      'ps -q web'|'ps --all -q web') if [ "${missing:-}" != web ]; then echo b; fi ;;
      'config -q') ;;
      'up -d --no-build --no-deps --force-recreate --pull never --wait --wait-timeout 180 api web')
        if [ "${partial:-no}" = yes ]; then touch partial; exit 1; fi
        rm -f partial
        cp release.json running
        test "${up_fails:-no}" = no ;;
      *) exit 4 ;;
    esac ;;
  inspect)
    case "$3" in
      *working_dir*) echo "${location:-$PWD}" ;;
      *Health*) echo "${health:-healthy}" ;;
      *)
        if [ "$4" = a ]; then service=api; else service=web; fi
        if [ "${foreign:-}" = "$service" ]; then
          echo unrelated
        elif [ -e partial ] && [ "$service" = api ]; then
          echo "pilot/$service:pilot-$short"
        elif [ -e running ] && grep -q "$new" running; then
          echo "localhost/print-pantry-$service:$new"
        else
          echo "pilot/$service:pilot-$short"
        fi ;;
    esac ;;
  image)
    case "$4" in
      *'.Id'*) echo "$5" ;;
      *Architecture*) echo "linux/amd64:$new" ;;
      *revision*) case "$5" in *"$new") echo "$new" ;; *) echo "${pilot_label:-$old}" ;; esac ;;
      *) exit 5 ;;
    esac ;;
  load) test "$(gzip -dc "$3")" = payload ;;
  *) exit 6 ;;
esac
SH
chmod +x "$fixture/bin/"*
export PATH="$fixture/bin:$PATH"
release="$PP_RELEASE_ROOT/$new"
reject() {
  if scripts/deploy.sh "$@" > "$fixture/result" 2>&1; then
    echo "unexpected success: $*" >&2
    exit 1
  fi
}
if broken_image=yes scripts/release.sh "$new"; then exit 1; fi
test ! -e "$release"
scripts/release.sh "$new"
test ! -e "$release/podman-build-secret-test"
test ! -e "$release.build"
scripts/deploy.sh dry-run "$release"
reject update "$release"
export PP_CONFIRM="$PP_SSH:$PP_PROJECT"
reject update "$release"
export PP_VERIFIED_BACKUP=test-backup
changed=yes reject update "$release"
cp "$release/images.tar.gz" "$fixture/archive"
echo junk >> "$release/images.tar.gz"
reject update "$release"
mv "$fixture/archive" "$release/images.tar.gz"
test ! -e "$fixture/log"
scripts/deploy.sh verify
pilot_label=wrong reject update "$release"
location=/ reject update "$release"
broken_transfer=yes reject update "$release"
if grep -q '^load ' "$fixture/log"; then exit 1; fi
up_fails=yes reject update "$release"
test -s "$PP_DIR/release.previous"
export PP_PREVIOUS=$old
reject rollback
PP_CURRENT=$new changed=yes reject rollback
cp "$PP_DIR/release.json" "$fixture/override"
echo '{}' > "$PP_DIR/release.json"
PP_CURRENT=$new reject rollback
mv "$fixture/override" "$PP_DIR/release.json"
PP_CURRENT=$new partial=yes reject rollback
PP_CURRENT=$new foreign=web reject rollback
PP_CURRENT=$new missing=web up_fails=yes reject rollback
PP_CURRENT=$new scripts/deploy.sh rollback
changes=$(grep -c -- '--force-recreate' "$fixture/log")
PP_CURRENT=$new scripts/deploy.sh rollback
test "$(grep -c -- '--force-recreate' "$fixture/log")" = "$changes"
scripts/deploy.sh verify
scripts/deploy.sh update "$release"
scripts/deploy.sh verify "$release"
health=unhealthy reject verify "$release"
echo "Offline release, update, refusal and rollback checks passed."
