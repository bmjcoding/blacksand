#!/bin/sh
# Builds the agent-tools image: Claude Code, Codex, Grok Build, Muse Code and
# Antigravity (agy) for linux/arm64, each from its vendor's own channel,
# checksum-pinned, in one layer with nothing else. A run mounts it read-only
# (an image volume at /opt/agent-tools) on top of the agent image, so the
# agent's root filesystem stays the pinned base image. Each binary is on
# bin/ under the name its adapter calls; Codex keeps its package's layout
# (bin/codex links to it, as Codex's own installer links it).
#
#   sh agent-tools.sh OUT_DIR      writes OUT_DIR/agent-tools.oci.tar and prints its manifest digest
#
# Then, on a k3s node (an import names the image by tag only; the kubelet
# looks an image up by the digest a Pod names, so add that name too):
#   sudo k3s ctr -n k8s.io images import OUT_DIR/agent-tools.oci.tar
#   sudo k3s ctr -n k8s.io images tag blacksand.local/agent-tools:TAG blacksand.local/agent-tools@sha256:DIGEST
#   sudo k3s ctr -n k8s.io images label blacksand.local/agent-tools@sha256:DIGEST io.cri-containerd.image=managed
# and run with --tools-image blacksand.local/agent-tools@sha256:DIGEST. On EKS, push it to a
# private registry instead and use the digest the registry reports.
#
# What this script checks: every download against a SHA-256 pinned below. It
# does no signature checking of its own and runs nothing it downloads, so the
# pins carry the trust, and a pin is only changed in a commit whose approver
# first checks it as below. "Signature" means a vendor signature checked
# against a pinned key or identity; "hash only" means the vendor publishes no
# signature on that channel, so the pin is the vendor's own published hash,
# fetched over HTTPS from the vendor. Each version is the one the k3s testbed
# proved (2026-12-13), checked there the same way.
# - Claude Code 2.1.346 (downloads.claude.ai). Signature: manifest.json.sig by
#   Anthropic's release key 31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE
#   (the fingerprint code.claude.com/docs/en/setup publishes), checked with
#   `gpg --verify manifest.json.sig manifest.json`; the pin is the signed
#   manifest's linux-arm64 checksum.
# - Codex 0.177.3 (GitHub release rust-v0.177.3). Signature:
#   codex-package-aarch64-unknown-linux-musl.tar.gz.sigstore, Sigstore keyless,
#   checked with `cosign verify-blob --bundle ASSET.sigstore
#   --certificate-identity https://github.com/openai/codex/.github/workflows/rust-release.yml@refs/tags/rust-v0.177.3
#   --certificate-oidc-issuer https://token.actions.githubusercontent.com ASSET`
#   (certificate chain and Rekor too); the pin is the package's SHA-256, which
#   equals GitHub's published digest.
# - Grok Build 2.0.15 (x.ai's unified stable feed). Hash only: the feed
#   publishes agent-host-2.0.15-linux-aarch64.sha256 and no signature.
# - Muse Code 1.4.28-R10562.1 (Meta's muse-stable channel, lookaside.facebook.com).
#   Hash only: the release manifest's aarch64_linux sha256 (no signature
#   offered). The binary is used directly, without Meta's self-updating launcher.
# - Antigravity CLI agy 1.5.29 (GitHub release, google-antigravity/antigravity-cli).
#   Hash only: GitHub's asset digest for agy_cli_linux_arm64.tar.gz (no
#   signature or attestation published).
# Needs: curl, sha256sum, tar (GNU), gzip. Linux only.
set -eu

CLAUDE_VERSION=2.1.346
CLAUDE_SHA256=da5e5a2b886c5d1322ceaeb7f187007f7fb43bed5420e570d8de7f136d2f9efb
CODEX_TAG=rust-v0.177.3
CODEX_VERSION=0.177.3
CODEX_PACKAGE_SHA256=a2cc80cb84f729216d0c52304acb358cde6f0899b15306bbc81e995ecee55002
GROK_VERSION=2.0.15
GROK_SHA256=97ab22d444ff3a30ec7ac54dd51b52eb6af8bc86679122c4d670be498efd8eb7
MUSE_VERSION=1.4.28-R10562.1
MUSE_SHA256=393b3b966506ea0d6576ac3e7dc0327873d1c1fb2845561033061a631b708246
AGY_VERSION=1.5.29
AGY_SHA256=b9669b72775e0fe604ae71389b2b4fd34bf4a0dc8ed4edae7806349a677a6a20
NAME=blacksand.local/agent-tools

out=${1:?usage: agent-tools.sh OUT_DIR}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out" "$work/root/bin" "$work/root/codex" "$work/oci/blobs/sha256"

