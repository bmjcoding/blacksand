#!/usr/bin/env bash
# Builds the Mac site's macOS CI base image (macos-arm64) from an upstream Tart image
# pinned by digest and at least 24 hours old. Nothing a job leaves
# behind becomes part of it: each build starts from the upstream image and this
# script alone. There's no cloud macOS image: macOS jobs run on an owned Mac.
# An operator runs it on the Mac site, as the ci user, from a checkout `blacksand
# verify` passes:
#
#   ci/images/macos.sh print
#     Prints the script that runs as root inside the build VM.
#   ci/images/macos.sh tart --from ghcr.io/cirruslabs/macos-<release>-base@sha256:<digest> --name NAME
#     NAME is the base image the site's configuration then names (tart.images."macos-arm64").
#
# The upstream image brings the Command Line Tools and jq (macOS 15 and later);
# Node and git are pinned below by SHA-256: Apple's git (2.54) is under the jobs' floor.
set -euo pipefail

NODE=v26.15.0   # nodejs.org's SHASUMS256.txt for v26.15.0 (2026-12-09), gpgv-verified 2026-12-14
NODE_SHA256_ARM64=301ba5407ac685098145d542eebcba79937595064d4b65a57a94321821c2cf1f
GIT=2.56.0      # kernel.org's sha256sums.asc, released 2026-09-28; the jobs need 2.55.0 or later
GIT_SHA256=26c56c296b38c0695b26fa95f475f1d01704d2d38e73465ca30b0b2f5dc789d3
MIN_AGE=86400

die() { echo "macos.sh: $*" >&2; exit 1; }
here=$(cd "$(dirname "$0")/.." && pwd)
target=${1:-}; shift || true
from='' name=''
while [ $# -gt 0 ]; do
  case "$1" in
    --from) from=$2 ;; --name) name=$2 ;;
    *) die "unknown argument $1" ;;
  esac
  shift 2
done

