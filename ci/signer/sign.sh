#!/usr/bin/env bash
# The signer: the only thing that can move a pin. It runs on its own machine
# (an Auto Scaling group of 0 or 1 with its own role, the only role that can
# read the evaluator's signing key and the push credential), started by a
# launcher that has a checked proposal, and it sets its own group back to 0 when
# it's done. It's evaluate.yml's commit job, with only the source of its secrets
# changed (Parameter Store, not the evaluator environment), and it trusts
# nothing it's given: a proposal is data. It never runs repository code: git
# plumbing builds the commit, with no checkout, hook, filter or attribute.
#
#   ci/signer/sign.sh CONFIG.json
#
# For each proposal (<prefix>/proposal.json and proposal.tar, from a launcher)
# it checks the repository and the branch; that main is still the exact commit
# the independent check saw; that the tree changes the pin file alone; that the
# channel is allowed; that the release tag is real upstream, names the pinned
# commit, and is newer than main's, or is main's own while only the provider
# CLIs move (the provider lane); and that the owner's publish switch is
# literally true; and, for a commit that moves the provider CLIs, that every
# listed machine has reported a commit that understands them. Then it signs with the evaluator's key, pushes fast-forward
# only (a plain push: if main moved, it isn't one, and fails), writes the
# outcome under signer/outcomes/ and removes the proposal.
# docs/ci/signer.md lists CONFIG's fields.
set -euo pipefail
umask 077

config=${1:?usage: sign.sh CONFIG.json}
here=$(cd "$(dirname "$0")" && pwd)
PIN=tooling/blacksand-t3/pin.json
cfg() { jq -er "$1" "$config"; }
# A transfer slower than 1 KB/s for a minute fails, so a stalled remote can't hold the signer (ci/cloud/boot.sh's
# watchdog bounds the whole run as well).
export AWS_REGION AWS_PAGER="" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=false
export GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=60
AWS_REGION=$(cfg .region)
bucket=$(cfg .bucket)
group=$(cfg .group)
name=$(cfg .repository.name)
url=$(cfg .repository.url)
branch=$(cfg .repository.branch)
upstream=$(cfg .upstream)
work=$(mktemp -d)

leave() {
  rm -rf "$work"
  aws autoscaling set-desired-capacity --auto-scaling-group-name "$group" --desired-capacity 0 || echo "couldn't set $group to 0" >&2
}
trap leave EXIT
# Stopped (boot.sh's watchdog sends TERM to the whole group): exit, so the traps above and below run.
trap 'exit 143' TERM INT

# A parameter's value as JSON: a string, exactly as stored.
param() { aws ssm get-parameter --name "$(cfg ".parameters.$1")" --with-decryption --query Parameter.Value --output json; }

# Fails, with the reason kept for the outcome.
refuse() {
  echo "$*" > "$work/reason"
  echo "refusing: $*" >&2
  exit 1
}

# The parts of a canonical release tag (src/trust/pin.ts isReleaseTag): major minor patch [date n].
tag_parts() {
  [[ "$1" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(nightly|preview)\.([0-9]{8})\.(0|[1-9][0-9]*))?$ ]] || return 1
  echo "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]} ${BASH_REMATCH[6]:-} ${BASH_REMATCH[7]:-}"
}

# -1, 0 or 1 for two numbers without leading zeros, at any length.
compare_numbers() {
  if [ "${#1}" != "${#2}" ]; then [ "${#1}" -lt "${#2}" ] && echo -1 || echo 1
  elif [[ "$1" < "$2" ]]; then echo -1
  elif [[ "$1" > "$2" ]]; then echo 1
  else echo 0; fi
}

