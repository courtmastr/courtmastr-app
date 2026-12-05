# CourtMastr prod (its own AWS account, us-east-1). Deletion protection on the table and the user pool, the
# DYNAMODB_DESIGN section 2 throughput ceilings (2,000 RRU/s, 500 WRU/s) and 30-day logs (O13).

locals {
  lambda_artifacts = var.artifact_bucket != "" ? {
    local_dir = null
    s3_bucket = var.artifact_bucket
    version   = var.artifact_version
    } : {
    # Relative, not abspath: the path is stored in state, so an absolute one differs between CI and laptops.
    local_dir = var.lambda_artifacts_dir != "" ? var.lambda_artifacts_dir : "${path.root}/../../../../../build/lambda"
    s3_bucket = null
    version   = null
  }
}

module "courtmastr" {
  source = "../../modules/courtmastr"

  environment      = "prod"
  lambda_artifacts = local.lambda_artifacts
  spa_release      = var.spa_release

  domain_names          = var.domain_names
  certificate_validated = var.certificate_validated
  extra_app_origins     = var.extra_app_origins
  email_domain          = var.email_domain
  email_ses_enabled     = var.email_ses_enabled

  cognito_domain_prefix        = var.cognito_domain_prefix
  google_client_id             = var.google_client_id
  google_client_secret         = var.google_client_secret
  firebase_web_api_key         = var.firebase_web_api_key
  github_bug_report_repository = var.github_bug_report_repository

  push_apns_signing_key         = var.push_apns_signing_key
  push_apns_key_id              = var.push_apns_key_id
  push_apns_team_id             = var.push_apns_team_id
  push_apns_bundle_id           = var.push_apns_bundle_id
  push_fcm_service_account_json = var.push_fcm_service_account_json

  alert_emails             = var.alert_emails
  monthly_budget_usd       = var.monthly_budget_usd
  forecast_alert_usd       = var.forecast_alert_usd
  cost_anomaly_detection   = var.cost_anomaly_detection
  cost_anomaly_monitor_arn = var.cost_anomaly_monitor_arn
  alarm_profile            = var.alarm_profile
  tracing_functions        = var.tracing_functions

  deletion_protection           = true
  table_max_read_request_units  = 2000
  table_max_write_request_units = 500
  log_retention_days            = 30

  api_throttling_rate_limit  = 200
  api_throttling_burst_limit = 400
  # The stage throttle also counts the broadcaster's PostToConnection calls: one score fans out to every live
  # subscriber at once (up to the 1,500 viewer cap plus displays), so the burst must cover a whole fan-out.
  # Pay-per-message, no idle cost; stays under the account's 10,000 rps / 5,000 burst.
  ws_throttling_rate_limit  = 2000
  ws_throttling_burst_limit = 2000
}
