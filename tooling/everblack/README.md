# Everblack

Use the same dependency review policy across repositories. Everblack reads
local [OSV-Scanner JSON](https://google.github.io/osv-scanner/usage/) and
[Trivy JSON](https://trivy.dev/latest/docs/configuration/reporting/) reports.
It has no runtime dependencies outside Node and sends no data over the network.

## Vendor it

Copy `everblack.mjs` and `policy.mjs` together from a reviewed Blacksand commit.
Use Node 26. Run the scanners in trusted CI on the commit you intend to ship
and again on a schedule, even if the lockfiles haven't changed. Include the
packaged artifact in the scans when it has its own dependency resolution.

```sh
set -eu
out="$(mktemp -d)"
# OSV-Scanner exits 1 when it finds vulnerabilities. Other errors stop the job.
osv-scanner scan -r --all-packages --format json . > "$out/osv.json" || test "$?" -eq 1
trivy fs --scanners vuln --list-all-pkgs --format json --output "$out/trivy.json" .
node tooling/everblack/everblack.mjs "$out/osv.json" "$out/trivy.json" > "$out/assessment.json"
```

Use fresh, complete reports from trusted scanner versions. The example uses
the scanners' own network settings. Check those settings before scanning
private projects. Keep inventories private. Do not use reports from an
untrusted checkout as proof that a scan ran.

The JSON output includes `inventory`, `findings` and `blocked`. Every row
names its source targets. Exact ecosystem, name, version, advisory and severity
matches coalesce. Conflicting severities stay visible and any blocking result
wins. Different ecosystem labels and advisory aliases remain separate.

| Exit | Meaning |
| --- | --- |
| 0 | No blocking findings in the supplied reports. Moderate and lower severities remain visible. |
| 1 | Malware, high, critical or unclassified finding. |
| 2 | Missing, unreadable, empty or unsupported input. |

Everblack uses the scanners' package matching. It cannot establish that
the inputs cover every dependency, are recent, or include every advisory.
A report without a usable package inventory fails. Compare the inventory
against the expected targets and keep scanner errors fatal in CI.
OSV records that only supply a CVSS vector remain unclassified.

## Blacksand T3

The updater imports `policy.mjs` directly and includes it in the verified
builder snapshot and policy digests. Its [npm checks](../blacksand-t3/docs/updates/how-updates-arrive.md#continuous-npm-protection)
also cover publication age, publisher changes, integrity, revocations and
time-limited signed reviews. T3 can repair compatible npm versions and recheck
the full build automatically. The portable report reader does not install
dependencies, issue exceptions or schedule scans.