root_script() {
  printf 'NODE=%s\nNODE_SHA256_ARM64=%s\nGIT=%s\nGIT_SHA256=%s\n' "$NODE" "$NODE_SHA256_ARM64" "$GIT" "$GIT_SHA256"
  printf 'mkdir -p /tmp/ci\n'
  printf 'base64 -D <<"B64" | gunzip > /tmp/ci/start.sh\n%s\nB64\n' "$(gzip -9c < "$here/guest/start.sh" | base64)"
  printf 'base64 -D <<"B64" | gunzip > /tmp/ci/boot.sh\n%s\nB64\n' "$(gzip -9c < "$here/cloud/boot.sh" | base64)"
  cat <<'EOF'
set -euo pipefail
command -v make >/dev/null && command -v jq >/dev/null || { echo "the upstream image lacks the Command Line Tools or jq" >&2; exit 1; }
tmp=$(mktemp -d)
curl -fsSL --max-time 600 -o "$tmp/node.tar.xz" "https://nodejs.org/dist/$NODE/node-$NODE-darwin-arm64.tar.xz"
echo "$NODE_SHA256_ARM64  $tmp/node.tar.xz" | shasum -a 256 -c -
mkdir -p /usr/local
tar -xJf "$tmp/node.tar.xz" -C /usr/local --strip-components=1 --no-same-owner
# git, from its release pinned by SHA-256 (kernel.org's sha256sums.asc), into /usr/local, which the jobs' PATH puts first.
curl -fsSL --max-time 600 -o "$tmp/git.tar.xz" "https://mirrors.edge.kernel.org/pub/software/scm/git/git-$GIT.tar.xz"
echo "$GIT_SHA256  $tmp/git.tar.xz" | shasum -a 256 -c -
tar -xJf "$tmp/git.tar.xz" -C "$tmp" --no-same-owner
make -s -C "$tmp/git-$GIT" -j"$(sysctl -n hw.ncpu)" prefix=/usr/local NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_PERL=YesPlease NO_PYTHON=YesPlease all install >/dev/null
rm -rf "$tmp"
# ci-job runs jobs: a standard user, not an administrator.
id ci-job >/dev/null 2>&1 || sysadminctl -addUser ci-job -fullName "CI job" -password "$(openssl rand -hex 32)" -home /Users/ci-job
createhomedir -c -u ci-job >/dev/null 2>&1 || true
# git's floor, as the jobs' own git adapter has it (tooling/blacksand-t3/lib/git.mjs GIT_MIN, install.sh git_problem):
# below it, every job that runs git through that adapter refuses. Checked as ci-job, with the jobs' own PATH.
git_floor() {
  local re='^git version ([0-9]+)\.([0-9]+)(\.([0-9]+))?' have
  [[ "$1" =~ $re ]] || { echo "can't read git's version (${1:-nothing})" >&2; return 1; }
  have=$((10#${BASH_REMATCH[1]} * 1000000 + 10#${BASH_REMATCH[2]} * 1000 + 10#${BASH_REMATCH[4]:-0}))
  [ "$have" -ge $((2 * 1000000 + 55 * 1000)) ] || { echo "${BASH_REMATCH[0]} is under the jobs' floor, 2.55.0" >&2; return 1; }
}
git_floor "$(sudo -u ci-job env -i PATH=/usr/local/bin:/usr/bin:/bin git --version)"
[ "$(sudo -u ci-job env -i PATH=/usr/local/bin:/usr/bin:/bin node --version)" = "$NODE" ] || { echo "ci-job's node isn't $NODE" >&2; exit 1; }
install -d -m 755 /usr/local/libexec/blacksand-ci
install -m 755 /tmp/ci/start.sh /tmp/ci/boot.sh /usr/local/libexec/blacksand-ci/
cat > /Library/LaunchDaemons/dev.blacksand.ci.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.blacksand.ci</string>
  <key>ProgramArguments</key><array><string>/usr/local/libexec/blacksand-ci/boot.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/var/log/blacksand-ci.log</string>
  <key>StandardErrorPath</key><string>/var/log/blacksand-ci.log</string>
</dict></plist>
PLIST
chmod 644 /Library/LaunchDaemons/dev.blacksand.ci.plist
# The upstream image's administrator (Tart's published admin/admin, with passwordless sudo) would be a way from ci-job
# to root: its password becomes a random one nobody keeps, its sudo rule goes, and the build fails if any rule
# letting anyone sudo without a password remains.
if id admin >/dev/null 2>&1; then dscl . -passwd /Users/admin "$(openssl rand -hex 32)"; fi
rm -f /etc/sudoers.d/admin
if grep -rqs NOPASSWD /etc/sudoers /etc/sudoers.d; then echo "a passwordless sudo rule remains" >&2; exit 1; fi
# No way in: no SSH server, no screen sharing.
launchctl disable system/com.openssh.sshd || true
launchctl disable system/com.apple.screensharing || true
rm -rf /tmp/ci
EOF
}

case "$target" in
  print) root_script ;;
  tart)
    [[ "$name" =~ ^[A-Za-z0-9._-]{1,100}$ ]] || die "--name: letters, digits, . _ -"
    [[ "$from" =~ ^ghcr\.io/([a-z0-9._/-]+)@sha256:([0-9a-f]{64})$ ]] || die "--from must be ghcr.io/<image>@sha256:<digest>"
    repo=${BASH_REMATCH[1]} digest=${BASH_REMATCH[2]}
    token=$(curl -fsS --max-time 30 "https://ghcr.io/token?scope=repository:$repo:pull" | jq -er .token)
    uploaded=$(curl -fsS --max-time 30 -H "Authorization: Bearer $token" -H "Accept: application/vnd.oci.image.manifest.v1+json" \
      "https://ghcr.io/v2/$repo/manifests/sha256:$digest" | jq -er '.annotations["org.cirruslabs.tart.upload-time"]')
    age=$(( $(date +%s) - $(date -j -u -f %Y-%m-%dT%H:%M:%SZ "$uploaded" +%s) ))
    [ "$age" -ge "$MIN_AGE" ] || die "$from was uploaded $uploaded, under 24 hours ago"
    build="$name-build"
    tart clone "$from" "$build"
    tart run --no-graphics "$build" &
    vm=$!
    trap 'tart stop "$build" --timeout 0 2>/dev/null || true; tart delete "$build" 2>/dev/null || true' EXIT
    for _ in $(seq 1 60); do tart exec "$build" true 2>/dev/null && break; sleep 5; done
    root_script | tart exec -i "$build" sudo bash -s
    tart stop "$build" --timeout 120
    wait "$vm" || true
    tart clone "$build" "$name"
    # The digest the launcher checks before each guest (ci/launcher/tart.ts imageDigest): the SHA-256 of this listing.
    vm="${TART_HOME:-$HOME/.tart}/vms/$name"
    digest=$(cd "$vm" && for file in config.json disk.img nvram.bin; do if [ -f "$file" ]; then shasum -a 256 "$file"; fi; done | shasum -a 256 | cut -d' ' -f1)
    echo "built Tart image $name from $from"
    echo "its digest: sha256:$digest (the site's configuration names both: tart.images.<platform> = {name, digest})"
    ;;
  *) die "usage: macos.sh print | macos.sh tart --from ghcr.io/<image>@sha256:<digest> --name NAME" ;;
esac
