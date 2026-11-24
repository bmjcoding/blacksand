#!/usr/bin/env bash
# A guest's start-up script: runs once, as root, at boot (the image installs
# it: ci/images/linux.sh, ci/images/macos.sh). It takes the job's input, runs
# ci/run from the commit's own checkout as the unprivileged user ci-job, packs
# the outputs into one ustar archive (result.json, log, outputs/), hands the
# archive back and powers off. The guest holds no key: on the Mac site it has no
# credentials at all; in the cloud its instance role reaches only its own
# prefix, and only root may ask the metadata service for that role.
#
# Where the input is:
#   Tart (the Mac site): a read-only shared folder, ci-in; the output goes onto an
#     extra disk of a fixed size, which is the cap.
#   EC2: the instance's user data names the bucket; the input waits under the
#     instance's own prefix ("<site>/guests/<aws:userid>/in/"), and the archive
#     goes back there as out.tar. A root timer powers it off at the deadline,
#     and the launch template terminates it on shutdown.
set -euo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin

work=/var/ci
user=ci-job
os=$(uname -s)
rm -rf "$work"
mkdir -p "$work/in" "$work/needs"
# The job's user may pass through (to its outputs, needs and secret); in/ stays root's until it's gone.
chmod 711 "$work"

finish() {
  sync
  if [ "$os" = Darwin ]; then shutdown -h now; else systemctl poweroff; fi
}
trap finish EXIT

# --- The input --------------------------------------------------------------
mode=
if [ "$os" = Darwin ] && [ -f "/Volumes/My Shared Files/ci-in/job.json" ]; then
  mode=tart
  cp -R "/Volumes/My Shared Files/ci-in/." "$work/in/"
elif [ "$os" = Linux ]; then
  mkdir -p /mnt/shared
  if mount -t virtiofs -o ro com.apple.virtio-fs.automount /mnt/shared 2>/dev/null && [ -f /mnt/shared/ci-in/job.json ]; then
    mode=tart
    cp -R /mnt/shared/ci-in/. "$work/in/"
    umount /mnt/shared
  elif grep -qs "Amazon EC2" /sys/class/dmi/id/sys_vendor; then
    # EC2 says so in its firmware. A Tart guest started without a ci-in folder is the launcher's start-up probe.
    mode=ec2
  fi
fi
# No input: the launcher's start-up probe, which stops this guest itself. It stays up until then.
[ -n "$mode" ] || { echo "no input: staying up until stopped" >&2; trap - EXIT; exit 0; }