check() { # FILE SHA256
  actual=$(sha256sum "$1" | cut -d' ' -f1)
  [ "$actual" = "$2" ] || { echo "agent-tools: $1 is $actual, expected $2" >&2; exit 1; }
}
get() { # URL FILE SHA256
  curl -fsSL --proto '=https' --retry 3 -o "$2" "$1"
  check "$2" "$3"
}

echo "Claude Code $CLAUDE_VERSION" >&2
get "https://downloads.claude.ai/claude-code-releases/$CLAUDE_VERSION/linux-arm64/claude" "$work/root/bin/claude" "$CLAUDE_SHA256"

echo "Codex $CODEX_VERSION" >&2
get "https://github.com/openai/codex/releases/download/$CODEX_TAG/codex-package-aarch64-unknown-linux-musl.tar.gz" "$work/codex.tar.gz" "$CODEX_PACKAGE_SHA256"
tar -xzf "$work/codex.tar.gz" -C "$work/root/codex" --no-same-owner
[ -f "$work/root/codex/bin/codex" ] || { echo "agent-tools: the Codex package has no bin/codex" >&2; exit 1; }
ln -s ../codex/bin/codex "$work/root/bin/codex"

echo "Grok Build $GROK_VERSION" >&2
get "https://x.ai/cli/unified/agent-host-$GROK_VERSION-linux-aarch64" "$work/root/bin/grok" "$GROK_SHA256"

echo "Muse Code $MUSE_VERSION" >&2
get "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=$MUSE_VERSION&file=muse-aarch64-linux" "$work/root/bin/muse" "$MUSE_SHA256"

echo "Antigravity CLI $AGY_VERSION" >&2
get "https://github.com/google-antigravity/antigravity-cli/releases/download/$AGY_VERSION/agy_cli_linux_arm64.tar.gz" "$work/agy.tar.gz" "$AGY_SHA256"
mkdir "$work/agy"
tar -xzf "$work/agy.tar.gz" -C "$work/agy" --no-same-owner antigravity
mv "$work/agy/antigravity" "$work/root/bin/agy"

# Nobody but the owner writes (the mount is read-only too): directories 0755, files keep their execute bits, entry points 0555.
chmod -R u=rwX,go=rX "$work/root"
chmod 0555 "$work/root/bin/claude" "$work/root/bin/grok" "$work/root/bin/muse" "$work/root/bin/agy" "$work/root/codex/bin/codex"

# One reproducible layer: sorted names, fixed times and owners, no gzip timestamp.
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=posix --pax-option=delete=atime,delete=ctime -C "$work/root" -cf "$work/layer.tar" bin codex
diff_id=$(sha256sum "$work/layer.tar" | cut -d' ' -f1)
gzip -n -9 "$work/layer.tar"
blob() { # FILE -> moves it into the layout, prints "digest size"
  digest=$(sha256sum "$1" | cut -d' ' -f1)
  size=$(wc -c < "$1" | tr -d ' ')
  mv "$1" "$work/oci/blobs/sha256/$digest"
  echo "$digest $size"
}
read -r layer layer_size <<EOF
$(blob "$work/layer.tar.gz")
EOF
printf '{"architecture":"arm64","os":"linux","config":{"Labels":{"claude-code":"%s","codex":"%s","grok-build":"%s","muse-code":"%s","agy":"%s"}},"rootfs":{"type":"layers","diff_ids":["sha256:%s"]}}' \
  "$CLAUDE_VERSION" "$CODEX_VERSION" "$GROK_VERSION" "$MUSE_VERSION" "$AGY_VERSION" "$diff_id" > "$work/config.json"
read -r config config_size <<EOF
$(blob "$work/config.json")
EOF
printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":"sha256:%s","size":%s},"layers":[{"mediaType":"application/vnd.oci.image.layer.v1.tar+gzip","digest":"sha256:%s","size":%s}]}' "$config" "$config_size" "$layer" "$layer_size" > "$work/manifest.json"
read -r manifest manifest_size <<EOF
$(blob "$work/manifest.json")
EOF
tag="claude-$CLAUDE_VERSION-codex-$CODEX_VERSION-grok-$GROK_VERSION-muse-$MUSE_VERSION-agy-$AGY_VERSION"
printf '{"schemaVersion":2,"manifests":[{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"sha256:%s","size":%s,"platform":{"architecture":"arm64","os":"linux"},"annotations":{"org.opencontainers.image.ref.name":"%s:%s"}}]}' "$manifest" "$manifest_size" "$NAME" "$tag" > "$work/oci/index.json"
printf '{"imageLayoutVersion":"1.0.0"}' > "$work/oci/oci-layout"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$work/oci" -cf "$out/agent-tools.oci.tar" oci-layout index.json blobs
echo "$NAME@sha256:$manifest"
