# A member account's EBS encryption default, and the roles its workload's
# HCP Terraform workspace runs as. Apply it with a provider in that account.
# The IMDS and S3 public access settings are organization-wide declarative
# policies (org-guardrails), so they aren't set here.

terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

# A volume or snapshot made without asking for encryption is encrypted anyway,
# with the AWS managed key (no key fee). Removing this turns the default off.
resource "aws_ebs_encryption_by_default" "this" {
  for_each = toset(var.regions)

  region  = each.key
  enabled = true
}

# The account's own OIDC provider, so the workload's runs get credentials here
# and never in the management account.
module "plan" {
  source = "../hcp-oidc-role"

  hcp_terraform_hostname = var.hcp_terraform_hostname
  hcp_organization       = var.hcp_organization
  hcp_project            = var.hcp_project
  hcp_workspace          = var.hcp_workspace
  run_phase              = "plan"
  managed_policy_arns    = []
  inline_policy          = var.plan_policy
  max_session_duration   = var.max_session_duration
  create_oidc_provider   = true
  oidc_provider_arn      = null
}

module "apply" {
  source = "../hcp-oidc-role"

  hcp_terraform_hostname = var.hcp_terraform_hostname
  hcp_organization       = var.hcp_organization
  hcp_project            = var.hcp_project
  hcp_workspace          = var.hcp_workspace
  run_phase              = "apply"
  managed_policy_arns    = var.apply_policy_arns
  inline_policy          = null
  max_session_duration   = var.max_session_duration
  create_oidc_provider   = false
  oidc_provider_arn      = module.plan.oidc_provider_arn
}