if [ "$mode" = ec2 ]; then
  # Only root may reach the metadata service, and with it the instance's role.
  iptables -I OUTPUT -d 169.254.169.254 -m owner ! --uid-owner 0 -j REJECT
  ip6tables -I OUTPUT -d fd00:ec2::254 -m owner ! --uid-owner 0 -j REJECT 2>/dev/null || true
  imds=$(curl -fsS --max-time 10 -X PUT -H "X-aws-ec2-metadata-token-ttl-seconds: 21600" http://169.254.169.254/latest/api/token)
  curl -fsS --max-time 10 -H "X-aws-ec2-metadata-token: $imds" http://169.254.169.254/latest/user-data > "$work/user-data.json"
  bucket=$(jq -er .bucket "$work/user-data.json")
  site=$(jq -er .site "$work/user-data.json")
  deadline=$(jq -er .deadline "$work/user-data.json")
  export AWS_REGION
  AWS_REGION=$(jq -er .region "$work/user-data.json")
  # The second reaper, beside the launcher's: power off at the deadline, whatever the job does.
  systemd-run --unit ci-deadline --on-active="$((deadline - $(date +%s)))s" systemctl poweroff
  prefix="$site/guests/$(aws sts get-caller-identity --query UserId --output text)"
  for _ in $(seq 1 60); do
    aws s3api head-object --bucket "$bucket" --key "$prefix/in.ready" >/dev/null 2>&1 && break
    sleep 10
  done
  aws s3 cp --only-show-errors --recursive "s3://$bucket/$prefix/in/" "$work/in/"
fi

job=$(jq -er .job "$work/in/job.json")
commit=$(jq -er .commit "$work/in/job.json")
deadline=$(jq -er .deadline "$work/in/job.json")
cap=$(jq -er .outputBytes "$work/in/job.json")
[[ "$job" =~ ^[a-z][a-z0-9-]{0,39}$ && "$commit" =~ ^[0-9a-f]{40}$ && "$deadline" =~ ^[0-9]+$ && "$cap" =~ ^[0-9]+$ ]] || { echo "job.json isn't valid" >&2; exit 1; }

# --- A size-capped output, and the job's checkout ---------------------------
out="$work/out"
mkdir -p "$out"
if [ "$os" = Darwin ]; then
  hdiutil create -quiet -size "${cap}b" -fs APFS -volname ci-out -type SPARSE "$work/out.sparseimage"
  hdiutil attach -quiet -nobrowse -owners on -mountpoint "$out" "$work/out.sparseimage"
else
  fallocate -l "$cap" "$work/out.img"
  mkfs.ext4 -q -m 0 "$work/out.img"
  mount -o loop,nosuid,nodev,noexec "$work/out.img" "$out"
fi
mkdir "$out/outputs"
chown "$user" "$out/outputs" "$work/needs"
home=$(eval echo "~$user")
src="$home/src"
as_job() { if [ "$os" = Darwin ]; then sudo -H -u "$user" "$@"; else runuser -u "$user" -- "$@"; fi; }
cp "$work/in/source.bundle" "$home/source.bundle"
chown "$user" "$home/source.bundle"
as_job git init -q "$src"
as_job git -C "$src" fetch -q "$home/source.bundle" '+refs/*:refs/bundle/*'
as_job git -C "$src" checkout -q --detach "$commit"
# The outputs of the jobs it needs. Root opens each archive (in/ is root's alone) and the job's user unpacks it from
# that stream: an archive is another job's, so hostile like any job. A failure is said at the top of the job's log.
: > "$out/log"
for tar in "$work/in/needs/"*.tar; do
  [ -f "$tar" ] || continue
  need=$(basename "$tar" .tar)
  as_job mkdir -p "$work/needs/$need"
  as_job tar -xf - -C "$work/needs/$need" --strip-components=1 outputs < "$tar" >> "$out/log" 2>&1 ||
    echo "ci/guest: the outputs of $need couldn't be unpacked" >> "$out/log"
  # Only files and folders arrive: a link (to the secret, say), a special file or a hard link is removed before the
  # job runs. The launcher refuses archives holding any (ci/launcher/record.ts); this holds even if one got through.
  removed=$(find "$work/needs/$need" \( ! -type f ! -type d \) -o \( -type f -links +1 \) | wc -l | tr -d ' ')
  find "$work/needs/$need" \( \( ! -type f ! -type d \) -o \( -type f -links +1 \) \) -exec rm -f {} + 2>/dev/null || true
  [ "$removed" = 0 ] || echo "ci/guest: removed $removed link(s) or special file(s) from the outputs of $need" >> "$out/log"
done
env=(HOME="$home" PATH="$home/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=C.UTF-8 CI=true
  CI_JOB="$job" CI_OUT="$out/outputs" CI_NEEDS="$work/needs" CI_COMMIT="$commit"
  CI_REF="$(jq -r '.ref // ""' "$work/in/job.json")" CI_BASE="$(jq -r '.base // ""' "$work/in/job.json")" CI_KEY="$(jq -r '.key // ""' "$work/in/job.json")")
# The signer's outcome records, when the launcher handed them over (report's tripwire): data, readable, not secret.
if [ -d "$work/in/outcomes" ]; then
  cp -R "$work/in/outcomes" "$work/outcomes"
  chmod -R a+rX "$work/outcomes"
  env+=(CI_SIGNER_OUTCOMES="$work/outcomes")
fi
if [ -f "$work/in/secret" ]; then
  install -m 400 -o "$user" "$work/in/secret" "$work/secret"
  env+=(CI_SECRET="$work/secret")
fi
while IFS= read -r -d '' pair; do env+=("$pair"); done < <(jq -j '.vars // {} | to_entries[] | "\(.key)=\(.value)\u0000"' "$work/in/job.json")
rm -rf "$work/in"

# --- The job ----------------------------------------------------------------
# Its own limit, two minutes inside the deadline, so the archive is written before anything kills the guest.
left=$((deadline - $(date +%s) - 120))
[ "$left" -gt 0 ] || left=1
status=0
# macOS has no timeout(1): perl's alarm does the same there.
if command -v timeout >/dev/null; then limit=(timeout "$left"); else limit=(perl -e 'alarm shift; exec @ARGV or exit 127' "$left"); fi
(cd "$src" && as_job env -i "${env[@]}" "${limit[@]}" ./ci/run "$job") >> "$out/log" 2>&1 || status=$?
printf '{"exit":%d}\n' "$status" > "$out/result.json"

# --- The archive back -------------------------------------------------------
archive="$work/out.tar"
export COPYFILE_DISABLE=1
tar --format=ustar -cf "$archive" -C "$out" result.json log outputs || true
if [ "$mode" = ec2 ]; then
  aws s3 cp --only-show-errors "$archive" "s3://$bucket/$prefix/out.tar"
elif [ "$os" = Darwin ]; then
  # The extra disk Tart attached is the one whole disk of exactly the size the launcher made.
  want=$(( (cap + 1048576 + 511) / 512 * 512 ))
  for disk in /dev/disk[0-9]*; do
    [[ "$disk" =~ ^/dev/disk[0-9]+$ ]] || continue
    size=$(diskutil info -plist "$disk" | plutil -extract TotalSize raw - 2>/dev/null || true)
    if [ "$size" = "$want" ]; then dd if="$archive" of="${disk/disk/rdisk}" bs=1m 2>/dev/null; break; fi
  done
else
  disk=$(lsblk -dnpo NAME,SIZE -b | awk -v want=$(( (cap + 1048576 + 511) / 512 * 512 )) '$2 == want { print $1; exit }')
  [ -n "$disk" ] && dd if="$archive" of="$disk" bs=1M conv=fsync status=none
fi
