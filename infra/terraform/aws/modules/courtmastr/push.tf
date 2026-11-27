# Mobile push (mobile MVP): SNS platform applications and the push stream consumer. Pay per use only: SNS mobile push
# has no fixed cost (first million publishes a month free), the consumer is a Lambda on the table stream. A platform
# is off until its credentials are set (TF_VAR_*, never committed); alerts then stay in the in-app inbox.

locals {
  # Whether a credential is set is not secret; the credential itself stays sensitive.
  push_apns_enabled = nonsensitive(var.push_apns_signing_key != "")
  push_fcm_enabled  = nonsensitive(var.push_fcm_service_account_json != "")

  push_applications = merge(
    local.push_apns_enabled ? { apns = "APNS", apns_sandbox = "APNS_SANDBOX" } : {},
    local.push_fcm_enabled ? { fcm = "GCM" } : {},
  )
}

check "push_apns_complete" {
  assert {
    condition     = !local.push_apns_enabled || (var.push_apns_key_id != "" && var.push_apns_team_id != "" && var.push_apns_bundle_id != "")
    error_message = "APNs token auth needs push_apns_key_id, push_apns_team_id and push_apns_bundle_id with push_apns_signing_key."
  }
}

resource "aws_sns_platform_application" "push" {
  for_each = local.push_applications

  name     = "${local.prefix}-${replace(each.key, "_", "-")}"
  platform = each.value
  # APNs: token-based auth (.p8 signing key, key id, team and bundle). FCM: HTTP v1 service account JSON.
  platform_credential      = each.value == "GCM" ? var.push_fcm_service_account_json : var.push_apns_signing_key
  platform_principal       = each.value == "GCM" ? null : var.push_apns_key_id
  apple_platform_team_id   = each.value == "GCM" ? null : var.push_apns_team_id
  apple_platform_bundle_id = each.value == "GCM" ? null : var.push_apns_bundle_id
}

module "push" {
  source = "../lambda-function"

  name         = "${local.prefix}-push"
  description  = "CourtMastr stream consumer: in-app notifications to SNS mobile push, and derived alerts (next up, delay, check-in open)."
  service_name = "courtmastr-push"
  handler      = "index.pushHandler"
  artifact     = local.artifact["realtime"]
  memory_size  = 512
  timeout      = 60
  environment = {
    TABLE_NAME            = module.table.name
    PUSH_APNS_ARN         = try(aws_sns_platform_application.push["apns"].arn, "")
    PUSH_APNS_SANDBOX_ARN = try(aws_sns_platform_application.push["apns_sandbox"].arn, "")
    PUSH_FCM_ARN          = try(aws_sns_platform_application.push["fcm"].arn, "")
  }
  policy_statements = concat(
    # Reads devices, preferences, matches and registrations; writes derived notifications, their markers and the
    # device's endpoint ARN; deletes devices whose endpoint is gone.
    [{ sid = "Table", actions = concat(local.ddb_read, local.ddb_write), resources = local.table_arns }],
    length(local.push_applications) > 0 ? [
      {
        sid       = "PushEndpoints"
        actions   = ["sns:CreatePlatformEndpoint"]
        resources = [for app in aws_sns_platform_application.push : app.arn]
      },
      {
        sid       = "PushPublish"
        actions   = ["sns:Publish", "sns:DeleteEndpoint", "sns:SetEndpointAttributes", "sns:GetEndpointAttributes"]
        resources = ["arn:${local.partition}:sns:${local.region}:${local.account}:endpoint/*/${local.prefix}-*/*"]
      },
    ] : [],
  )
  log_retention_days     = var.log_retention_days
  permissions_boundary   = local.app_boundary_arn
  tracing                = var.tracing || contains(var.tracing_functions, "push")
  deployment_environment = var.environment
  tags                   = local.tags
}

module "push_stream" {
  source = "../stream-consumer"

  name                    = "${local.prefix}-push"
  stream_arn              = module.table.stream_arn
  function_arn            = module.push.alias_arn
  role_name               = module.push.role_name
  item_types              = local.stream_filters.push
  batching_window_seconds = 2
  tags                    = local.tags
}
