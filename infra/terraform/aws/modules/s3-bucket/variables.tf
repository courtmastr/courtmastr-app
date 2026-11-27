variable "name" {
  description = "Globally unique bucket name."
  type        = string
}

variable "versioning" {
  description = "Keep object versions (state bucket, artifacts)."
  type        = bool
  default     = false
}

variable "noncurrent_version_days" {
  description = "Days before noncurrent versions expire (when versioning is on)."
  type        = number
  default     = 90
}

variable "expire_prefixes" {
  description = "Key prefix -> days until objects under it expire."
  type        = map(number)
  default     = {}
}

variable "cors_rules" {
  description = "CORS rules (the uploads bucket accepts presigned PUTs from the SPA origins)."
  type = list(object({
    allowed_methods = list(string)
    allowed_origins = list(string)
    allowed_headers = optional(list(string), [])
    expose_headers  = optional(list(string), [])
    max_age_seconds = optional(number, 3000)
  }))
  default = []
}

variable "force_destroy" {
  description = "Allow terraform destroy to delete a non-empty bucket. Never in prod."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
