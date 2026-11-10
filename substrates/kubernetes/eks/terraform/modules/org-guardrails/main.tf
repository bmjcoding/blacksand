# The organization's guardrails, attached to its root: AWS creates every
# account there, so each is covered from the moment it exists.
#
# Five service control policies. An SCP only takes permissions away: it binds
# every principal in a member account, root and the admin role the management
# account uses included, but never the management account itself and never
# service-linked roles. Each policy stops one thing, so one can be detached
# alone if it breaks something.
#
# Two declarative policies, which each service holds in place itself: no
# principal in an account they cover, service-linked roles included, can
# change what they set. Detaching one puts its settings back as they were.

terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

locals {
  # The global services member accounts here use. Each has an endpoint in one
  # fixed Region, used whichever Region the caller is in, so the Region
  # allowlist leaves them alone. Every other service, regional ones such as
  # KMS, ACM, Config and WAF included, is denied outside the home Regions: a
  # global service an account comes to need is added here, with its reason.
  global_actions = [
    "iam:*",           # IAM: the roles and OIDC providers account-baseline and eksctl make
    "organizations:*", # Organizations: an account reading its organization (leaving is denied below)
    "sts:*",           # STS: role sessions and sign-in, at its global endpoint as well as regional ones
  ]

  # What may run in a Bedrock Region that isn't a home Region: the model calls
  # AWS's example allows (a cross-Region inference profile sends each to one
  # of its destination Regions), and data retention, which the retention
  # policy below lets be set only to none, and read back. Nothing stops a
  # caller from making such a Region the source of a call, so its retention
  # needs setting, and checking, too.
  bedrock_actions = [
    "bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:CreateModelInvocationJob",
    "bedrock:PutAccountDataRetention", "bedrock:GetAccountDataRetention",
  ]

  scps = {
    deny-leaving-organization = [{
      # Stops an account leaving the organization, which would take it out
      # from under every guardrail and the organization's trail.
      Sid      = "DenyLeavingOrganization"
      Effect   = "Deny"
      Action   = "organizations:LeaveOrganization"
      Resource = "*"
    }]

    deny-root-user = [{
      # Stops anyone signing in as a member account's root user, which no IAM
      # policy can limit. Centralized root access still works: its sessions
      # (sts:AssumeRoot, from the management account) carry aws:AssumedRoot.
      Sid      = "DenyRootUser"
      Effect   = "Deny"
      Action   = "*"
      Resource = "*"
      Condition = {
        ArnLike = { "aws:PrincipalArn" = "arn:*:iam::*:root" }
        Null    = { "aws:AssumedRoot" = "true" }
      }
    }]

    deny-unapproved-regions = [
      {
        # Stops anything running outside the home Regions, so a forgotten or
        # hijacked workload can't hide or spend elsewhere. Global services and
        # the Bedrock actions above are left to the next statement.
        Sid       = "DenyOutsideHomeRegions"
        Effect    = "Deny"
        NotAction = concat(local.global_actions, local.bedrock_actions)
        Resource  = "*"
        Condition = { StringNotEquals = { "aws:RequestedRegion" = var.home_regions } }
      },
      {
        # Stops model calls in any Region outside the Bedrock Regions, so a
        # profile can't send a request (and its data) to one.
        Sid       = "DenyBedrockOutsideBedrockRegions"
        Effect    = "Deny"
        Action    = local.bedrock_actions
        Resource  = "*"
        Condition = { StringNotEquals = { "aws:RequestedRegion" = var.bedrock_regions } }
      },
    ]

    deny-bedrock-api-keys = [
      {
        # Stops anyone creating a long-term Bedrock API key: a static secret
        # that works until it's deleted, wherever it's copied to.
        Sid       = "DenyCreatingBedrockApiKeys"
        Effect    = "Deny"
        Action    = "iam:CreateServiceSpecificCredential"
        Resource  = "*"
        Condition = { StringEquals = { "iam:ServiceSpecificCredentialServiceName" = "bedrock.amazonaws.com" } }
      },
      {
        # Stops any Bedrock API key being used, long-term or short-term, on
        # either endpoint. Short-term keys can be minted but not used.
        Sid      = "DenyUsingBedrockApiKeys"
        Effect   = "Deny"
        Action   = ["bedrock:CallWithBearerToken", "bedrock-mantle:CallWithBearerToken"]
        Resource = "*"
      },
    ]

    deny-bedrock-data-retention = [
      {
        # Stops the account's Bedrock data retention being set to anything but
        # none, on the bedrock endpoint.
        Sid       = "DenyRetentionOtherThanNone"
        Effect    = "Deny"
        Action    = "bedrock:PutAccountDataRetention"
        Resource  = "*"
        Condition = { StringNotEquals = { "bedrock:DataRetentionMode" = "none" } }
      },
      {
        # The same on bedrock-mantle, whose projects carry their own setting:
        # each service is checked with its own condition key, as the Bedrock
        # user guide writes it.
        Sid       = "DenyMantleRetentionOtherThanNone"
        Effect    = "Deny"
        Action    = ["bedrock-mantle:PutAccountDataRetention", "bedrock-mantle:CreateProject", "bedrock-mantle:UpdateProject"]
        Resource  = "*"
        Condition = { StringNotEquals = { "bedrock-mantle:DataRetentionMode" = "none" } }
      },
    ]
  }

  policies = merge(
    { for name, statements in local.scps : name => { type = "SERVICE_CONTROL_POLICY", content = jsonencode({ Version = "2012-10-17", Statement = statements }) } },
    {
      ec2-imdsv2-private-snapshots = {
        type = "DECLARATIVE_POLICY_EC2"
        content = jsonencode({ ec2_attributes = {
          # A new instance requires IMDSv2 session tokens, which a request
          # forged through a workload (SSRF) can't get, and a launch or change
          # that would allow IMDSv1 fails. The hop limit stays each launch's.
          instance_metadata_defaults = {
            http_tokens          = { "@@assign" = "required" }
            http_tokens_enforced = { "@@assign" = "enabled" }
          }
          # No EBS snapshot can be shared publicly, and one already shared
          # publicly is treated as private. That covers direct snapshot
          # sharing only: an EBS-backed AMI made public would still expose its
          # snapshots, hence the next setting.
          snapshot_block_public_access = { state = { "@@assign" = "block_all_sharing" } }
          # No AMI can newly be made public. One already public stays public
          # (AWS offers no "block all" here), so check an existing account for
          # public AMIs before relying on this.
          image_block_public_access = { state = { "@@assign" = "block_new_sharing" } }
        } })
      }

      s3-block-public-access = {
        type = "S3_POLICY"
        # All four S3 Block Public Access settings, on in every account and
        # not changeable there: no bucket or object can be made public,
        # whatever its own policy or ACL says.
        content = jsonencode({ s3_attributes = { public_access_block_configuration = { "@@assign" = "all" } } })
      }
    },
  )
}

resource "aws_organizations_policy" "this" {
  for_each = local.policies

  name    = each.key
  type    = each.value.type
  content = each.value.content
}

resource "aws_organizations_policy_attachment" "this" {
  for_each = aws_organizations_policy.this

  policy_id = each.value.id
  target_id = var.target_id
}
