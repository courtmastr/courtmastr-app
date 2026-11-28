variable "path_prefix" {
  description = "Parameter path prefix, e.g. /courtmastr/prod."
  type        = string

  validation {
    condition     = can(regex("^/[A-Za-z0-9/_.-]+[^/]$", var.path_prefix))
    error_message = "path_prefix starts with / and has no trailing slash."
  }
}

variable "parameters" {
  description = "Parameter name (under path_prefix) -> description."
  type        = map(string)
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
