# One member account and its budget, applied in the management account.

terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

resource "aws_organizations_account" "this" {
  name      = var.name
  email     = var.email
  parent_id = var.parent_id
  role_name = var.role_name
  tags      = var.tags

  # Destroy closes the account. Without this it only removes it from the
  # organization, which fails for a new account (no payment method or support
  # plan of its own) and leaves it running if it succeeds. A closed account can
  # be reopened for 90 days; its email is never usable again.
  close_on_deletion = true

  lifecycle {
    # Organizations can't read role_name back, and a change would replace
    # (close) the account.
    ignore_changes = [role_name]
  }
}

# Budgets live in the management account, which pays every account's bill.
resource "aws_budgets_budget" "monthly" {
  name         = "${var.name}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    name   = "LinkedAccount"
    values = [aws_organizations_account.this.id]
  }

  # Actual cost, not forecast: a new account has no history to forecast from.
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = var.budget_alert_emails
  }
}
