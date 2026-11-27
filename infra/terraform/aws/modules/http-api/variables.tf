variable "name" {
  description = "API name, e.g. courtmastr-prod-api."
  type        = string
}

variable "stage_name" {
  description = "Stage name; also the first path segment (/v1)."
  type        = string
  default     = "v1"
}

variable "functions" {
  description = "Per-tag functions keyed like routes.gen.json `functions` (tag folder names)."
  type = map(object({
    function_name    = string
    alias_name       = string
    alias_invoke_arn = string
  }))
}

variable "authorizer" {
  description = "The volunteer REQUEST authorizer function."
  type = object({
    function_name    = string
    alias_name       = string
    alias_invoke_arn = string
  })
}

variable "authorizer_cache_ttl_seconds" {
  description = "Authorizer decision cache; PIN rotation converges within this time (ADR-001 4.4)."
  type        = number
  default     = 300
}

variable "jwt_issuer" {
  description = "Cognito issuer URL, https://cognito-idp.<region>.amazonaws.com/<pool id>."
  type        = string
}

variable "jwt_audience" {
  description = "Accepted app client ids (access tokens carry client_id)."
  type        = list(string)
}

variable "throttling_rate_limit" {
  description = "Stage default steady-state requests per second."
  type        = number
}

variable "throttling_burst_limit" {
  description = "Stage default burst."
  type        = number
}

variable "public_write_rate_limit" {
  description = "Per-route rate for unauthenticated writes."
  type        = number
  default     = 20
}

variable "public_write_burst_limit" {
  description = "Per-route burst for unauthenticated writes."
  type        = number
  default     = 40
}

variable "log_retention_days" {
  description = "Access log retention."
  type        = number
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
