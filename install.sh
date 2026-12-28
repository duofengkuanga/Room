#!/bin/sh
set -eu

usage() {
  cat <<'USAGE'
Install Room on an Apple Silicon Mac from a verified GitHub release.
  sh install.sh [--user | --install-dir /absolute/bin] [--version vX.Y.Z]
  Use --agents codex,agy,pi,opencode to select integrations, or --agents none to clear them.
  A terminal prompts for a selection. Press Enter to keep the current selection.
  A new installation defaults to codex,agy. Non-interactive installs keep this
  default or the saved selection. --binary-only leaves chat settings untouched.
  --with-skills explicitly enables chat setup. The default directory is ~/.local/bin.
  --replace allows replacement of a different existing room binary.
  ROOM_INSTALL_DIR, ROOM_VERSION, ROOM_ASSET_DIR, ROOM_INSTALL_SKILLS=0|1 are also supported.
  For an offline release use --asset-dir DIR --version TAG. Place the asset
  and its .sha256 in DIR/TAG/.
USAGE
}
fail() { echo "room install: $*" >&2; exit 1; }
destination=${ROOM_INSTALL_DIR:-}
version=${ROOM_VERSION:-}
skills=${ROOM_INSTALL_SKILLS:-1}
skills_option=
agents=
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
    --agents)
      [ "$#" -gt 1 ] && [ -n "$2" ] || fail '--agents needs comma-separated names or none'
      [ -z "$agents" ] || fail 'provide --agents only once'
      agents=$2
      shift ;;
    --with-skills|--binary-only)
      [ -z "$skills_option" ] || [ "$skills_option" = "$1" ] || fail 'choose --with-skills or --binary-only'
      skills_option=$1 ;;
    --replace) replace=1 ;;
    *) fail "unknown option $1" ;;
  esac
  shift
