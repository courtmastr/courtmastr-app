variable "name" {
  description = "Function name (also the role and log group name), e.g. courtmastr-prod-api-match-commands."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9-_]{1,64}$", var.name))
    error_message = "Lambda function names are at most 64 letters, digits, hyphens or underscores."
  }
}

variable "description" {
  description = "Function description."
  type        = string
  default     = ""
}

variable "service_name" {
  description = "POWERTOOLS_SERVICE_NAME for the logger."
  type        = string
}

variable "handler" {
  description = "Handler in the bundle, e.g. index.handler."
  type        = string
}

variable "artifact" {
  description = "Code package: a local zip (filename + source_code_hash) or an S3 object (s3_bucket + s3_key)."
  type = object({
    filename         = optional(string)
    source_code_hash = optional(string)
    s3_bucket        = optional(string)
    s3_key           = optional(string)
  })

  validation {
    condition     = (var.artifact.filename != null) != (var.artifact.s3_bucket != null && var.artifact.s3_key != null)
    error_message = "Set either artifact.filename or both artifact.s3_bucket and artifact.s3_key."
  }
}

variable "memory_size" {
  description = "Memory in MB (CPU scales with it)."
  type        = number
  default     = 512
}

variable "timeout" {
  description = "Timeout in seconds."
  type        = number
  default     = 10
}

variable "environment" {
  description = "Environment variables (never secrets: those come from SSM at runtime)."
  type        = map(string)
  default     = {}
}

variable "policy_statements" {
  description = "Least-privilege IAM statements for the function role (logs are added by the module)."
  type = list(object({
    sid       = string
    effect    = optional(string, "Allow")
    actions   = list(string)
    resources = list(string)
    conditions = optional(list(object({
      test     = string
      variable = string
      values   = list(string)
    })), [])
  }))
  default = []
}

variable "reserved_concurrency" {
  description = "Reserved concurrency cap (-1 = none). Caps cost on public-facing functions; needs account concurrency headroom."
  type        = number
  default     = -1
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention."
  type        = number
}

variable "log_level" {
  description = "POWERTOOLS_LOG_LEVEL."
  type        = string
  default     = "INFO"
}

variable "deployment_environment" {
  description = "staging or prod: COURTMASTR_ENV, the Environment dimension of the EMF custom metrics (namespace CourtMastr)."
  type        = string
}

variable "tracing" {
  description = "X-Ray active tracing (off by default; switch on for incident debugging)."
  type        = bool
  default     = false
}

variable "role_path" {
  description = "IAM path of the function role. The CI deploy role may only manage roles under this path."
  type        = string
  default     = "/courtmastr-app/"
}

variable "permissions_boundary" {
  description = "Permissions boundary ARN of the function role (bootstrap's <prefix>-app-boundary; the CI deploy role may only create roles that carry it)."
  type        = string
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
