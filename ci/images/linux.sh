#!/usr/bin/env bash
# Builds a Linux CI image from an upstream image pinned by digest and at least
# 24 hours old: the Mac site's Tart base image (linux-arm64), or a cloud
# image (linux-x64 or linux-arm64) that boots as a guest, the cloud launcher or
# the signer (ci/cloud/boot.sh decides at boot). Nothing a job leaves behind
# becomes part of an image: each build starts from the upstream image and this
# script alone. An operator runs it, from a checkout `blacksand verify` passes:
#
#   ci/images/linux.sh print
#     Prints the script that runs as root inside the build machine.
#   ci/images/linux.sh tart --from ghcr.io/cirruslabs/ubuntu@sha256:<digest> --name NAME
#     On the Mac site, as the ci user. NAME is the base image the site's
#     configuration then names (tart.images."linux-arm64").
#   ci/images/linux.sh ec2 --from AMI-NAME --publisher ACCOUNT --template BUILDER --name NAME
#     With an operator's cloud sign-in. AMI-NAME is the upstream image's exact,
#     dated name (Canonical's serial is in it), ACCOUNT its publisher's account
#     (an input, never written here), BUILDER a launch template for the build
#     machine (from the operator's infrastructure configuration: its own subnet, no
#     inbound rule, stop on shutdown). It prints the new AMI's id.
#
# The packages come from the upstream image's own Ubuntu archive at build time;
# Node, git and the AWS CLI are pinned below by SHA-256: Ubuntu's git (2.43) is under the jobs' floor.
set -euo pipefail

NODE=v26.15.0   # nodejs.org's SHASUMS256.txt for v26.15.0 (2026-12-09), gpgv-verified 2026-12-14
NODE_SHA256_X64=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6
NODE_SHA256_ARM64=9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af
AWSCLI=2.39.7   # awscli.amazonaws.com's versioned installers, hashed 2026-11-10
AWSCLI_SHA256_X64=707a900fde102f486d92e79f979493c747f475b9e2b94f2a42687d5d95129fb7
AWSCLI_SHA256_ARM64=d64bf764ce41165ba16fa48372d46ecef50583a4621226e89e6269af8031e1c0
GIT=2.56.0      # kernel.org's sha256sums.asc, released 2026-09-28; the jobs need 2.55.0 or later
GIT_SHA256=26c56c296b38c0695b26fa95f475f1d01704d2d38e73465ca30b0b2f5dc789d3
MIN_AGE=86400

die() { echo "linux.sh: $*" >&2; exit 1; }
here=$(cd "$(dirname "$0")/.." && pwd)
target=${1:-}; shift || true
from='' name='' publisher='' template=''
while [ $# -gt 0 ]; do
  case "$1" in
    --from) from=$2 ;; --name) name=$2 ;; --publisher) publisher=$2 ;; --template) template=$2 ;;
    *) die "unknown argument $1" ;;
  esac
  shift 2
done
[ "$target" = print ] || [[ "$name" =~ ^[A-Za-z0-9._-]{1,100}$ ]] || die "--name: letters, digits, . _ -"

# What runs inside the build machine, as root: everything a guest, the launcher and the signer need.
provision() {
  cat <<'EOF'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
arch=$(dpkg --print-architecture)
apt-get update -qq
# git, jq, curl, a C toolchain, pkg-config and Rust (upstream's build), libsecret and ImageMagick (its Linux
# packager's prerequisites), shellcheck (the checks job), iptables (a cloud guest's metadata rule), openssl
# (the signer's App token), and Chromium's system libraries for Playwright's headless browser tests.
apt-get install -y -qq --no-install-recommends jq curl ca-certificates xz-utils unzip build-essential pkg-config \
  rustc cargo libsecret-1-dev imagemagick shellcheck iptables openssl util-linux e2fsprogs \
  libcurl4-openssl-dev libssl-dev zlib1g-dev libexpat1-dev \
  libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 \
  libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0t64 fonts-liberation
case "$arch" in amd64) node_arch=x64; node_sha=$NODE_SHA256_X64; aws_arch=x86_64; aws_sha=$AWSCLI_SHA256_X64 ;;
  arm64) node_arch=arm64; node_sha=$NODE_SHA256_ARM64; aws_arch=aarch64; aws_sha=$AWSCLI_SHA256_ARM64 ;;
  *) echo "unsupported architecture $arch" >&2; exit 1 ;; esac