# Whether release tag $1 is newer than $2, as src/trust/pin.ts compareRefs orders them (a release is newer than its prereleases).
newer() {
  local a b i order
  read -r -a a <<<"$(tag_parts "$1")" || return 1
  read -r -a b <<<"$(tag_parts "$2")" || return 1
  [ "${#a[@]}" -ge 3 ] && [ "${#b[@]}" -ge 3 ] || return 1
  for i in 0 1 2; do
    order=$(compare_numbers "${a[i]}" "${b[i]}")
    [ "$order" = 0 ] || { [ "$order" = 1 ]; return; }
  done
  [ "${#a[@]}" = 3 ] && [ "${#b[@]}" = 3 ] && return 1
  [ "${#a[@]}" = 3 ] && return 0
  [ "${#b[@]}" = 3 ] && return 1
  for i in 3 4; do
    order=$(compare_numbers "${a[i]}" "${b[i]}")
    [ "$order" = 0 ] || { [ "$order" = 1 ]; return; }
  done
  return 1
}

# A repository-scoped installation token with Contents write alone, from the evaluator App's private key, as
# actions/create-github-app-token made one; it expires within the hour and is revoked when this exits.
mint_token() {
  local api now header payload signature jwt installation
  api=$(cfg .app.api)
  param appPrivateKey | jq -er 'strings' > "$work/app-key"
  b64() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
  now=$(date +%s)
  header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64)
  payload=$(jq -cn --argjson now "$now" --arg iss "$(param appClientId | jq -er 'strings')" '{iat: ($now - 60), exp: ($now + 540), iss: $iss}' | b64)
  signature=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -sign "$work/app-key" -binary | b64)
  rm -f "$work/app-key"
  jwt="$header.$payload.$signature"
  # Headers from files, so no credential is on a command line.
  printf 'Authorization: Bearer %s\n' "$jwt" > "$work/jwt-header"
  installation=$(curl -fsS --max-time 30 -H @"$work/jwt-header" -H "Accept: application/vnd.github+json" "$api/repos/$(cfg .app.repository)/installation" | jq -er '.id | numbers')
  token=$(jq -cn --arg full "$(cfg .app.repository)" '{repositories: [$full | split("/")[1]], permissions: {contents: "write"}}' |
    curl -fsS --max-time 30 -X POST -H @"$work/jwt-header" -H "Accept: application/vnd.github+json" --data @- "$api/app/installations/$installation/access_tokens" | jq -er '.token | strings')
  printf 'Authorization: Bearer %s\n' "$token" > "$work/token-header"
  rm -f "$work/jwt-header"
  trap revoke EXIT
  trap 'exit 143' TERM INT
}