done
if [ -z "$destination" ]; then destination="$HOME/.local/bin"; fi
case "$destination" in /*) ;; *) fail 'install directory must be an absolute path' ;; esac
while [ "$destination" != / ] && [ "${destination%/}" != "$destination" ]; do
  destination=${destination%/}
done
case "$skills" in 0|1) ;; *) fail 'ROOM_INSTALL_SKILLS must be 0 or 1' ;; esac
case "$skills_option" in --with-skills) skills=1 ;; --binary-only) skills=0 ;; esac
normalize_agents() {
  printf '%s\n' "$1" | LC_ALL=C awk -F, '
    NR != 1 || !NF {exit 1}
    {
      for (i = 1; i <= NF; i++) {
        gsub(/^[ \t]+|[ \t]+$/, "", $i)
        if (NF == 1 && $i == "none") {print "none"; next}
        if ($i !~ /^(codex|agy|pi|opencode)$/ || seen[$i]++) exit 1
        printf "%s%s", (i > 1 ? "," : ""), $i
      }
    }
  '
}
if [ -n "$agents" ]; then
  [ "$skills" = 1 ] || fail '--agents requires chat setup; remove --binary-only or enable --with-skills'
  agents=$(normalize_agents "$agents") || fail 'choose unique comma-separated names from codex,agy,pi,opencode, or none'
fi
[ -z "${CLAUDECODE:-}${CLAUDE_CODE_ENTRYPOINT:-}${CLAUDE_CODE_SESSION_ID:-}" ] || fail 'Claude Code is excluded.'
[ "$(uname -s)" = Darwin ] || fail 'Room requires an Apple Silicon Mac.'
[ "$(uname -m)" = arm64 ] || fail 'Room requires an Apple Silicon Mac running a native arm64 shell. On Apple Silicon, reopen your terminal without Rosetta.'
asset=room-darwin-arm64
repo=duofengkuanga/Room

valid_tag() {
  number='(0|[1-9][0-9]*)'
  pre="($number|[0-9]*[A-Za-z-][A-Za-z0-9-]*)"
  build='[A-Za-z0-9-]+'
  printf '%s\n' "$1" | LC_ALL=C grep -Eq "^v$number[.]$number[.]$number(-$pre([.]$pre)*)?([+]$build([.]$build)*)?$" &&
    [ "$(printf '%s' "$1" | wc -l | tr -d ' ')" = 0 ]
}
urlencode_tag() {
  printf '%s' "$1" | sed 's/+/%2B/g'
}
if [ -n "$version" ]; then
  version="v${version#v}"
  valid_tag "$version" || fail 'invalid release tag'
  if [ "$skills" = 1 ]; then
    case "$version" in
      v0.0.*|v0.1.[012]|v0.1.[012][-+]*)
        fail "Room $version predates agent selection; use its tagged install.sh or --binary-only" ;;
    esac
  fi
  selector="tags/$(urlencode_tag "$version")"
else
  selector=latest
fi
hash_file() {
  shasum -a 256 "$1" | awk '{ print $1 }'
}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/room-install.XXXXXXXX")
stage_dir=
cleanup() { [ -z "$stage_dir" ] || rm -rf "$stage_dir"; rm -rf "$tmp"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
download_public() {
  releases="https://github.com/$repo/releases"
  if [ -z "$version" ]; then
    redirect=$(curl -qfsSI --proto '=https' -o /dev/null -w '%{redirect_url}' "$releases/latest") || fail 'could not locate latest release'
    case "$redirect" in
      "$releases/tag/"*) version=${redirect#"$releases/tag/"} ;;
      *) fail 'unexpected latest release redirect' ;;
    esac
    version=$(printf '%s' "$version" | sed 's/%2[Bb]/+/g')
    valid_tag "$version" || fail 'invalid release tag in redirect'
  fi
  url="$releases/download/$(urlencode_tag "$version")/$asset"
  curl -qfsSL --proto '=https' --proto-redir '=https' -o "$tmp/room.sha256" "$url.sha256" || fail 'release checksum unavailable'
  expected=$(awk -v asset="$asset" 'NR != 1 || NF != 2 || $2 != asset { exit 1 } { print tolower($1) }' "$tmp/room.sha256") || fail 'invalid release checksum file'
  curl -qfsSL --proto '=https' --proto-redir '=https' -o "$tmp/room" "$url" || fail 'asset download failed'
}
if [ -n "$asset_dir" ]; then
  [ -n "$version" ] || fail 'offline installation requires a version'
  cp "$asset_dir/$version/$asset" "$tmp/room" || fail 'offline asset missing'
  expected=$(awk 'NR==1 {print tolower($1)}' "$asset_dir/$version/$asset.sha256") || fail 'offline checksum missing'
elif command -v gh >/dev/null 2>&1 && gh auth status --hostname github.com >/dev/null 2>&1; then
  api="repos/$repo/releases"
  gh_ok=0
  if metadata=$(gh api --hostname github.com "$api/$selector" --jq ". as \$r | .assets[] | select(.name==\"$asset\") | [\$r.tag_name,(.id|tostring),.digest] | @tsv" 2>/dev/null); then
    IFS="$(printf '\t')" read -r tag asset_id digest <<META
$metadata
META
    if valid_tag "$tag" && [ -n "$asset_id" ] && case "$asset_id" in *[!0-9]*) false ;; *) true ;; esac &&
       ([ -z "$version" ] || [ "$version" = "$tag" ]) &&
       case "$digest" in sha256:*) true ;; *) false ;; esac &&
       gh api --hostname github.com -H 'Accept: application/octet-stream' "$api/assets/$asset_id" > "$tmp/room" 2>/dev/null; then
      version=$tag
      expected=$(printf '%s' "${digest#sha256:}" | tr '[:upper:]' '[:lower:]')
      gh_ok=1
    fi
  fi
  if [ "$gh_ok" != 1 ]; then
    download_public
  fi
else
  download_public
fi
[ "${#expected}" -eq 64 ] || fail 'invalid SHA-256 digest'
case "$expected" in *[!a-f0-9]*) fail 'invalid SHA-256 digest' ;; esac
[ "$(hash_file "$tmp/room")" = "$expected" ] || fail 'SHA-256 digest mismatch'
target="$destination/room"
target_state() {
  [ ! -L "$target" ] || return 2
  [ -e "$target" ] || { echo missing; return; }
  [ -f "$target" ] || return 2
  if [ -x "$target" ] && [ "$(hash_file "$target")" = "$expected" ]; then echo same; else echo different; fi
}
state=$(target_state) || fail 'destination must be a regular file'
if [ "$state" = different ] && [ "$replace" != 1 ]; then fail 'existing binary differs or is not executable; use --replace'; fi
if [ "$skills" = 1 ]; then
  case "$version" in
    v0.0.*|v0.1.[012]|v0.1.[012][-+]*)
      fail "Room $version predates agent selection; use its tagged install.sh or --binary-only" ;;
  esac
  if [ -z "$agents" ] && [ -z "${CI:-}" ] && [ -t 2 ]; then
    # A background job can inherit a terminal on stderr. Only its foreground process group may read it.
    case "$(/bin/ps -o stat= -p "$$" 2>/dev/null || true)" in
    *+*)
      chmod 755 "$tmp/room"
      agents=$(ROOM_RUNTIME_CACHE="$tmp/runtime" "$tmp/room" agents --pick </dev/tty) || fail 'installation cancelled'
      [ -n "$agents" ] || fail 'installation cancelled'
      agents=$(normalize_agents "$agents") || fail 'release reported an invalid agent selection'
      ;;
    esac
  fi
fi
mkdir -p "$destination"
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
  set -- skill install
  if [ -n "$agents" ]; then set -- "$@" --agents "$agents"; fi
  "$target" "$@" </dev/null >/dev/null || fail 'Room is installed but skill setup failed.'
  echo 'Manage your integrations with room agents. Reload selected hosts to use Room.'
fi
case ":${PATH:-}:" in
  *":$destination:"*) ;;
  *) printf 'Add %s to PATH to run room by name.\n' "$destination" ;;
esac
