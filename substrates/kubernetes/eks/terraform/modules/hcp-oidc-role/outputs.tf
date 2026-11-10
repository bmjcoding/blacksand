output "role_arn" {
  description = "Set it as the workspace's TFC_AWS_PLAN_ROLE_ARN or TFC_AWS_APPLY_ROLE_ARN, by phase."
  value       = aws_iam_role.this.arn
}

output "oidc_provider_arn" {
  description = "The account's HCP Terraform OIDC provider, for the account's other roles."
  value       = local.oidc_provider_arn
}
