#!/bin/sh
set -eu

usage() {
  cat <<'USAGE'
Install Room from a verified GitHub release.
  sh install.sh [--user | --install-dir /absolute/bin] [--version vX.Y.Z]
  Defaults to ~/.local/bin and installs chat skills. Use --binary-only to skip
  skills, or --with-skills to enable them explicitly.
  --replace allows replacement of a different existing room binary.
  ROOM_INSTALL_DIR, ROOM_VERSION, ROOM_INSTALL_SKILLS=0|1 are also supported.
  For an offline release use --asset-dir DIR --version TAG. Place the asset
  and its .sha256 in DIR/TAG/.
USAGE
}
fail() { echo "room install: $*" >&2; exit 1; }
destination=${ROOM_INSTALL_DIR:-}
version=${ROOM_VERSION:-}
skills=${ROOM_INSTALL_SKILLS:-1}
asset_dir=${ROOM_ASSET_DIR:-}
replace=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --user) destination="$HOME/.local/bin" ;;
    --install-dir|--version|--asset-dir)
      [ "$#" -gt 1 ] && [ -n "$2" ] || fail "$1 needs a value"
      case "$1" in --install-dir) destination=$2 ;; --version) version=$2 ;; --asset-dir) asset_dir=$2 ;; esac
      shift ;;
    --with-skills) skills=1 ;;
    --binary-only) skills=0 ;;
    --replace) replace=1 ;;
    *) fail "unknown option $1" ;;
  esac
  shift
done
if [ -z "$destination" ]; then destination="$HOME/.local/bin"; fi
case "$destination" in /*) ;; *) fail 'install directory must be an absolute path' ;; esac
case "$skills" in 0|1) ;; *) fail 'ROOM_INSTALL_SKILLS must be 0 or 1' ;; esac
[ -z "${CLAUDECODE:-}${CLAUDE_CODE_ENTRYPOINT:-}${CLAUDE_CODE_SESSION_ID:-}" ] || fail 'Claude Code is excluded.'
case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) fail 'use install.ps1 on Windows' ;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) fail 'no release target for this architecture' ;; esac
asset="room-$os-$arch"
repo=duofengkuanga/Room

valid_tag() {
  number='(0|[1-9][0-9]*)'
  pre="($number|[0-9]*[A-Za-z-][A-Za-z0-9-]*)"
  build='[A-Za-z0-9-]+'
  printf '%s\n' "$1" | LC_ALL=C grep -Eq "^v$number[.]$number[.]$number(-$pre([.]$pre)*)?([+]$build([.]$build)*)?$" &&
    [ "$(printf '%s' "$1" | wc -l | tr -d ' ')" = 0 ]
}
if [ -n "$version" ]; then
  version="v${version#v}"
  valid_tag "$version" || fail 'invalid release tag'
  selector="tags/$version"
else
  selector=latest
fi
hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{ print $1 }'
  else shasum -a 256 "$1" | awk '{ print $1 }'; fi
}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/room-install.XXXXXXXX")
stage_dir=
cleanup() { [ -z "$stage_dir" ] || rm -rf "$stage_dir"; rm -rf "$tmp"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if [ -n "$asset_dir" ]; then
  [ -n "$version" ] || fail 'offline installation requires a version'
  cp "$asset_dir/$version/$asset" "$tmp/room" || fail 'offline asset missing'
  expected=$(awk 'NR==1 {print tolower($1)}' "$asset_dir/$version/$asset.sha256") || fail 'offline checksum missing'
else
  api="repos/$repo/releases"
  if command -v gh >/dev/null 2>&1 && gh auth status --hostname github.com >/dev/null 2>&1; then
    metadata=$(gh api --hostname github.com "$api/$selector" --jq ". as \$r | .assets[] | select(.name==\"$asset\") | [\$r.tag_name,(.id|tostring),.digest] | @tsv") || fail 'could not read GitHub release'
    IFS="$(printf '\t')" read -r tag asset_id digest <<META
$metadata
META
    valid_tag "$tag" || fail 'release or platform asset not found'
    case "$asset_id" in ''|*[!0-9]*) fail 'invalid release asset ID' ;; esac
    [ -z "$version" ] || [ "$version" = "$tag" ] || fail 'release tag mismatch'
    gh api --hostname github.com -H 'Accept: application/octet-stream' "$api/assets/$asset_id" > "$tmp/room" || fail 'asset download failed'
  else
    command -v python3 >/dev/null 2>&1 || fail 'install gh or python3 to read release metadata'
    curl -fsSL "https://api.github.com/$api/$selector" -o "$tmp/release.json" || fail 'release unavailable; for a private repository authenticate gh'
    python3 - "$tmp/release.json" "$asset" > "$tmp/metadata" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fp:
    release = json.load(fp)
matches = [a for a in release["assets"] if a["name"] == sys.argv[2]]
if len(matches) != 1:
    sys.exit("Missing or ambiguous platform asset")
print(release["tag_name"] + "\t" + (matches[0].get("digest") or ""))
PY
    IFS="$(printf '\t')" read -r tag digest < "$tmp/metadata"
    valid_tag "$tag" || fail 'invalid release tag'
    [ -z "$version" ] || [ "$version" = "$tag" ] || fail 'release tag mismatch'
    curl -fsSL "https://github.com/$repo/releases/download/$tag/$asset" -o "$tmp/room" || fail 'asset download failed'
  fi
  version=$tag
  case "$digest" in sha256:*) expected=${digest#sha256:} ;; *) fail 'GitHub release has no SHA-256 digest' ;; esac
fi
[ "${#expected}" -eq 64 ] || fail 'invalid SHA-256 digest'
case "$expected" in *[!a-f0-9]*) fail 'invalid SHA-256 digest' ;; esac
[ "$(hash_file "$tmp/room")" = "$expected" ] || fail 'SHA-256 digest mismatch'
mkdir -p "$destination"
target="$destination/room"
target_state() {
  [ ! -L "$target" ] || return 2
  [ -e "$target" ] || { echo missing; return; }
  [ -f "$target" ] || return 2
  if [ -x "$target" ] && [ "$(hash_file "$target")" = "$expected" ]; then echo same; else echo different; fi
}
state=$(target_state) || fail 'destination must be a regular file'
if [ "$state" = different ] && [ "$replace" != 1 ]; then fail 'existing binary differs or is not executable; use --replace'; fi
if [ "$state" != same ]; then
  stage_dir=$(mktemp -d "$destination/.room-install.XXXXXXXX")
  stage="$stage_dir/room"
  cp "$tmp/room" "$stage"
  chmod 755 "$stage"
  # Passing the parent directory pins the final basename to 'room'. link(2) can never replace it.
  if ! ln "$stage" "$destination/" 2>/dev/null; then
    state=$(target_state) || fail 'destination must be a regular file'
    case "$state" in
      same) ;;
      different)
        [ "$replace" = 1 ] || fail 'existing binary differs or is not executable; use --replace'
        mv -f "$stage" "$destination/" ;;
      *) fail 'could not atomically install the executable in this directory' ;;
    esac
  fi
fi
[ -x "$target" ] || fail 'installed file is not executable; check the destination permissions'
printf 'Room %s available at %s\n' "$version" "$target"
if [ "$skills" = 1 ]; then
  "$target" skill install >/dev/null || fail 'Room is installed but skill setup failed.'
  echo 'Reload your agent (Pi: /reload), then ask Room to find a peer to review your changes.'
fi
case ":${PATH:-}:" in
  *":$destination:"*) ;;
  *) printf 'Add %s to PATH to run room by name.\n' "$destination" ;;
esac
