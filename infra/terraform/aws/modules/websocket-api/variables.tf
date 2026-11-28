variable "name" {
  description = "API name, e.g. courtmastr-prod-ws."
  type        = string
}

variable "stage_name" {
  description = "Stage name (the URL path), v1."
  type        = string
  default     = "v1"
}

variable "function" {
  description = "The realtime WebSocket route function (live alias)."
  type = object({
    function_name    = string
    alias_name       = string
    alias_invoke_arn = string
  })
}

variable "throttling_rate_limit" {
  description = "Stage messages/connects per second."
  type        = number
}

variable "throttling_burst_limit" {
  description = "Stage burst."
  type        = number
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
