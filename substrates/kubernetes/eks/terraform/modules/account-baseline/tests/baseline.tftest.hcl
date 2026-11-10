# Each Region gets EBS encryption by default, and the workload's two roles
# share one OIDC provider: a plan role of reads, and a separate apply role.

mock_provider "aws" {
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/app.terraform.io" }
  }
}

variables {
  regions                = ["region-a", "region-b"]
  hcp_terraform_hostname = "app.terraform.io"
  hcp_organization       = "example-org"
  hcp_project            = "lab"
  hcp_workspace          = "lab-eks"
  plan_policy            = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["sts:GetCallerIdentity"], Resource = "*" }] })
  apply_policy_arns      = ["arn:aws:iam::aws:policy/AdministratorAccess"]
  max_session_duration   = 3600
}

run "encryption_by_default_in_every_region" {
  command = apply

  assert {
    condition     = { for r, e in aws_ebs_encryption_by_default.this : r => [e.region, e.enabled] } == { region-a = ["region-a", true], region-b = ["region-b", true] }
    error_message = "EBS encryption by default is on in each Region."
  }
}

run "the_workload_gets_a_plan_role_and_a_separate_apply_role" {
  command = apply

  assert {
    condition     = module.plan.oidc_provider_arn == module.apply.oidc_provider_arn
    error_message = "Both roles trust the account's one provider."
  }

  assert {
    condition     = output.plan_role_arn != output.apply_role_arn
    error_message = "Plan and apply are separate roles."
  }
}

run "a_region_is_required" {
  command = plan

  variables {
    regions = []
  }

  expect_failures = [var.regions]
}
