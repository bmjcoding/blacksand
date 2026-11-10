output "plan_role_arn" {
  description = "The workload workspace's TFC_AWS_PLAN_ROLE_ARN."
  value       = module.plan.role_arn
}

output "apply_role_arn" {
  description = "The workload workspace's TFC_AWS_APPLY_ROLE_ARN."
  value       = module.apply.role_arn
}
