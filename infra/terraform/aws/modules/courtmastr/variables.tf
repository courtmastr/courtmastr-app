variable "environment" {
  description = "staging or prod; one environment per AWS account (O2)."
  type        = string

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment is staging or prod."
  }
}

variable "lambda_artifacts" {
  description = "Where the Lambda zips come from: local_dir (npm run bundle:lambdas output) or s3_bucket + version (<version>/<artifact>.zip in the artifacts bucket)."
  type = object({
    local_dir = optional(string)
    s3_bucket = optional(string)
    version   = optional(string)
  })

  validation {
    condition     = (var.lambda_artifacts.local_dir != null) != (var.lambda_artifacts.s3_bucket != null && var.lambda_artifacts.version != null)
    error_message = "Set lambda_artifacts.local_dir, or both lambda_artifacts.s3_bucket and lambda_artifacts.version."
  }
}

variable "spa_release" {
  description = "SPA release prefix under s3://<spa bucket>/releases/ that CloudFront serves."
  type        = string
}

variable "internal_docs_auth_sha256" {
  description = "SHA-256 of the Authorization header for the full API reference at /developers/internal. Empty: refused (production)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "domain_names" {
  description = "Custom host names for the distribution (first one is the app URL). Empty: use the cloudfront.net name."
  type        = list(string)
  default     = []
}

variable "certificate_validated" {
  description = "Set true after the ACM DNS validation records are in place and the certificate is ISSUED; only then are the aliases attached."
  type        = bool
  default     = false
}

variable "extra_app_origins" {
  description = "More https origins allowed for OAuth redirects, uploads CORS and bug report page URLs (e.g. the cloudfront.net name next to the custom domain)."
  type        = list(string)
  default     = []
}

variable "cognito_domain_prefix" {
  description = "Cognito hosted domain prefix; must be unique in the region."
  type        = string
}

variable "google_client_id" {
  description = "Google OAuth client id (empty: Google sign-in off)."
  type        = string
  default     = ""
}

variable "google_client_secret" {
  description = "Google OAuth client secret (set TF_VAR_google_client_secret)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "password_minimum_length" {
  description = "Cognito password minimum length for new and changed passwords."
  type        = number
  default     = 8
}

variable "email_domain" {
  description = "Domain to verify in SES for the user pool's email (codes, password resets). Empty: no SES identity."
  type        = string
  default     = ""
}

variable "email_from_address" {
  description = "FROM address for user pool email when SES is on. Empty: CourtMastr <no-reply@email_domain>."
  type        = string
  default     = ""
}

variable "email_ses_enabled" {
  description = "Set true after the email_dkim_records are in DNS, the identity is verified and the SES account is out of the sandbox; only then does the user pool send through SES. In the sandbox SES delivers to verified addresses only, so sign-up codes would not arrive."
  type        = bool
  default     = false

  validation {
    condition     = !var.email_ses_enabled || var.email_domain != ""
    error_message = "email_ses_enabled needs email_domain."
  }
}

variable "firebase_web_api_key" {
  description = "Firebase web API key used by the Migrate User trigger (the public web key, not a service account). Empty disables lazy migration."
  type        = string
  default     = ""
}

variable "github_bug_report_repository" {
  description = "owner/name that bug reports are filed in (empty: reports are stored, not forwarded)."
  type        = string
  default     = ""
}

variable "public_ws_enabled" {
  description = "Global switch for public live tickets over WebSocket. On, tournaments with live scores and venue displays get push; everyone else polls CloudFront."
  type        = bool
  default     = false
}

variable "deletion_protection" {
  description = "Deletion protection on the table and the user pool."
  type        = bool
}

variable "table_max_read_request_units" {
  description = "DynamoDB on-demand read ceiling (RRU/s) per table and GSI."
  type        = number
}

variable "table_max_write_request_units" {
  description = "DynamoDB on-demand write ceiling (WRU/s) per table and GSI."
  type        = number
}

variable "log_retention_days" {
  description = "Log retention for every function and API (O13: 30 days in prod, 14 in staging)."
  type        = number
}

