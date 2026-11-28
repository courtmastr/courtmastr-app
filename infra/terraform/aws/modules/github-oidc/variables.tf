variable "name_prefix" {
  description = "Resource name prefix of the environment in this account, e.g. courtmastr-prod."
  type        = string
}

variable "github_repository" {
  description = "owner/name of the GitHub repository allowed to assume the roles."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository is owner/name."
  }
}

variable "github_environment" {
  description = "GitHub Environment whose jobs may assume the deploy role (staging or prod)."
  type        = string
}

variable "state_bucket_arn" {
  description = "Terraform state bucket ARN."
  type        = string
}

variable "artifacts_bucket_arn" {
  description = "Lambda artifacts bucket ARN."
  type        = string
}

variable "parameter_root" {
  description = "SSM path (without leading slash) the deploy role may manage, e.g. courtmastr/prod."
  type        = string
}

variable "ci_role_path" {
  description = "IAM path of the CI roles (outside app_role_path, so the deploy role cannot edit them)."
  type        = string
  default     = "/courtmastr-ci/"
}

variable "app_role_path" {
  description = "IAM path of the application roles the deploy role manages."
  type        = string
  default     = "/courtmastr-app/"
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}

variable "deploy_role_name" {
  description = "Name of the CI deploy role. Defaults to <name_prefix>-gha-deploy."
  type        = string
  default     = null
}

variable "plan_role_name" {
  description = "Name of the CI plan role. Defaults to <name_prefix>-gha-plan."
  type        = string
  default     = null
}
