variable "aws_account_id" {
  description = "Account being bootstrapped (12 digits): the staging or the prod account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id is the 12-digit account id."
  }
}

variable "environment" {
  description = "The environment this account hosts: staging or prod (O2)."
  type        = string

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment is staging or prod."
  }
}

variable "region" {
  description = "AWS region (O2: us-east-1)."
  type        = string
  default     = "us-east-1"

  validation {
    condition     = var.region == "us-east-1"
    error_message = "CourtMastr runs in us-east-1 (ADR-001 O2)."
  }
}

variable "github_repository" {
  description = "owner/name of the GitHub repository whose workflows may assume the CI roles."
  type        = string
  default     = "courtmastr/courtmastr-app"
}