variable "api_throttling_rate_limit" {
  description = "HTTP API stage rate limit (requests/s)."
  type        = number
}

variable "api_throttling_burst_limit" {
  description = "HTTP API stage burst."
  type        = number
}

variable "ws_throttling_rate_limit" {
  description = "WebSocket stage rate limit."
  type        = number
}

variable "ws_throttling_burst_limit" {
  description = "WebSocket stage burst."
  type        = number
}

variable "api_memory_overrides" {
  description = "Memory (MB) per API tag function, over the defaults (512; match-commands 1024)."
  type        = map(number)
  default     = {}
}

variable "public_reserved_concurrency" {
  description = "Reserved concurrency of the unauthenticated `public` function (-1: none). Needs account concurrency headroom."
  type        = number
  default     = -1
}

variable "tracing" {
  description = "X-Ray active tracing on every function (Lambda samples 1 request/s plus 5%; for incident debugging)."
  type        = bool
  default     = false
}

variable "tracing_functions" {
  description = "X-Ray active tracing on these functions only, by short name: api-<tag>, authorizer, realtime-ws, broadcaster, projector, push, cognito-<trigger>."
  type        = list(string)
  default     = []
}

variable "alert_emails" {
  description = "Email addresses subscribed to the environment's alerts topic (alarms, budget, cost anomalies)."
  type        = list(string)
  default     = []
}

variable "alarm_profile" {
  description = "CloudWatch alarms. minimal: 10 single-metric alarms that fit the free tier (account-wide Lambda errors and throttles, API 5xx and p95, WebSocket errors, DynamoDB throttles, stream lag, the projector DLQ); no per-function alarms. critical: the per-function alarms on the functions ADR-001 4.9 names plus every environment alarm, 29 alarms (about $2-3/month). all: errors, throttles and p95 duration on every function, about 110 alarms (roughly $11/month more). off: no alarms (zero idle cost; budget and cost anomaly alerts stay)."
  type        = string
  default     = "critical"

  validation {
    condition     = contains(["off", "minimal", "critical", "all"], var.alarm_profile)
    error_message = "alarm_profile is off, minimal, critical or all."
  }
}

variable "monthly_budget_usd" {
  description = "Monthly AWS Budgets cost budget of the account (alerts at 80% and 100% of actual). 0 disables it."
  type        = number
  default     = 10
}

variable "forecast_alert_usd" {
  description = "Alert when the month's forecast spend exceeds this amount."
  type        = number
  default     = 5
}

variable "cost_anomaly_detection" {
  description = "create (a new AWS-services anomaly monitor), existing (subscribe to cost_anomaly_monitor_arn) or off."
  type        = string
  default     = "create"
}

variable "cost_anomaly_monitor_arn" {
  description = "The account's existing services anomaly monitor, for cost_anomaly_detection = existing."
  type        = string
  default     = ""
}

variable "cloudfront_price_class" {
  description = "CloudFront price class."
  type        = string
  default     = "PriceClass_100"
}

# ------------------------------------------------------------------ mobile push (SNS platform applications)

variable "push_apns_signing_key" {
  description = "APNs token-auth signing key (.p8 contents) for SNS mobile push. Empty: iOS push off. Set TF_VAR_push_apns_signing_key."
  type        = string
  default     = ""
  sensitive   = true
}

variable "push_apns_key_id" {
  description = "APNs signing key id (10 characters)."
  type        = string
  default     = ""
}

variable "push_apns_team_id" {
  description = "Apple developer team id."
  type        = string
  default     = ""
}

variable "push_apns_bundle_id" {
  description = "iOS app bundle id (for example app.courtmastr.mobile)."
  type        = string
  default     = ""
}

variable "push_fcm_service_account_json" {
  description = "Firebase Cloud Messaging HTTP v1 service account JSON for SNS mobile push. Empty: Android push off. Set TF_VAR_push_fcm_service_account_json."
  type        = string
  default     = ""
  sensitive   = true
}
