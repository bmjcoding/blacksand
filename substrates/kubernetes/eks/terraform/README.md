# Terraform for the AWS foundation

Four modules for a small AWS Organization run from HCP Terraform, with no AWS
key anywhere. They hold no environment value: every Region, id, name and email
is a variable with no default, or read from AWS, so the same code serves any
owner. **Status:** tested against a mock AWS provider (`terraform test` in each
module, run by `test/eks-terraform.test.ts`); not yet applied to AWS.

| Module | What it makes | Applied in |
| --- | --- | --- |
| `hcp-oidc-role` | One IAM role that one HCP Terraform workspace can assume in one run phase, and the account's OIDC provider for HCP Terraform when asked (an account has one). A plan role takes no managed policy, only an inline list of the reads its plans make, each action written out: a wildcard or anything not named as a read is refused. | any account |
| `account` | One member account, created at the organization root, closed (not orphaned) on destroy, and a monthly budget that emails at 80% of actual cost. | the management account |
| `account-baseline` | EBS encryption by default in each of the account's Regions, and the OIDC provider with a workload workspace's plan and apply roles. | the member account |
| `org-guardrails` | On the organization root, five SCPs: no leaving the organization; no root user; a Region allowlist (only IAM, Organizations and STS exempted as global, and Bedrock model calls and the retention setting in extra Regions a cross-Region profile can reach); no Bedrock API keys on `bedrock` or `bedrock-mantle`; Bedrock data retention only `none`. And two declarative policies: IMDSv2 required and enforced; no EBS snapshot shared publicly (one already public is treated as private) and no AMI newly made public (one already public stays public); and S3 Block Public Access on in every account. | the management account |

## Using them from your own configuration

Copy the modules into the repository that holds your configuration rather than
fetching them at run time, so its runs use exactly the code its own commits hold:

```text
your-infra-repo/
├── MODULES.lock          # the Blacksand commit, and a sha256 per module
├── scripts/              # copies the modules from a commit; checks them against the lock
├── modules/              # these four
├── bootstrap/            # HCP workspace "bootstrap", Local execution: applied from an operator's workstation
└── org/                  # HCP workspace "org", VCS-driven: plans on every push and pull request
```

The copy is `git archive COMMIT substrates/kubernetes/eks/terraform/modules`,
unpacked; a check before each change fails if any file differs from the lock.
Each configuration calls a module with `source = "../modules/<name>"` and
puts every value in its one `terraform.tfvars`. Before `org-guardrails` can
attach, the organization needs the `SERVICE_CONTROL_POLICY`,
`DECLARATIVE_POLICY_EC2` and `S3_POLICY` policy types enabled, and trusted
access for `ec2.amazonaws.com`. Two steps per member account, because a
provider can't use an id that doesn't exist yet: `org` creates the account
with `account`; then `bootstrap`, run from an operator's workstation, applies
`account-baseline` through the admin role Organizations made in it. Running
that second step in `org` would put the same admin role behind both run
phases, so a speculative plan could change the account.

## The trust model

- **HCP Terraform becomes an AWS principal.** A run gets a role when the token
  HCP Terraform signed for it has `aud` `aws.workload.identity` and the role's
  one exact `sub`: organization, project, workspace and run phase, matched with
  `StringEquals`. Whoever controls the HCP Terraform organization (its owners,
  anyone who can create a workspace of that name in that project, or confirm
  its runs) therefore controls everything the apply role can do. For `org`
  that is the management account, which is to say the whole AWS organization.
  Guard the HCP organization like the root user: two-factor sign-in, one owner,
  short-lived tokens.
- **The claims are names.** Renaming the organization, project or workspace
  locks it out; deleting a workspace and creating another of the same name in
  the same project lets the new one in. Treat the three names as permanent.
- **Plan and apply are separate roles.** Speculative plans run on every pull
  request, and any plan runs code from the branch, so a plan role can only
  make the reads its policy lists. An apply runs only after someone reads its
  plan and confirms it.
- **No long-lived keys.** No AWS key exists to leak, rotate or revoke, and AWS
  checks the token's claims on every run. A run's credentials are short-lived,
  not tied to the run: they stay usable until they expire (at most the role's
  maximum session duration) unless revoked separately, so ending or
  cancelling a run doesn't revoke what it may have copied out. People sign in
  through Identity Center; the workstation's `bootstrap` runs use that session and
  a `terraform login` token, and HCP Terraform stores neither.
- **Guardrails from the first moment.** AWS creates every account at the
  organization root, so `org-guardrails` attaches there, and `account` takes
  the root as the account's parent: no member account exists, even briefly,
  outside the guardrails. The declarative policies are settings each service
  holds in place, not permissions: detaching one puts its settings back as
  they were. The EC2 one leaves the IMDS hop limit to each launch; eksctl's
  `disablePodIMDS`, on every node group `blacksand k8s eks-nodegroups` writes,
  requires tokens with a hop limit of 1, which it accepts.

## What it doesn't protect against

- **The HCP Terraform organization, or HashiCorp itself.** An owner, a stolen
  owner session, or a compromise of the token signer gets the apply role.
- **Reading.** A malicious plan can copy out whatever its role's reads
  return, and a call named as a read can still have a side effect: read each
  action in a plan policy before adding it.
- **The management account.** SCPs never bind it, so the five SCPs cover
  member accounts only. Keep workloads out of it.
- **Code you vendor or providers you install.** An apply runs them with the
  apply role. The lock file pins providers; read module diffs before
  re-vendoring.
- **Gaps in the Region allowlist.** It exempts only IAM, Organizations and
  STS as global: another global service a member account needs (Route 53,
  CloudFront, Support) is denied until it's added, with its reason. In a
  Bedrock-only Region model calls work whatever their source, so set data
  retention to `none` in every Bedrock Region, not only the ones you call
  from, and read it back. Terraform can't set retention; the SCP only stops
  it being set to anything else.
- **Not yet checked:** any EKS-specific Region exemptions, and the IAM action
  behind Bedrock's Messages path (into a Bedrock-only Region the allowlist
  lets only `InvokeModel`, `InvokeModelWithResponseStream`,
  `CreateModelInvocationJob`, and setting and reading retention).
