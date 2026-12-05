variable "name" {
  description = "User pool name, e.g. courtmastr-prod."
  type        = string
}

variable "deletion_protection" {
  description = "Refuse DeleteUserPool (on in prod)."
  type        = bool
}

variable "domain_prefix" {
  description = "Cognito hosted domain prefix (<prefix>.auth.<region>.amazoncognito.com); globally unique per region."
  type        = string
}

variable "callback_urls" {
  description = "OAuth redirect URIs of the SPA (https://<host>/login)."
  type        = list(string)
}

variable "logout_urls" {
  description = "OAuth sign-out URIs of the SPA."
  type        = list(string)
}

variable "google_client_id" {
  description = "Google OAuth client id; empty disables Google sign-in."
  type        = string
  default     = ""
}

variable "google_client_secret" {
  description = "Google OAuth client secret (TF_VAR_google_client_secret; never committed)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "password_minimum_length" {
  description = "Password minimum for new and changed passwords. Migrated Firebase passwords shorter than this still sign in."
  type        = number
  default     = 8

  validation {
    condition     = var.password_minimum_length >= 6 && var.password_minimum_length <= 99
    error_message = "Cognito allows 6 to 99."
  }
}

variable "ses_sender" {
  description = "Send the pool's email through this verified SES identity. null: Cognito's default sender (about 50 emails a day)."
  type = object({
    identity_arn = string
    from_address = string
  })
  default = null
}

variable "triggers" {
  description = "Trigger functions (live aliases)."
  type = map(object({
    function_name = string
    alias_name    = string
    alias_arn     = string
  }))

  validation {
    condition     = length(setsubtract(["pre_sign_up", "post_confirmation", "user_migration", "pre_token_generation"], keys(var.triggers))) == 0
    error_message = "triggers needs pre_sign_up, post_confirmation, user_migration and pre_token_generation."
  }
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
