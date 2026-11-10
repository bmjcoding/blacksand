# Every policy is present, as written, and attached to the root; the Region
# allowlist exempts only the global services named, so regional services'
# writes are denied outside the home Regions, and it lets the Bedrock calls
# (and only those) reach the Bedrock Regions.

mock_provider "aws" {}

variables {
  target_id       = "r-abcd"
  home_regions    = ["xx-home-1", "xx-home-2"]
  bedrock_regions = ["xx-home-1", "xx-home-2", "xx-extra-1"]

  # Calls to regional services, which no Region exemption may cover.
  regional_writes = [
    "kms:CreateKey", "acm:RequestCertificate", "config:PutConfigurationRecorder", "wafv2:CreateWebACL",
    "waf-regional:CreateWebACL", "ec2:RunInstances", "s3:PutObject", "bedrock:CreateGuardrail",
  ]
  # Calls to the global services, which the exemption covers.
  global_calls = ["iam:CreateRole", "organizations:DescribeOrganization", "sts:AssumeRole", "sts:GetCallerIdentity"]
  bedrock_only = [
    "bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:CreateModelInvocationJob",
    "bedrock:PutAccountDataRetention", "bedrock:GetAccountDataRetention",
  ]
}

run "every_policy_is_attached_to_the_root" {
  command = apply

  assert {
    condition = { for k, p in aws_organizations_policy.this : k => p.type } == {
      deny-bedrock-api-keys        = "SERVICE_CONTROL_POLICY"
      deny-bedrock-data-retention  = "SERVICE_CONTROL_POLICY"
      deny-leaving-organization    = "SERVICE_CONTROL_POLICY"
      deny-root-user               = "SERVICE_CONTROL_POLICY"
      deny-unapproved-regions      = "SERVICE_CONTROL_POLICY"
      ec2-imdsv2-private-snapshots = "DECLARATIVE_POLICY_EC2"
      s3-block-public-access       = "S3_POLICY"
    }
    error_message = "Five SCPs, one per guardrail, and the EC2 and S3 declarative policies."
  }

  assert {
    condition     = { for k, a in aws_organizations_policy_attachment.this : k => [a.policy_id, a.target_id] } == { for k, p in aws_organizations_policy.this : k => [p.id, "r-abcd"] }
    error_message = "Each policy is attached to the root."
  }
}

run "each_policy_is_as_written" {
  command = apply

  assert {
    condition = jsondecode(aws_organizations_policy.this["deny-leaving-organization"].content).Statement == [
      { Sid = "DenyLeavingOrganization", Effect = "Deny", Action = "organizations:LeaveOrganization", Resource = "*" },
    ]
    error_message = "Leaving the organization is denied."
  }

  assert {
    condition = jsondecode(aws_organizations_policy.this["deny-root-user"].content).Statement == [{
      Sid       = "DenyRootUser", Effect = "Deny", Action = "*", Resource = "*",
      Condition = { ArnLike = { "aws:PrincipalArn" = "arn:*:iam::*:root" }, Null = { "aws:AssumedRoot" = "true" } },
    }]
    error_message = "The root user is denied everything, except centralized root sessions."
  }

  assert {
    condition = jsondecode(aws_organizations_policy.this["deny-bedrock-api-keys"].content).Statement == [
      {
        Sid       = "DenyCreatingBedrockApiKeys", Effect = "Deny", Action = "iam:CreateServiceSpecificCredential", Resource = "*",
        Condition = { StringEquals = { "iam:ServiceSpecificCredentialServiceName" = "bedrock.amazonaws.com" } },
      },
      { Sid = "DenyUsingBedrockApiKeys", Effect = "Deny", Action = ["bedrock:CallWithBearerToken", "bedrock-mantle:CallWithBearerToken"], Resource = "*" },
    ]
    error_message = "Bedrock API keys can't be created, or used on either endpoint."
  }

  assert {
    condition = jsondecode(aws_organizations_policy.this["deny-bedrock-data-retention"].content).Statement == [
      {
        Sid       = "DenyRetentionOtherThanNone", Effect = "Deny", Action = "bedrock:PutAccountDataRetention", Resource = "*",
        Condition = { StringNotEquals = { "bedrock:DataRetentionMode" = "none" } },
      },
      {
        Sid       = "DenyMantleRetentionOtherThanNone", Effect = "Deny", Resource = "*",
        Action    = ["bedrock-mantle:PutAccountDataRetention", "bedrock-mantle:CreateProject", "bedrock-mantle:UpdateProject"],
        Condition = { StringNotEquals = { "bedrock-mantle:DataRetentionMode" = "none" } },
      },
    ]
    error_message = "Retention can be set only to none, each endpoint checked with its own key."
  }

  assert {
    condition = jsondecode(aws_organizations_policy.this["ec2-imdsv2-private-snapshots"].content) == {
      ec2_attributes = {
        instance_metadata_defaults   = { http_tokens = { "@@assign" = "required" }, http_tokens_enforced = { "@@assign" = "enabled" } }
        snapshot_block_public_access = { state = { "@@assign" = "block_all_sharing" } }
        image_block_public_access    = { state = { "@@assign" = "block_new_sharing" } }
      }
    }
    error_message = "IMDSv2 is required and enforced, no EBS snapshot can be shared publicly, and no AMI can newly be made public."
  }

  assert {
    condition     = jsondecode(aws_organizations_policy.this["s3-block-public-access"].content) == { s3_attributes = { public_access_block_configuration = { "@@assign" = "all" } } }
    error_message = "All four S3 Block Public Access settings are on."
  }
}

