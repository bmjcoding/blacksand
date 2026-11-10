variable "hcp_terraform_hostname" {
  description = "HCP Terraform's hostname, which issues the tokens: app.terraform.io, or app.eu.terraform.io for HCP Europe."
  type        = string
}

variable "hcp_organization" {
  description = "The HCP Terraform organization the workspace is in."
  type        = string
}

variable "hcp_project" {
  description = "The workspace's project. Tokens carry names, not ids, so renaming the organization, project or workspace locks the workspace out."
  type        = string
}

variable "hcp_workspace" {
  description = "The one workspace whose runs may assume the role."
  type        = string
}

variable "run_phase" {
  description = "plan or apply: the one run phase whose token may assume the role."
  type        = string

  validation {
    condition     = contains(["plan", "apply"], var.run_phase)
    error_message = "run_phase is plan or apply."
  }
}

variable "managed_policy_arns" {
  description = "Managed policies for an apply role, known at plan time. [] for a plan role: AWS can change a managed policy, and even ReadOnlyAccess allows a few writes."
  type        = list(string)

  validation {
    condition     = var.run_phase == "apply" || length(var.managed_policy_arns) == 0
    error_message = "A plan role takes no managed policy, only inline_policy's list of reads."
  }
}

variable "inline_policy" {
  description = "The role's inline policy (JSON). A plan role needs one, since speculative plans run code from any branch: Allow statements naming each read its plans make. An apply role takes any policy, or null."
  type        = string

  # Every action is written out and named as a read, so a wildcard or a write
  # in the list fails here. A name can't show that a read has no side effect,
  # so each action still needs reading. One read isn't named Get, List or
  # Describe: budgets:ViewBudget, the permission Budgets' Describe calls check.
  validation {
    condition = var.run_phase == "apply" || try(alltrue([
      for s in flatten([jsondecode(var.inline_policy).Statement]) : s.Effect == "Allow" && !contains(keys(s), "NotAction") && alltrue([
        for a in flatten([s.Action]) : can(regex("^[a-z0-9-]+:(Get|List|Describe)[A-Za-z0-9]+$", a)) || contains(["budgets:ViewBudget"], a)
      ])
    ]), false)
    error_message = "A plan role needs inline_policy: Allow statements whose Action lists only reads (Get, List or Describe, or budgets:ViewBudget), each written out: no wildcard, no NotAction."
  }
}

variable "max_session_duration" {
  description = "The longest session the role allows, in seconds (3600 to 43200): the longest a run's credentials stay usable, whether or not the run has ended."
  type        = number
}

variable "create_oidc_provider" {
  description = "Whether to create the account's OIDC provider for HCP Terraform here. An account has one: create it with one role and pass its ARN to the others."
  type        = bool
}

variable "oidc_provider_arn" {
  description = "The account's existing HCP Terraform OIDC provider when create_oidc_provider is false; null when it's true."
  type        = string

  validation {
    condition     = var.create_oidc_provider == (var.oidc_provider_arn == null)
    error_message = "Give oidc_provider_arn exactly when create_oidc_provider is false."
  }
}