# Runs git with the installation token as HTTP Basic auth for this repository's URL alone, as evaluate.yml's push did
# (GitHub takes an installation token as the password, user x-access-token). The header goes through git's
# environment, never its command line; printf is a shell builtin, so it isn't one either.
with_token() {
  local basic
  basic=$(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$url.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic" git "$@"
}

# Revokes the installation token, when this proposal's check (a subshell) ends however it ends.
revoke() {
  curl -fsS --max-time 30 -X DELETE -H @"$work/token-header" -H "Accept: application/vnd.github+json" "$(cfg .app.api)/installation/token" >/dev/null 2>&1 || true
  rm -f "$work/token-header"
}

# The machines' reports (docs/decisions/0004-morning-message-and-machine-reports.md): before a commit that moves the
# provider CLIs, every machine the configuration lists must have reported (<prefix>/<name>.json in the bucket) a
# verified commit on main that contains the commit that taught the verifiers the `providers` section
# (machines.providersSince). A missing, unreadable or older report, or a configuration without the list, holds the
# move. Reports are data: each commit is checked against main's own history, which this fetches in full. $1 is the
# proposal's folder, $2 main's commit.
REPORT_BYTES=4096
machines_ready() {
  local dir=$1 head=$2 prefix since names name report commit
  prefix=$(cfg '.machines.prefix | strings | select(test("^[a-z0-9][a-z0-9/-]{0,62}$"))' 2>/dev/null) ||
    refuse "held: the provider CLIs move, and this signer's configuration names no prefix for the machines' reports"
  since=$(cfg '.machines.providersSince | strings | select(test("^[0-9a-f]{40}$"))' 2>/dev/null) ||
    refuse "held: the provider CLIs move, and this signer's configuration names no providersSince commit"
  names=$(cfg '.machines.names | if type == "array" and length > 0 and all(.[]; type == "string" and test("^[a-z0-9][a-z0-9-]{0,62}$")) then .[] else error end' 2>/dev/null) ||
    refuse "held: the provider CLIs move, and this signer's configuration lists no machines"
  if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
    with_token fetch -q --no-tags --unshallow "$url" "refs/heads/$branch" || refuse "held: main's history can't be read for the machines' reports"
  fi
  git merge-base --is-ancestor "$since" "$head" 2>/dev/null || refuse "held: providersSince $since isn't on main"
  while IFS= read -r name; do
    report="$dir/machine-$name.json"
    # At most REPORT_BYTES and one more, so a report too large is seen, never read in full.
    aws s3api get-object --bucket "$bucket" --key "$prefix/$name.json" --range "bytes=0-$REPORT_BYTES" "$report" >/dev/null 2>&1 ||
      refuse "held: the provider CLIs move, and $name hasn't reported the commit it runs"
    [ -f "$report" ] && [ ! -L "$report" ] || refuse "held: the provider CLIs move, and $name's report can't be read"
    [ "$(wc -c < "$report")" -le "$REPORT_BYTES" ] || refuse "held: the provider CLIs move, and $name's report is larger than $REPORT_BYTES bytes"
    # `at` is an RFC 3339 UTC time, and a real one: it reads back the same through the calendar.
    [ "$(jq -s length "$report" 2>/dev/null)" = 1 ] &&
      commit=$(jq -er --arg name "$name" '
        select((keys == ["at", "commit", "machine", "version"]) and .version == 1 and .machine == $name
          and (.at | type) == "string" and (.at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?Z$"))
          and ((.at | sub("\\.[0-9]+Z$"; "Z")) as $t | ($t | try (strptime("%Y-%m-%dT%H:%M:%SZ") | mktime | todate) catch null) == $t))
        | .commit | strings | select(test("^[0-9a-f]{40}$"))' "$report" 2>/dev/null) ||
      refuse "held: the provider CLIs move, and $name's report can't be read"
    git merge-base --is-ancestor "$commit" "$head" 2>/dev/null || refuse "held: $name reports $commit, which isn't on main"
    git merge-base --is-ancestor "$since" "$commit" 2>/dev/null || refuse "held: $name runs $commit, from before the verifiers understood providers"
  done <<<"$names"
}

# Checks one proposal in $1 (proposal.json, proposal.tar) and, when everything holds, signs and pushes the pin.
publish() {
  local dir=$1 repo ref pin sha channel head tree changed tag pinned remote peeled old commit token why message
  # Case-sensitive and exact: "TRUE", "true " and a missing parameter all leave the switch off.
  [ "$(param publish 2>/dev/null || true)" = '"true"' ] || refuse "the owner's publish switch isn't literally true"

  [ -f "$dir/proposal.json" ] && [ ! -L "$dir/proposal.json" ] && [ "$(jq -s length "$dir/proposal.json")" = 1 ] || refuse "the proposal isn't one JSON document"
  repo=$(jq -er '.repository | strings' "$dir/proposal.json") || refuse "the proposal names no repository"
  [ "$repo" = "$name" ] || refuse "the proposal is for $repo, not $name"
  ref=$(jq -er '.ref | strings' "$dir/proposal.json") || refuse "the proposal names no branch"
  [ "$ref" = "refs/heads/$branch" ] || refuse "the proposal is for $ref, not refs/heads/$branch"

  mkdir "$dir/x"
  tar -xf "$dir/proposal.tar" -C "$dir/x" --no-same-owner --no-same-permissions outputs/pin/pin.json outputs/pin/main-sha outputs/pin/channel 2>/dev/null ||
    refuse "the proposal holds no pin"
  pin="$dir/x/outputs/pin/pin.json"
  sha="$dir/x/outputs/pin/main-sha"
  for file in "$pin" "$sha" "$dir/x/outputs/pin/channel"; do
    [ -f "$file" ] && [ ! -L "$file" ] || refuse "$(basename "$file") in the proposal isn't a regular file"
  done
  channel=$(cat "$dir/x/outputs/pin/channel")
  [[ "$channel" =~ ^(nightly|preview|stable)$ ]] && printf '%s\n' "$channel" | cmp -s - "$dir/x/outputs/pin/channel" || refuse "the proposal's channel isn't one"
  jq -e --arg channel "$channel" '.channels | index($channel) != null' "$config" >/dev/null || refuse "channel $channel isn't allowed here"

  mint_token
  git init -q "$dir/repo"
  cd "$dir/repo"
  git config core.hooksPath /dev/null
  with_token fetch -q --no-tags --depth=1 "$url" "refs/heads/$branch"
  head=$(git rev-parse FETCH_HEAD)
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || refuse "main can't be read"
  printf '%s\n' "$head" | cmp -s - "$sha" || refuse "main is $head, not the exact commit the check saw"
  # The proposal is data. Git plumbing builds the tree: it reads no working-tree file, runs no hook and applies no
  # .gitattributes filter (hash-object --no-filters).
  git read-tree "$head"
  git update-index --cacheinfo "100644,$(git hash-object -w --no-filters "$pin"),$PIN"
  tree=$(git write-tree)
  changed=$(git diff-tree -r --name-only "$head" "$tree")
  [ "$changed" = "$PIN" ] || refuse "the change isn't $PIN alone: ${changed:-nothing}"

  [ "$(jq -s length "$pin")" = 1 ] || refuse "not one pin document"
  tag=$(jq -er --arg channel "$channel" '.channels[$channel].ref | strings' "$pin") || refuse "the pin has no $channel ref"
  tag_parts "$tag" >/dev/null || refuse "not a release tag: $tag"
  case "$channel:$tag" in
    nightly:*-nightly.* | preview:*-preview.* ) ;;
    stable:*-*) refuse "$tag isn't a stable release" ;;
    stable:*) ;;
    *) refuse "$tag isn't a $channel release" ;;
  esac
  pinned=$(jq -er --arg channel "$channel" '.channels[$channel].sha | strings' "$pin") || refuse "the pin has no $channel commit"
  [[ "$pinned" =~ ^[0-9a-f]{40}$ ]] || refuse "the pin's $channel commit isn't one"

  # The tag is real upstream and names the pinned commit (an annotated tag, peeled).
  remote=$(git ls-remote "$upstream" "refs/tags/$tag" "refs/tags/$tag^{}") || refuse "upstream can't be read"
  peeled=$(awk -v want="refs/tags/$tag^{}" '$2 == want { print $1 }' <<<"$remote")
  [ -n "$peeled" ] || peeled=$(awk -v want="refs/tags/$tag" '$2 == want { print $1 }' <<<"$remote")
  [ -n "$peeled" ] || refuse "upstream has no tag $tag"
  [ "$peeled" = "$pinned" ] || refuse "upstream's $tag is $peeled, not the pinned $pinned"
  old=$(git show "$head:$PIN" | jq -er --arg channel "$channel" '.channels[$channel].ref | strings') || refuse "main has no $channel pin; its first needs a commit the owner signs"
  git show "$head:$PIN" > "$dir/main-pin.json"
  message="Pin $channel to $tag"
  if [ "$tag" = "$old" ]; then
    # A night that moves only provider CLIs: the channel exactly as main has it, and the providers changed (forward
    # only, and no first pin: check-pin.ts below, as every Mac checks it, and each Mac re-derives the versions too).
    jq -e --arg channel "$channel" --slurpfile main "$dir/main-pin.json" \
      '.channels[$channel] == $main[0].channels[$channel] and (.providers // {}) != ($main[0].providers // {})' "$pin" >/dev/null ||
      refuse "$tag isn't newer than main's $old, and no provider CLI moved"
    message="Pin provider CLIs: $(jq -r --slurpfile main "$dir/main-pin.json" '[.providers // {} | to_entries[] | select($main[0].providers[.key] != .value) | "\(.key)@\(.value)"] | join(", ")' "$pin")"
    [[ "$message" =~ ^"Pin provider CLIs: "[@a-z0-9./,\ -]+$ ]] || refuse "the provider pins aren't plain names and versions"
  else
    newer "$tag" "$old" || refuse "$tag isn't newer than main's $old"
  fi
  # The whole pin, not just its channel, within the evaluator's bounds (src/trust/evaluator.ts, which every Mac checks
  # again): no channel added or dropped, every other channel as it was, nothing else changed but the device tools and
  # the provider CLIs, none of them dropped, and no reviewed lock replaced or removed.
  jq -e --arg channel "$channel" --slurpfile main "$dir/main-pin.json" '
    . as $new | $main[0] as $old
    | ($new | del(.channels, .deviceTools, .deviceToolLocks, .providers)) == ($old | del(.channels, .deviceTools, .deviceToolLocks, .providers))
      and ($new.channels | keys) == ($old.channels | keys)
      and all($old.channels | keys[]; . == $channel or $new.channels[.] == $old.channels[.])
      and ($new.deviceTools | type) == "array" and ($old.deviceTools - $new.deviceTools) == []
      and all(($old.deviceToolLocks // {}) | to_entries[]; $new.deviceToolLocks[.key].sha256 == .value.sha256)' "$pin" >/dev/null ||
    refuse "the pin changes more than its $channel channel: another channel, its device tools or their locks"
  # And every rule the repository's own pin validation has, through its own code: this program's copy of src/trust/,
  # with nothing from the environment (NODE_OPTIONS and the like) and nothing from the checkout.
  why=$(env -i PATH="$PATH" node "$here/check-pin.ts" "$dir/main-pin.json" "$pin" "$PIN" 2>&1) ||
    refuse "the pin is outside the evaluator's bounds: $why"
  # A commit that moves the provider CLIs waits for every listed machine's report; nothing else waits on them.
  jq -e --slurpfile main "$dir/main-pin.json" '(.providers // {}) == ($main[0].providers // {})' "$pin" >/dev/null ||
    machines_ready "$dir" "$head"

  param signingKey | jq -er 'strings' > "$work/signing-key"
  commit=$(git -c gpg.format=ssh -c gpg.ssh.program=ssh-keygen -c user.signingkey="$work/signing-key" \
    -c user.name="blacksand evaluator" -c user.email="blacksand-evaluator@users.noreply.github.com" \
    commit-tree -S -p "$head" -m "$message" "$tree")
  rm -f "$work/signing-key"
  # A plain push, never forced: if main moved since, it isn't a fast-forward and fails.
  with_token push -q "$url" "$commit:refs/heads/$branch" || refuse "the push was refused (main moved, or the credential isn't allowed)"
  echo "$commit $tag" > "$work/published"
}

status=0
for prefix in $(jq -er '.proposals[] | strings' "$config"); do
  dir="$work/proposal-$RANDOM"
  mkdir "$dir"
  aws s3 cp --only-show-errors "s3://$bucket/$prefix/proposal.json" "$dir/proposal.json" 2>/dev/null || continue
  aws s3 cp --only-show-errors "s3://$bucket/$prefix/proposal.tar" "$dir/proposal.tar" 2>/dev/null || true
  rm -f "$work/reason" "$work/published"
  if (publish "$dir"); then
    read -r commit tag < "$work/published"
    outcome=$(jq -cn --arg p "$prefix" --arg c "$commit" --arg t "$tag" '{proposal: $p, result: "published", commit: $c, tag: $t}')
    echo "published $tag as $commit"
  else
    outcome=$(jq -cn --arg p "$prefix" --arg r "$(cat "$work/reason" 2>/dev/null || echo "the check failed")" '{proposal: $p, result: "refused", reason: $r}')
    status=1
  fi
  jq -c --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '. + {at: $at}' <<<"$outcome" | aws s3 cp --only-show-errors - "s3://$bucket/signer/outcomes/$(date -u +%Y%m%dT%H%M%SZ)-$RANDOM.json"
  aws s3 rm --only-show-errors "s3://$bucket/$prefix/proposal.json" || true
  aws s3 rm --only-show-errors "s3://$bucket/$prefix/proposal.tar" || true
done
exit "$status"
