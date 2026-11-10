variable "target_id" {
  description = "The organization root, where the guardrails attach. AWS creates every account at the root, so each is covered from the moment it exists; on an OU, an account would go uncovered until it was moved in. SCPs never bind the management account. The EC2 and S3 declarative policy types (and trusted access for EC2) must be enabled first."
  type        = string
}

variable "home_regions" {
  description = "Regions where anything may run. Elsewhere only global services work, plus model calls and the retention setting in bedrock_regions."
  type        = list(string)

  validation {
    condition     = length(var.home_regions) > 0 && alltrue([for r in var.home_regions : can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]+$", r))])
    error_message = "Give at least one Region, each a Region code."
  }
}

variable "bedrock_regions" {
  description = "Regions where Bedrock model calls may run: every Region a cross-Region inference profile, called from a home Region, can send a request to. Each destination has to allow the call, or the request fails."
  type        = list(string)

  validation {
    condition     = length(var.bedrock_regions) > 0 && alltrue([for r in var.bedrock_regions : can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]+$", r))])
    error_message = "Give at least one Region, each a Region code."
  }
}
