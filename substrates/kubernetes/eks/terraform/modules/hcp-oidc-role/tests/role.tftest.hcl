# The trust pins the audience and one exact sub; a plan role gets no managed
# policy and an inline policy of reads, each written out; the OIDC provider is
# created only when asked.

mock_provider "aws" {
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/app.terraform.io" }
  }
}

variables {
  hcp_terraform_hostname = "app.terraform.io"
  hcp_organization       = "example-org"
  hcp_project            = "Default Project"
  hcp_workspace          = "org"
  run_phase              = "plan"
  managed_policy_arns    = []
  inline_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["organizations:DescribeOrganization", "s3:GetBucketPolicy", "budgets:ViewBudget", "sts:GetCallerIdentity"]
      Resource = "*"
    }]
  })
  max_session_duration = 3600
  create_oidc_provider = true
  oidc_provider_arn    = null

  # A plan role's policy with one bad action in it.
  plan_with = { for name, action in {
    star      = "*"
    wildcard  = "s3:Get*"
    write     = "s3:PutObject"
    read_only = "logs:StopQuery" # one of the writes ReadOnlyAccess allows
    } : name => jsonencode({
      Version   = "2012-10-17"
      Statement = [{ Effect = "Allow", Action = ["sts:GetCallerIdentity", action], Resource = "*" }]
  }) }
}

run "plan_role_trusts_one_workspace_in_one_phase" {
  command = apply

  assert {
    condition = jsondecode(aws_iam_role.this.assume_role_policy) == {
      Version = "2012-10-17"
      Statement = [{
        Effect    = "Allow"
        Principal = { Federated = "arn:aws:iam::123456789012:oidc-provider/app.terraform.io" }
        Action    = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "app.terraform.io:aud" = "aws.workload.identity"
            "app.terraform.io:sub" = "organization:example-org:project:Default Project:workspace:org:run_phase:plan"
          }
        }
      }]
    }
    error_message = "The trust must be exactly: this provider, aud aws.workload.identity, and the one sub, with StringEquals."
  }

  assert {
    condition     = length(aws_iam_role_policy_attachment.this) == 0 && aws_iam_role_policy.inline[0].policy == var.inline_policy
    error_message = "A plan role has no managed policy, only its inline list of reads."
  }

  assert {
    condition     = aws_iam_role.this.name == "hcp-terraform-org-plan" && aws_iam_role.this.max_session_duration == 3600
    error_message = "The role is named for its workspace and phase."
  }

  assert {
    condition     = aws_iam_openid_connect_provider.hcp_terraform[0].url == "https://app.terraform.io" && aws_iam_openid_connect_provider.hcp_terraform[0].client_id_list == toset(["aws.workload.identity"])
    error_message = "The provider is HCP Terraform's issuer, for the AWS audience only."
  }
}

run "a_plan_role_takes_no_managed_policy" {
  command = plan

  variables {
    managed_policy_arns = ["arn:aws:iam::aws:policy/ReadOnlyAccess"]
  }

  expect_failures = [var.managed_policy_arns]
}

run "a_plan_role_needs_a_policy" {
  command = plan

  variables {
    inline_policy = null
  }

  expect_failures = [var.inline_policy]
}

run "a_plan_role_refuses_star" {
  command = plan

  variables {
    inline_policy = var.plan_with.star
  }

  expect_failures = [var.inline_policy]
}

run "a_plan_role_refuses_a_wildcard" {
  command = plan

  variables {
    inline_policy = var.plan_with.wildcard
  }

  expect_failures = [var.inline_policy]
}

run "a_plan_role_refuses_a_write" {
  command = plan

  variables {
    inline_policy = var.plan_with.write
  }

  expect_failures = [var.inline_policy]
}

run "a_plan_role_refuses_a_write_readonlyaccess_allows" {
  command = plan

  variables {
    inline_policy = var.plan_with.read_only
  }

  expect_failures = [var.inline_policy]
}

run "a_plan_role_refuses_not_action" {
  command = plan

  variables {
    inline_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", NotAction = ["iam:CreateRole"], Resource = "*" }] })
  }

  expect_failures = [var.inline_policy]
}

run "a_plan_role_refuses_not_action_beside_action" {
  command = plan

  variables {
    inline_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["sts:GetCallerIdentity"], NotAction = ["iam:CreateRole"], Resource = "*" }] })
  }

  expect_failures = [var.inline_policy]
}

run "apply_role_uses_the_existing_provider" {
  command = apply

  variables {
    run_phase            = "apply"
    managed_policy_arns  = ["arn:aws:iam::aws:policy/AdministratorAccess"]
    inline_policy        = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Deny", Action = "organizations:LeaveOrganization", Resource = "*" }] })
    create_oidc_provider = false
    oidc_provider_arn    = "arn:aws:iam::123456789012:oidc-provider/app.terraform.io"
  }

  assert {
    condition     = length(aws_iam_openid_connect_provider.hcp_terraform) == 0
    error_message = "An account has one provider: a role given its ARN creates none."
  }

  assert {
    condition     = aws_iam_role.this.name == "hcp-terraform-org-apply" && jsondecode(aws_iam_role.this.assume_role_policy).Statement[0].Condition.StringEquals["app.terraform.io:sub"] == "organization:example-org:project:Default Project:workspace:org:run_phase:apply"
    error_message = "The apply role is its own role, and trusts only the apply phase."
  }

  assert {
    condition     = jsondecode(aws_iam_role.this.assume_role_policy).Statement[0].Principal.Federated == "arn:aws:iam::123456789012:oidc-provider/app.terraform.io"
    error_message = "The apply role trusts the provider it was given."
  }

  assert {
    condition     = keys(aws_iam_role_policy_attachment.this) == ["arn:aws:iam::aws:policy/AdministratorAccess"] && length(aws_iam_role_policy.inline) == 1
    error_message = "An apply role has the policies it was given."
  }
}

run "the_provider_inputs_must_agree" {
  command = plan

  variables {
    oidc_provider_arn = "arn:aws:iam::123456789012:oidc-provider/app.terraform.io"
  }

  expect_failures = [var.oidc_provider_arn]
}

run "a_phase_is_plan_or_apply" {
  command = plan

  variables {
    run_phase = "*"
  }

  expect_failures = [var.run_phase]
}
