variable "regions" {
  description = "Every Region the account's workloads run in. EBS encryption by default is per Region."
  type        = list(string)

  validation {
    condition     = length(var.regions) > 0
    error_message = "Give at least one Region."
  }
}

variable "hcp_terraform_hostname" {
  description = "HCP Terraform's hostname, which issues the tokens: app.terraform.io, or app.eu.terraform.io for HCP Europe."
  type        = string
}

variable "hcp_organization" {
  description = "The HCP Terraform organization of the workload's workspace."
  type        = string
}

variable "hcp_project" {
  description = "The workload workspace's project."
  type        = string
}

variable "hcp_workspace" {
  description = "The workload's workspace: the only one that gets roles in this account."
  type        = string
}

variable "plan_policy" {
  description = "The workload's plan role's inline policy (JSON): each read its plans make, written out. hcp-oidc-role refuses a wildcard or anything but a read."
  type        = string
}

variable "apply_policy_arns" {
  description = "Managed policies for the workload's apply role."
  type        = list(string)
}

variable "max_session_duration" {
  description = "The longest session the workload's roles allow, in seconds (3600 to 43200)."
  type        = number
}
