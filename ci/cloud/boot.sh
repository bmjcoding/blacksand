#!/usr/bin/env bash
# What a CI machine is, decided at boot, as root, on every image ci/images/*.sh
# builds (its systemd unit or LaunchDaemon runs this once):
#   a guest: a Tart VM given a ci-in folder, or an EC2 instance whose user data
#     has no role (the launcher wrote it): ci/guest/start.sh runs the one job;
#   the cloud launcher, or the signer: an EC2 instance whose user data (from its
#     launch template, written from the operator's infrastructure configuration) is
#     {"role": "launcher" | "signer", "bucket", "region", "deadlineSeconds",
#      "program": {"key": "bootstrap/<name>.tar.gz", "sha256": "<hex>"}, "config": {...}}.
#     It fetches the program (a `git archive` of a commit the owner verified:
#     ci/ and src/trust/) from the bucket, refuses it unless its SHA-256 is the
#     one the launch template names, and runs it as the unprivileged user ci.
#     When that ends, however it ends, it sets its own group to 0, so a crash
#     never leaves a machine running.
set -euo pipefail
umask 077
# Only its tests set BLACKSAND_CI_TEST: a folder whose bin/ stands in for the machine's programs, and whose home/ is
# the working folder. Nothing at boot sets it.
export PATH="${BLACKSAND_CI_TEST:+$BLACKSAND_CI_TEST/bin:}/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
here=$(cd "$(dirname "$0")" && pwd)

if [ "$(uname -s)" = Darwin ]; then exec "$here/start.sh"; fi

imds=$(curl -fsS --max-time 10 -X PUT -H "X-aws-ec2-metadata-token-ttl-seconds: 300" http://169.254.169.254/latest/api/token 2>/dev/null || true)
data=$(mktemp)
if [ -z "$imds" ] || ! curl -fsS --max-time 10 -H "X-aws-ec2-metadata-token: $imds" http://169.254.169.254/latest/user-data > "$data" 2>/dev/null; then
  exec "$here/start.sh" # a Tart guest: no metadata service
fi
role=$(jq -r '.role // "guest"' "$data")
case "$role" in
  guest) exec "$here/start.sh" ;;
  launcher | signer) ;;
  *) echo "unknown role: $role" >&2; exit 1 ;;
esac

export AWS_REGION AWS_PAGER=""
AWS_REGION=$(jq -er .region "$data")
bucket=$(jq -er .bucket "$data")
program=$(jq -er .program.key "$data")
want=$(jq -er .program.sha256 "$data")
group=$(jq -er 'if .role == "launcher" then .config.ec2.group else .config.group end' "$data")
# The watchdog: however the program stalls, it's stopped after this long, and the group goes to 0 below.
deadline=$(jq -er '.deadlineSeconds' "$data")
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "the launch template names no program digest" >&2; exit 1; }
[[ "$deadline" =~ ^[1-9][0-9]{0,5}$ ]] || { echo "the launch template names no deadline" >&2; exit 1; }

off() { aws autoscaling set-desired-capacity --auto-scaling-group-name "$group" --desired-capacity 0 || true; }
trap off EXIT

home=/opt/blacksand-ci
[ -z "${BLACKSAND_CI_TEST:-}" ] || home=$BLACKSAND_CI_TEST/home
rm -rf "$home"
mkdir -p "$home/program" "$home/state"
# Root's folder, which ci may pass through (umask 077 made it 700): the program is readable to all, the
# configuration and state are ci's alone.
chmod 711 "$home"
aws s3 cp --only-show-errors "s3://$bucket/$program" "$home/program.tar.gz"
echo "$want  $home/program.tar.gz" | sha256sum -c --quiet - || { echo "the program isn't the one the launch template names" >&2; exit 1; }
tar -xzf "$home/program.tar.gz" -C "$home/program" --no-same-owner
jq -e .config "$data" > "$home/config.json"
chown -R ci "$home/state" "$home/config.json"
chmod 700 "$home/state"
chmod 600 "$home/config.json"
chmod -R a+rX "$home/program"
cd "$home/program"
# Root's timeout runs the program as ci, sends it TERM at the deadline (the signer revokes its token on TERM), and
# KILL 30 seconds later; then this script sets the group to 0 (trap off).
status=0
if [ "$role" = launcher ]; then
  timeout --kill-after=30 "$deadline" runuser -u ci -- node ci/launcher/main.ts run --config "$home/config.json" || status=$?
else
  timeout --kill-after=30 "$deadline" runuser -u ci -- bash ci/signer/sign.sh "$home/config.json" || status=$?
fi
[ "$status" != 124 ] || echo "$role ran past its deadline of ${deadline}s and was stopped" >&2
exit "$status"
