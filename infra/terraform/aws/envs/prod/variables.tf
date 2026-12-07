variable "aws_account_id" {
  description = "The prod AWS account id (12 digits). Set in terraform.tfvars (git-ignored) or TF_VAR_aws_account_id."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id is the 12-digit account id."
  }
}

variable "region" {
  description = "AWS region (O2: us-east-1, which CloudFront certificates also require)."
  type        = string
  default     = "us-east-1"

  validation {
    condition     = var.region == "us-east-1"
    error_message = "CourtMastr runs in us-east-1 (ADR-001 O2)."
  }
}

variable "github_repository" {
  description = "owner/name of the repository (tags only here; the OIDC trust is in bootstrap)."
  type        = string
  default     = "courtmastr/courtmastr-app"
}

variable "lambda_artifacts_dir" {
  description = "Directory with the npm run bundle:lambdas zips. Empty: <repo>/build/lambda. Ignored when artifact_bucket is set."
  type        = string
  default     = ""
}

variable "artifact_bucket" {
  description = "Artifacts bucket (bootstrap output) to take the zips from, at <artifact_version>/<artifact>.zip. Empty: local zips."
  type        = string
  default     = ""
}

variable "artifact_version" {
  description = "Artifact version (the git sha CI uploaded) when artifact_bucket is set."
  type        = string
  default     = ""
}

variable "spa_release" {
  description = "SPA release served from s3://<spa bucket>/releases/<spa_release>/."
  type        = string
  default     = "initial"
}

variable "domain_names" {
  description = "Custom host names (first is the app URL). Empty: the cloudfront.net name."
  type        = list(string)
  default     = ["courtmastr.com", "www.courtmastr.com"]
}

variable "certificate_validated" {
  description = "True once the ACM certificate for domain_names is ISSUED (README step 7)."
  type        = bool
  default     = true
}

variable "email_domain" {
  description = "Domain verified in SES for sign-up and password-reset email. Set after the bootstrap stack grants the deploy role SES access (README step 12)."
  type        = string
  default     = "courtmastr.com"
}

variable "email_ses_enabled" {
  description = "True once email_domain is verified in SES and the account is out of the SES sandbox (README step 12)."
  type        = bool
  default     = false
}

variable "extra_app_origins" {
  description = "More https origins for OAuth redirects and uploads CORS."
  type        = list(string)
  default     = ["https://www.courtmastr.com", "https://d30pali5gvctps.cloudfront.net"]
}

variable "cognito_domain_prefix" {
  description = "Cognito hosted domain prefix (unique in us-east-1)."
  type        = string
  default     = "courtmastr-prod"
}

variable "google_client_id" {
  description = "Google OAuth client id for this environment (empty: Google sign-in off)."
  type        = string
  default     = "137312981992-htjtbq4irqku934920rd6bc1si7c5gmm.apps.googleusercontent.com"
}

variable "google_client_secret" {
  description = "Google OAuth client secret: TF_VAR_google_client_secret, never committed."
  type        = string
  default     = ""
  sensitive   = true
}

variable "firebase_web_api_key" {
  description = "Firebase web API key for the Migrate User trigger (empty: lazy migration off). A public browser identifier of project courtmaster-v2, not a secret."
  type        = string
  default     = "AIzaSyAiCLrYmiFZyM_fNVxVvf34AaVHn_bPWOY"
}

variable "github_bug_report_repository" {
  description = "owner/name that bug reports are filed in (empty: stored only)."
  type        = string
  default     = ""
}

variable "alert_emails" {
  description = "Email addresses that get alarms, budget and cost anomaly alerts (each confirms an AWS subscription email). Set in terraform.tfvars."
  type        = list(string)
  default     = []
}

variable "monthly_budget_usd" {
  description = "Monthly cost budget of this account in USD (ADR-001 4.9: 10). Alerts at 80% and 100% of actual spend."
  type        = number
  default     = 10
}

variable "forecast_alert_usd" {
  description = "Alert when the month's forecast spend is above this many USD (ADR-001 4.9: 5)."
  type        = number
  default     = 5
}

variable "cost_anomaly_detection" {
  description = "create a services anomaly monitor, subscribe to an existing one (existing + cost_anomaly_monitor_arn), or off."
  type        = string
  default     = "create"
}

variable "cost_anomaly_monitor_arn" {
  description = "Existing services anomaly monitor ARN (Billing > Cost Anomaly Detection), for cost_anomaly_detection = existing."
  type        = string
  default     = ""
}

variable "alarm_profile" {
  description = "CloudWatch alarms: minimal (default: 10 alarms, the whole CloudWatch free tier, which every account of the AWS Organization shares, so staging runs with off), off (none), critical (29 alarms, about $2-3/month) or all (about 110 alarms, roughly $11/month more)."
  type        = string
  default     = "minimal"
}

variable "tracing_functions" {
  description = "Function short names with X-Ray active tracing (incident debugging), e.g. [\"api-match-commands\", \"projector\"]."
  type        = list(string)
  default     = []
}

# ------------------------------------------------------------------ mobile push (SNS platform applications; never committed)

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
