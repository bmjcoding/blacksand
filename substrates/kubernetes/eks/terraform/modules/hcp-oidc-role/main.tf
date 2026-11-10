# One IAM role that one HCP Terraform workspace can assume in one run phase,
# with a token HCP Terraform signs for the run (dynamic credentials). No AWS
# key exists anywhere. A run's credentials are short-lived, not tied to the
# run: they stay usable until they expire (at most max_session_duration)
# unless revoked separately, so ending or cancelling the run doesn't end them.

terraform {
  # Validations that refer to another variable need 1.9.
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

locals {
  # The audience HCP Terraform puts in tokens meant for AWS.
  audience = "aws.workload.identity"
  sub      = "organization:${var.hcp_organization}:project:${var.hcp_project}:workspace:${var.hcp_workspace}:run_phase:${var.run_phase}"

  oidc_provider_arn = var.create_oidc_provider ? aws_iam_openid_connect_provider.hcp_terraform[0].arn : var.oidc_provider_arn
}

resource "aws_iam_openid_connect_provider" "hcp_terraform" {
  count = var.create_oidc_provider ? 1 : 0

  url            = "https://${var.hcp_terraform_hostname}"
  client_id_list = [local.audience]
  # No thumbprint_list: IAM checks the issuer's certificate against the CAs it
  # trusts. A list set here and later removed would stay in IAM, since
  # Terraform doesn't make IAM fetch a new one.
}

resource "aws_iam_role" "this" {
  name                 = "hcp-terraform-${var.hcp_workspace}-${var.run_phase}"
  description          = "HCP Terraform runs with sub ${local.sub}"
  max_session_duration = var.max_session_duration

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = local.oidc_provider_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      # Exact matches, no wildcards: a token for another workspace, project,
      # organization or phase, or one not meant for AWS, is refused. The claims
      # are names, so a workspace deleted and re-created under the same name
      # in the same project still gets in.
      Condition = {
        StringEquals = {
          "${var.hcp_terraform_hostname}:aud" = local.audience
          "${var.hcp_terraform_hostname}:sub" = local.sub
        }
      }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "this" {
  for_each = toset(var.managed_policy_arns)

  role       = aws_iam_role.this.name
  policy_arn = each.value
}

resource "aws_iam_role_policy" "inline" {
  count = var.inline_policy == null ? 0 : 1

  name   = "permissions"
  role   = aws_iam_role.this.id
  policy = var.inline_policy
}
