# A site's configuration

> **Applies to:** the launcher, `ci/launcher/` (`config.ts` reads and checks this file).

Each site has one JSON file. The file isn't in this repository: the operator's infrastructure
configuration writes it from its Terraform outputs, so no Region, account, bucket or
name is typed twice. On the Mac site it's a file the launcher's `--config` names.
In the cloud it's the `config` object in the launcher's user data
([the CI overview](README.md#the-cloud-launcher-and-the-signer)).

Every field is required. Nothing environment-specific has a default, and an unknown
field is refused. A key or secret is never in the file. The file says where each one is,
as a **location**:

- `{"file": "/absolute/path"}`: a file on this machine, readable by the launcher's user
  alone (an SSH key must be mode 600);
- `{"parameter": "/name"}`: an encrypted Parameter Store parameter the launcher's role
  can read. The launcher writes it to `<stateDir>/keys/`, mode 600.

## Fields

| Field | What it is |
|---|---|
| `version` | `1` |
| `site` | This site's name, such as `mac` or `cloud`: its prefix in the bucket, and the principal its records are signed as |
| `region` | The AWS Region of the CI bucket and, in the cloud, of the guests |
| `bucket` | The CI bucket's name |
| `stateDir` | An absolute path for mirrors, records, outputs and scratch space. In the cloud: `/opt/blacksand-ci/state` |
| `pollSeconds` | Seconds between passes (60 to start) |
| `outputMiB` | A guest's output cap, in MiB |
| `keepDays` | Days records, outputs and logs are kept, here and in the bucket's lifecycle (the same number). At least a timer's longest wait plus its run, or the repository's jobs don't run: 8 with today's weekly code scan ([how long records last](README.md#how-long-records-last)) |
| `recordKey` | Location of the site's record-signing key (an SSH private key) |
| `secrets` | Job secret name → location, for the names the job table uses (`pipeline`, `code-scanning-token`) |
| `repositories` | The watched repositories (below) |
| `tart` | The Mac site's guests (below), or `null` |
| `ec2` | The cloud's guests (below), or `null`. Exactly one of `tart` and `ec2` is set |
| `signer` | `{"group", "repository", "job", "outcomesTo"}`: the signer's Auto Scaling group; the repository and job (`evaluate-check`) whose passing run on the default branch is a proposal; and the job (`report`) whose guest gets the signer's outcome records (`signer/outcomes/`) for its tripwire. `null` to propose nothing |
| `healthcheck` | Location of a ping URL (the `ci` check). Pinged after each pass, at `/fail` after one with problems. `null` for none |

### The machines' reports

Not a field here: the launcher neither reads nor writes them. They're the CI bucket's
`<prefix>/<name>.json` keys, one per machine that must take a provider move, and only the
signer reads them ([its configuration](signer.md#its-configuration): `machines`, and
[the machines' reports](signer.md#the-machines-reports) for the record's format). The
prefix (`machines`) and the machine list are one input each in the operator's
infrastructure configuration, which writes them into the signer's configuration and gives
the signer's role read access under that prefix. Neither the Mac site's role nor the cloud
launcher's needs it.

### A repository

| Field | What it is |
|---|---|
| `name` | A short name: its folder in records and outputs |
| `url` | The remote: `ssh://`, `user@host:path`, `https://` or `file://` |
| `defaultBranch` | `main` |
| `refs` | Ref patterns to fetch and watch besides the default branch, such as `refs/heads/*`. On a public repository, leave out `refs/pull/*/head`: it would run strangers' code. Ask for those runs by hand |
| `fetchKey`, `knownHosts` | Locations of the read-only deploy key and the host's known-hosts lines, for an SSH remote; else `null` |
| `signers` | Allowed-signers lines for the maintainer key that signed the repository's first commit. The default tip must pass the commit-trust check from there. `null` for a repository whose history isn't signed: its table is read as it is, and none of its jobs may name a secret |
| `maxMinutes` | The longest any of its jobs may run, whatever its table says |
| `vars` | Plain environment for its jobs, never a secret: `GH_REPO` (`owner/name`, for `report` and `codeql`); the update pipeline's inputs, `CI_NIGHTLY_HOUR`, `CI_CLEAN_NIGHT_LINE` and `CI_TRIPWIRE_SINCE` ([its page](update-pipeline.md#the-inputs)); and `CI_CODEQL_LICENSED` (`true` only while CodeQL's licence allows automated analysis of this codebase) |

### `tart` (the Mac site)

| Field | What it is |
|---|---|
| `images` | Platform (`linux-arm64`, `macos-arm64`) → `{"name", "digest"}`: the Tart base image `ci/images/linux.sh` or `macos.sh` built, and the digest it printed. A guest is cloned only from an image whose bytes are that digest, and records name both |
| `slots` | Each slot's `cpu`, `memoryMiB` and the job `sizes` it takes. To start: one long slot (4, 8192, `["large", "small"]`) and one short one (2, 4096, `["small"]`) |
| `minFreeGiB` | Below this much free disk, the Mac site starts no guest and writes no heartbeat |
| `heartbeatMinutes` | How often it writes its heartbeat (5) |

### `ec2` (the cloud)

| Field | What it is |
|---|---|
| `templates` | Platform → size → its guest launch templates, one per zone, as a list of 1 to 8 names tried in order (`linux-x64`, `linux-arm64`; `small`, `large`): `{ "linux-x64": { "small": ["guest-x64-small-a", "guest-x64-small-b"] } }`. A single name isn't a list, and is refused. The launcher tries the next template only when `run-instances` fails because EC2 lacks capacity (`InsufficientInstanceCapacity`), which launched nothing; after a timeout or any other failure the start fails, since an instance may be starting and a client token can't stop a second in another zone |
| `maxGuests` | Guests at once (2) |
| `guestRoleId` | The guest role's unique id (`aws iam get-role --query Role.RoleId`). A guest's prefix is `<site>/guests/<role id>:<instance id>/`, its own `aws:userid` |
| `group` | This launcher's own Auto Scaling group, which it sets to 0 when it leaves |
| `vouchedBy` | The site whose heartbeat holds this one off its platforms (`mac`) |
| `vouchedPlatforms` | The most that site's heartbeat may hold this one off: the platforms it can serve (`["linux-arm64", "macos-arm64"]`). A heartbeat naming others holds nothing else off |
| `staleMinutes` | A heartbeat older than this vouches for nothing (30) |
| `idleMinutes` | Minutes with nothing to do before it leaves (10) |
| `maxHours` | It leaves after this long whatever is due (12) |
