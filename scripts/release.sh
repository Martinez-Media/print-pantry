#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
source deploy/release-common.sh

[[ $# -le 1 ]] || fail 'usage: scripts/release.sh [git-ref]'
revision=$(git rev-parse --verify --end-of-options "${1-HEAD}^{commit}")
if [[ $# == 0 ]]; then
  changes=$(git status --porcelain)
  [[ -z $changes ]] || fail 'dirty checkout; commit changes or specify an explicit committed revision'
fi
secrets=()
secret() {
  [[ $2 == /* && $2 != *,* && -f $2 && -r $2 ]] || fail "$1 needs a readable absolute file path without commas"
  secrets+=(--secret "id=$1,src=$2")
}
secret npmrc "${HOST_NPM_CONFIG_FILE:-}"
if [[ -n ${HOST_NPM_CA_FILE:-} ]]; then secret npm_ca "$HOST_NPM_CA_FILE"; fi
if [[ -n ${HOST_NPM_PROXY_ENV_FILE:-} ]]; then secret npm_proxy "$HOST_NPM_PROXY_ENV_FILE"; fi

out=${PP_RELEASE_ROOT:-.pantry-data/releases}/$revision
[[ ! -e $out && ! -L $out ]] || fail "release already exists: $out"
mkdir -p "$(dirname "$out")"
mkdir "$out.build"
trap 'rm -rf -- "$out.build"' EXIT
mkdir "$out.build/context" "$out.build/bundle"
# The enclosing directory stays private. Files copied into images must also
# be readable by nginx and by a deployment's non-default service UID.
git archive --format=tar "$revision" | (umask 022; tar -xf - -C "$out.build/context")
release_tags "$revision"
echo "Building Print Pantry $revision (committed files only)"
(
  cd "$out.build/context"
  for service in api web; do
    podman build --platform linux/amd64 --layers "${secrets[@]}" -f Dockerfile.prod \
      --label "org.opencontainers.image.revision=$revision" --target "$service" \
      -t "localhost/print-pantry-$service:$revision" .
  done
)
rm -rf -- "$out.build/context"
podman run --rm --pull=never --platform linux/amd64 --network none --read-only --tmpfs /tmp \
  --entrypoint nginx "$web" -t
podman run --rm --pull=never --platform linux/amd64 --network none --read-only --user 65534:65534 \
  --entrypoint sh "$api" -ec 'test -r deploy/entrypoint.sh
    test -r packages/db/drizzle/meta/_journal.json
    node --input-type=module -e "import \"./apps/api/dist/server.js\";"'
# Remote Podman may stage temporary build inputs beside the context. Only
# publish the three explicitly constructed artifacts, never the staging tree.
podman save -m --format docker-archive "$api" "$web" | gzip > "$out.build/bundle/images.tar.gz"
release_images "$api" "$web" > "$out.build/bundle/images.json"
(cd "$out.build/bundle" && checksums > SHA256SUMS)
mv "$out.build/bundle" "$out"
echo "Release: $out"