run "the_region_allowlist" {
  command = apply

  assert {
    condition = [for s in jsondecode(aws_organizations_policy.this["deny-unapproved-regions"].content).Statement : [s.Sid, s.Effect, s.Resource, s.Condition]] == [
      ["DenyOutsideHomeRegions", "Deny", "*", { StringNotEquals = { "aws:RequestedRegion" = ["xx-home-1", "xx-home-2"] } }],
      ["DenyBedrockOutsideBedrockRegions", "Deny", "*", { StringNotEquals = { "aws:RequestedRegion" = ["xx-home-1", "xx-home-2", "xx-extra-1"] } }],
    ]
    error_message = "Two denies: anything outside the home Regions, then the Bedrock calls outside the Bedrock Regions."
  }

  assert {
    condition = jsondecode(aws_organizations_policy.this["deny-unapproved-regions"].content).Statement[0].NotAction == concat(
      ["iam:*", "organizations:*", "sts:*"], var.bedrock_only,
    )
    error_message = "Outside the home Regions, only IAM, Organizations, STS and the Bedrock calls are left alone."
  }

  # The first statement's NotAction patterns, matched as IAM matches them (a
  # * stands for any characters), against concrete calls.
  assert {
    condition = [for a in var.regional_writes : a if anytrue([
      for p in jsondecode(aws_organizations_policy.this["deny-unapproved-regions"].content).Statement[0].NotAction : can(regex("^${replace(p, "*", ".*")}$", a))
    ])] == []
    error_message = "A regional service's call is exempted from the Region allowlist: it would run in any Region."
  }

  assert {
    condition = [for a in var.global_calls : a if !anytrue([
      for p in jsondecode(aws_organizations_policy.this["deny-unapproved-regions"].content).Statement[0].NotAction : can(regex("^${replace(p, "*", ".*")}$", a))
    ])] == []
    error_message = "A global service's call is denied outside the home Regions."
  }

  assert {
    condition     = jsondecode(aws_organizations_policy.this["deny-unapproved-regions"].content).Statement[1].Action == var.bedrock_only
    error_message = "The Bedrock calls, retention's read and write among them, are allowed in the Bedrock Regions and nowhere else."
  }
}

run "regions_are_region_codes" {
  command = plan

  variables {
    home_regions    = ["*"]
    bedrock_regions = []
  }

  expect_failures = [var.home_regions, var.bedrock_regions]
}
