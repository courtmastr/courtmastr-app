# Alarms, dashboard, alerts topic, budget and cost anomaly alerts (ADR-001 4.9, E10). Function short names are the
# function name without the courtmastr-<env>- prefix; tracing_functions uses the same names.

locals {
  function_names = merge(
    { for tag, fn in module.api : "api-${tag}" => fn.function_name },
    {
      "authorizer"  = module.authorizer.function_name
      "realtime-ws" = module.realtime_ws.function_name
      "broadcaster" = module.broadcaster.function_name
      "projector"   = module.projector.function_name
      "push"        = module.push.function_name
    },
    { for key, fn in module.trigger : "cognito-${replace(key, "_", "-")}" => fn.function_name },
  )

  # The functions ADR-001 4.9 alarms on (match-commands, the stream consumers, the authorizer, the Cognito triggers),
  # plus the WebSocket routes and the unauthenticated `public` function. p95 ceilings sit well under each timeout:
  # API Gateway gives up at 29 s, Cognito triggers at 5 s.
  critical_alarms = {
    "api-match-commands"           = { throttles = false, duration_p95_ms = 2000 }
    "api-public"                   = { throttles = true, duration_p95_ms = 2000 }
    "authorizer"                   = { throttles = false, duration_p95_ms = 1000 }
    "realtime-ws"                  = { throttles = false, duration_p95_ms = 2000 }
    "broadcaster"                  = { throttles = false, duration_p95_ms = null }
    "projector"                    = { throttles = false, duration_p95_ms = null }
    "cognito-pre-sign-up"          = { throttles = false, duration_p95_ms = null }
    "cognito-post-confirmation"    = { throttles = false, duration_p95_ms = null }
    "cognito-user-migration"       = { throttles = false, duration_p95_ms = 3000 }
    "cognito-pre-token-generation" = { throttles = false, duration_p95_ms = 3000 }
  }

  # alarm_profile = all: every function, with a p95 ceiling of half its timeout unless the critical set has one.
  function_timeouts = merge(
    { for tag, _ in module.api : "api-${tag}" => 28 },
    { "authorizer" = 10, "realtime-ws" = 10, "broadcaster" = 60, "projector" = 120, "push" = 60 },
    { for key, _ in module.trigger : "cognito-${replace(key, "_", "-")}" => 5 },
  )

  function_alarms = contains(["minimal", "off"], var.alarm_profile) ? {} : var.alarm_profile == "all" ? {
    for key, name in local.function_names : key => {
      function_name   = name
      errors          = true
      throttles       = true
      duration_p95_ms = try(local.critical_alarms[key].duration_p95_ms, null) != null ? local.critical_alarms[key].duration_p95_ms : local.function_timeouts[key] * 500
    }
    } : {
    for key, alarm in local.critical_alarms : key => {
      function_name   = local.function_names[key]
      errors          = true
      throttles       = alarm.throttles
      duration_p95_ms = alarm.duration_p95_ms
    }
  }
}

check "alarmed_functions_exist" {
  assert {
    condition     = alltrue([for key in concat(keys(local.critical_alarms), var.tracing_functions) : contains(keys(local.function_names), key)])
    error_message = "critical_alarms or tracing_functions names a function the environment does not have (short names: api-<tag>, authorizer, realtime-ws, broadcaster, projector, push, cognito-<trigger>)."
  }
}

module "observability" {
  source = "../observability"

  name                = local.prefix
  environment         = var.environment
  alert_emails        = var.alert_emails
  alarm_profile       = contains(["minimal", "off"], var.alarm_profile) ? var.alarm_profile : "full"
  functions           = local.function_alarms
  dashboard_functions = sort(values(local.function_names))
  # The push consumer is alarmed outside `minimal` only, so minimal stays inside the 10 free alarms.
  stream_consumers = merge(
    {
      projector   = { function_name = module.projector.function_name, dlq_name = module.projector_stream.dlq_name, dlq_alarm_when_minimal = true }
      broadcaster = { function_name = module.broadcaster.function_name, dlq_name = module.broadcaster_stream.dlq_name }
    },
    contains(["minimal", "off"], var.alarm_profile) ? {} : { push = { function_name = module.push.function_name, dlq_name = module.push_stream.dlq_name } },
  )
  http_api                   = { api_id = module.http_api.api_id, stage = module.http_api.stage_name }
  websocket_api              = { api_id = module.websocket.api_id, stage = module.websocket.stage_name }
  table_name                 = module.table.name
  cloudfront_distribution_id = module.cdn.distribution_id
  monthly_budget_usd         = var.monthly_budget_usd
  forecast_alert_usd         = var.forecast_alert_usd
  cost_anomaly_detection     = var.cost_anomaly_detection
  cost_anomaly_monitor_arn   = var.cost_anomaly_monitor_arn
  tags                       = local.tags
}
