variable "name" {
  description = "The account's name in the organization."
  type        = string
}

variable "email" {
  description = "The account's root email: unused by any other AWS account, and never usable again once this one closes."
  type        = string
}

variable "parent_id" {
  description = "Where the account goes: the organization root. AWS creates every account there, so the root's policies cover it from the moment it exists. An OU would take a move after creation, and the account would be outside the OU's policies until that move succeeded."
  type        = string
}

variable "role_name" {
  description = "The role Organizations creates in the account for the management account (administrator there, within SCPs). Organizations can't read it back, so later changes are ignored."
  type        = string
}

variable "tags" {
  description = "Tags on the account."
  type        = map(string)
}

variable "monthly_budget_usd" {
  description = "The account's monthly cost budget, in US dollars."
  type        = number
}

variable "budget_alert_emails" {
  description = "Who is emailed when the account's actual cost passes 80% of its budget."
  type        = list(string)
}
