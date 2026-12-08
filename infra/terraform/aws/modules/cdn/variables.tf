variable "name" {
  description = "Name prefix, e.g. courtmastr-prod."
  type        = string
}

variable "spa_bucket" {
  description = "SPA bucket (releases/<version>/...)."
  type = object({
    id                   = string
    arn                  = string
    regional_domain_name = string
  })
}

variable "spa_release" {
  description = "SPA release prefix the distribution serves (s3://<spa bucket>/releases/<spa_release>/). Moving it is the SPA deploy and rollback."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9._-]{1,64}$", var.spa_release))
    error_message = "spa_release is one path segment."
  }
}

variable "public_bucket" {
  description = "Projector-written public read models (public/*)."
  type = object({
    id                   = string
    arn                  = string
    regional_domain_name = string
  })
}

variable "uploads_bucket" {
  description = "Uploads bucket; only branding/* is served."
  type = object({
    id                   = string
    arn                  = string
    regional_domain_name = string
  })
}

variable "api_origin_domain" {
  description = "HTTP API execute-api host name."
  type        = string
}

variable "origin_verify_secret" {
  description = "Secret CloudFront sends to the HTTP API as the x-origin-verify origin header; the API trusts cloudfront-viewer-address only with it."
  type        = string
  sensitive   = true
}

variable "aliases" {
  description = "Custom host names (need certificate_arn; DNS stays with the current provider, O3)."
  type        = list(string)
  default     = []
}

variable "certificate_arn" {
  description = "Issued ACM certificate in us-east-1 covering the aliases; null uses the cloudfront.net certificate."
  type        = string
  default     = null
}

variable "price_class" {
  description = "CloudFront price class (PriceClass_100: North America and Europe edges, the cheapest)."
  type        = string
  default     = "PriceClass_100"
}

variable "content_security_policy" {
  description = "Content-Security-Policy without frame-ancestors (the module adds it per behavior)."
  type        = string
}

variable "internal_docs_auth_sha256" {
  description = "SHA-256 (hex) of the Authorization header that opens /developers/internal. Empty refuses every request (production)."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = var.internal_docs_auth_sha256 == "" || can(regex("^[0-9a-f]{64}$", var.internal_docs_auth_sha256))
    error_message = "internal_docs_auth_sha256 is empty or 64 lower-case hex characters (npm run api:docs:password)."
  }
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
