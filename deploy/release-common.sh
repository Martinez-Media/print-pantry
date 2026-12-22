release_images() {
  printf '{"services":{"api":{"image":"%s"},"web":{"image":"%s"}}}\n' "$1" "$2"
}

release_tags() {
  api="localhost/print-pantry-api:$1"
  web="localhost/print-pantry-web:$1"
}

checksums() {
  if command -v sha256sum >/dev/null; then
    sha256sum images.tar.gz images.json
  else
    shasum -a 256 images.tar.gz images.json
  fi
}

fail() {
  echo "Print Pantry: $*" >&2
  exit 1
}
