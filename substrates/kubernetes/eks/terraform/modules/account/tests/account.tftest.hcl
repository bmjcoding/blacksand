# Destroy closes the account, it lands under the parent it's given, and its
# budget watches it alone.

mock_provider "aws" {
  mock_resource "aws_organizations_account" {
    defaults = { id = "123456789012" }
  }
}

variables {
  name                = "lab"
  email               = "aws+lab@example.com"
  parent_id           = "r-abcd"
  role_name           = "OrganizationAccountAccessRole"
  tags                = { purpose = "lab" }
  monthly_budget_usd  = 40
  budget_alert_emails = ["aws+alerts@example.com"]
}

run "destroy_closes_the_account" {
  command = apply

  assert {
    condition     = aws_organizations_account.this.close_on_deletion == true
    error_message = "close_on_deletion must be true, or destroy leaves the account running outside the organization's control."
  }

  assert {
    condition     = aws_organizations_account.this.parent_id == "r-abcd" && aws_organizations_account.this.email == "aws+lab@example.com" && aws_organizations_account.this.role_name == "OrganizationAccountAccessRole"
    error_message = "The account is created under the given parent, with the given email and admin role."
  }

  assert {
    condition     = one([for f in aws_budgets_budget.monthly.cost_filter : f.values if f.name == "LinkedAccount"]) == tolist(["123456789012"])
    error_message = "The budget counts this account's cost only."
  }

  assert {
    condition     = aws_budgets_budget.monthly.limit_amount == "40" && one(aws_budgets_budget.monthly.notification).subscriber_email_addresses == toset(["aws+alerts@example.com"])
    error_message = "The budget has the given limit and emails its alert."
  }
}
