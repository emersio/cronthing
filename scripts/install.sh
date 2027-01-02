#!/bin/sh
set -eu

fail() {
  echo "cronthing: $1" >&2
  exit 1
}

sum() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

main() {
  releases=${CRONTHING_RELEASES:-https://github.com/emersio/cronthing/releases}
  dir=${CRONTHING_INSTALL_DIR:-$HOME/.local/bin}
  case $(uname -s) in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail 'Cronthing runs on Linux, macOS and WSL' ;;
  esac
  case $(uname -m) in
    x86_64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) fail "there is no build for $(uname -m)" ;;
  esac
  name=cronthing-$os-$arch

  mkdir -p "$dir"
  temp=$(mktemp -d "$dir/.cronthing.XXXXXX")
  trap 'rm -rf "$temp"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  curl -fsSL -o "$temp/SHA256SUMS" "$releases/latest/download/SHA256SUMS"
  expected=$(sed -n "s/^\([0-9a-f]\{64\}\)  $name\$/\1/p" "$temp/SHA256SUMS")
  [ -n "$expected" ] || fail "the newest release has no $name"
  if [ -f "$dir/cronthing" ] && [ "$(sum "$dir/cronthing")" = "$expected" ]; then
    echo "Cronthing $("$dir/cronthing" version) is already the newest version"
    return
  fi

  curl -fL --progress-bar -o "$temp/cronthing" "$releases/latest/download/$name"
  [ "$(sum "$temp/cronthing")" = "$expected" ] || fail 'the download is damaged, nothing was changed'
  chmod 755 "$temp/cronthing"
  version=$("$temp/cronthing" version) || fail 'the download does not run on this system, nothing was changed'
  replaced=
  [ ! -e "$dir/cronthing" ] || replaced=yes
  mv -f "$temp/cronthing" "$dir/cronthing"

  echo "installed Cronthing $version in $dir"
  [ -z "$replaced" ] || echo 'restart cronthing serve and cronthing runner on this machine to use it'
  [ "$(command -v cronthing)" = "$dir/cronthing" ] || echo "put $dir first on your PATH to run it as cronthing"
}

main