tmp=$(mktemp -d)
curl -fsSL --max-time 600 -o "$tmp/node.tar.xz" "https://nodejs.org/dist/$NODE/node-$NODE-linux-$node_arch.tar.xz"
echo "$node_sha  $tmp/node.tar.xz" | sha256sum -c -
tar -xJf "$tmp/node.tar.xz" -C /usr/local --strip-components=1 --no-same-owner
# git, from its release pinned by SHA-256 (kernel.org's sha256sums.asc), into /usr/local, which the jobs' PATH puts first.
curl -fsSL --max-time 600 -o "$tmp/git.tar.xz" "https://mirrors.edge.kernel.org/pub/software/scm/git/git-$GIT.tar.xz"
echo "$GIT_SHA256  $tmp/git.tar.xz" | sha256sum -c -
tar -xJf "$tmp/git.tar.xz" -C "$tmp" --no-same-owner
make -s -C "$tmp/git-$GIT" -j"$(nproc)" prefix=/usr/local NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_PERL=YesPlease NO_PYTHON=YesPlease all install >/dev/null
curl -fsSL --max-time 600 -o "$tmp/awscli.zip" "https://awscli.amazonaws.com/awscli-exe-linux-$aws_arch-$AWSCLI.zip"
echo "$aws_sha  $tmp/awscli.zip" | sha256sum -c -
unzip -q "$tmp/awscli.zip" -d "$tmp" && "$tmp/aws/install" --update
rm -rf "$tmp"
# ci-job runs jobs (no sudo, no group with any); ci runs the launcher or the signer.
id ci-job >/dev/null 2>&1 || useradd --create-home --shell /bin/bash ci-job
id ci >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin ci
# git's floor, as the jobs' own git adapter has it (tooling/blacksand-t3/lib/git.mjs GIT_MIN, install.sh git_problem):
# below it, every job that runs git through that adapter refuses. Checked as ci-job, with the jobs' own PATH.
git_floor() {
  local re='^git version ([0-9]+)\.([0-9]+)(\.([0-9]+))?' have
  [[ "$1" =~ $re ]] || { echo "can't read git's version (${1:-nothing})" >&2; return 1; }
  have=$((10#${BASH_REMATCH[1]} * 1000000 + 10#${BASH_REMATCH[2]} * 1000 + 10#${BASH_REMATCH[4]:-0}))
  [ "$have" -ge $((2 * 1000000 + 55 * 1000)) ] || { echo "${BASH_REMATCH[0]} is under the jobs' floor, 2.55.0" >&2; return 1; }
}
git_floor "$(runuser -u ci-job -- env -i PATH=/usr/local/bin:/usr/bin:/bin git --version)"
[ "$(runuser -u ci-job -- env -i PATH=/usr/local/bin:/usr/bin:/bin node --version)" = "$NODE" ] || { echo "ci-job's node isn't $NODE" >&2; exit 1; }
install -d -m 755 /usr/local/libexec/blacksand-ci
install -m 755 /tmp/ci/guest/start.sh /tmp/ci/cloud/boot.sh /usr/local/libexec/blacksand-ci/
cat > /etc/systemd/system/blacksand-ci.service <<'UNIT'
[Unit]
Description=Blacksand CI: this machine's one job, or the launcher, or the signer
After=network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/libexec/blacksand-ci/boot.sh
StandardOutput=journal+console
[Install]
WantedBy=multi-user.target
UNIT
systemctl enable blacksand-ci.service
# No way in: no SSH server.
systemctl disable --now ssh.service ssh.socket 2>/dev/null || true
# The upstream image's logins can't be a way from ci-job to root: their passwords locked, their passwordless sudo
# rules gone, and the build fails if any rule letting anyone sudo without a password remains.
for user in admin ubuntu; do id "$user" >/dev/null 2>&1 && passwd -l "$user"; done
rm -f /etc/sudoers.d/admin /etc/sudoers.d/90-cloud-init-users
if grep -rqs NOPASSWD /etc/sudoers /etc/sudoers.d; then echo "a passwordless sudo rule remains" >&2; exit 1; fi
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/ci /root/.bash_history
cloud-init clean --logs 2>/dev/null || true
EOF
}

# The script and the two files it installs, as one self-contained root script.
root_script() {
  printf 'GIT=%s\nGIT_SHA256=%s\n' "$GIT" "$GIT_SHA256"
  printf 'NODE=%s\nNODE_SHA256_X64=%s\nNODE_SHA256_ARM64=%s\nAWSCLI=%s\nAWSCLI_SHA256_X64=%s\nAWSCLI_SHA256_ARM64=%s\n' \
    "$NODE" "$NODE_SHA256_X64" "$NODE_SHA256_ARM64" "$AWSCLI" "$AWSCLI_SHA256_X64" "$AWSCLI_SHA256_ARM64"
  printf 'mkdir -p /tmp/ci/guest /tmp/ci/cloud\n'
  # Compressed: an instance's user data holds at most 16 KB.
  printf 'base64 -d <<"B64" | gunzip > /tmp/ci/guest/start.sh\n%s\nB64\n' "$(gzip -9c < "$here/guest/start.sh" | base64)"
  printf 'base64 -d <<"B64" | gunzip > /tmp/ci/cloud/boot.sh\n%s\nB64\n' "$(gzip -9c < "$here/cloud/boot.sh" | base64)"
  provision
}

case "$target" in
  # What runs as root in the build machine, to read before a build.
  print) root_script ;;
  tart)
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
  ec2)
    [ -n "$from" ] && [[ "$publisher" =~ ^[0-9]{12}$ ]] && [ -n "$template" ] || die "ec2 needs --from AMI-NAME --publisher ACCOUNT --template BUILDER"
    export AWS_PAGER=""
    found=$(aws ec2 describe-images --owners "$publisher" --filters "Name=name,Values=$from" --query 'Images[].[ImageId,CreationDate]' --output json)
    [ "$(jq length <<<"$found")" = 1 ] || die "$from names $(jq length <<<"$found") images from $publisher, not one"
    upstream=$(jq -r '.[0][0]' <<<"$found")
    created=$(jq -r '.[0][1]' <<<"$found")
    age=$(( $(date +%s) - $(date -u -d "$created" +%s 2>/dev/null || date -j -u -f %Y-%m-%dT%H:%M:%S "${created%.*}" +%s) ))
    [ "$age" -ge "$MIN_AGE" ] || die "$from was created $created, under 24 hours ago"
    data=$(mktemp)
    trap 'rm -f "$data"' EXIT
    { echo '#!/bin/bash'; root_script; echo 'poweroff'; } > "$data"
    builder=$(aws ec2 run-instances --launch-template "LaunchTemplateName=$template" --image-id "$upstream" --user-data "file://$data" \
      --query 'Instances[0].InstanceId' --output text)
    trap 'rm -f "$data"; aws ec2 terminate-instances --instance-ids "$builder" >/dev/null' EXIT
    aws ec2 wait instance-stopped --instance-ids "$builder"
    image=$(aws ec2 create-image --instance-id "$builder" --name "$name" --description "Blacksand CI, from $from" --query ImageId --output text)
    aws ec2 wait image-available --image-ids "$image"
    echo "$image"
    ;;
  *) die "usage: linux.sh tart --from ghcr.io/<image>@sha256:<digest> --name NAME | linux.sh ec2 --from AMI-NAME --publisher ACCOUNT --template BUILDER --name NAME" ;;
esac
