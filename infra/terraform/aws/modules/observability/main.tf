# Alarms, the alerts topic, the dashboard, the monthly budget and cost anomaly alerts of one environment (ADR-001
# 4.9, E10, TO-10). Every alarm and alert goes to one SNS topic with email subscriptions. Pay-per-use only: standard
# resolution alarms (the first 10 of an account are free, then $0.10 per alarm metric a month), one dashboard (3 are
# free), and AWS Budgets and Cost Anomaly Detection, which are free.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  account   = data.aws_caller_identity.current.account_id
  partition = data.aws_partition.current.partition
  region    = data.aws_region.current.region
  t         = var.thresholds
  actions   = [aws_sns_topic.alerts.arn]

  error_functions    = { for key, fn in var.functions : key => fn if fn.errors }
  throttle_functions = { for key, fn in var.functions : key => fn if fn.throttles }
  duration_functions = { for key, fn in var.functions : key => fn if fn.duration_p95_ms != null }

  http_dims = { ApiId = var.http_api.api_id, Stage = var.http_api.stage }
  ws_dims   = { ApiId = var.websocket_api.api_id, Stage = var.websocket_api.stage }
  cf_dims   = { DistributionId = var.cloudfront_distribution_id, Region = "Global" }

  # minimal: at most 10 alarms, the CloudWatch free tier (shared by every account of an AWS Organization). Single-metric
  # alarms only (a metric math alarm bills each metric it reads), and no composite alarms ($0.50 each, never free).
  minimal = var.alarm_profile == "minimal"
  # off: no alarms at all (zero idle cost); the budget and cost anomaly alerts still publish to the topic.
  off              = var.alarm_profile == "off"
  stream_consumers = local.off ? {} : var.stream_consumers
  dlq_consumers    = { for key, c in local.stream_consumers : key => c if !local.minimal || c.dlq_alarm_when_minimal }
  dynamodb_alarms = local.minimal || local.off ? {} : {
    throttles     = { metric = "ThrottledRequests", description = "DynamoDB throttled requests on ${var.table_name}: the on-demand max throughput ceiling (or a hot key) was hit." }
    system-errors = { metric = "SystemErrors", description = "DynamoDB answered with internal server errors on ${var.table_name}." }
  }
  dynamodb_throttle_events = local.minimal && !local.off ? { read = "ReadThrottleEvents", write = "WriteThrottleEvents" } : {}
}

check "cost_anomaly_monitor" {
  assert {
    condition     = var.cost_anomaly_detection != "existing" || var.cost_anomaly_monitor_arn != ""
    error_message = "cost_anomaly_detection = existing needs cost_anomaly_monitor_arn."
  }
}

# ------------------------------------------------------------------ alerts topic

# SSE with the AWS managed SNS key would stop CloudWatch, Budgets and Cost Anomaly Detection from publishing (they
# cannot be granted that key), and a customer managed key costs $1/month (ADR-001 5); alerts carry no user data.
resource "aws_sns_topic" "alerts" {
  name = "${var.name}-alerts"
  tags = var.tags
}

data "aws_iam_policy_document" "alerts" {
  statement {
    sid     = "AccountServicesPublish"
    actions = ["sns:Publish"]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com", "budgets.amazonaws.com", "costalerts.amazonaws.com"]
    }
    resources = [aws_sns_topic.alerts.arn]
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
  }

  statement {
    sid = "AccountOwner"
    actions = [
      "sns:GetTopicAttributes", "sns:SetTopicAttributes", "sns:AddPermission", "sns:RemovePermission",
      "sns:DeleteTopic", "sns:Subscribe", "sns:ListSubscriptionsByTopic", "sns:Publish",
    ]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account}:root"]
    }
    resources = [aws_sns_topic.alerts.arn]
  }
}

resource "aws_sns_topic_policy" "alerts" {
  arn    = aws_sns_topic.alerts.arn
  policy = data.aws_iam_policy_document.alerts.json
}

resource "aws_sns_topic_subscription" "email" {
  for_each = toset(var.alert_emails)

  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = each.value
}

# ------------------------------------------------------------------ Lambda

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each = local.error_functions

  alarm_name          = "${var.name}-lambda-errors-${each.key}"
  alarm_description   = "${each.value.function_name} failed (unhandled error, timeout or out of memory). Logs: /aws/lambda/${each.value.function_name}."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = each.value.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "lambda_throttles" {
  for_each = local.throttle_functions

  alarm_name          = "${var.name}-lambda-throttles-${each.key}"
  alarm_description   = "${each.value.function_name} was throttled (reserved or account concurrency exhausted)."
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = each.value.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "lambda_duration" {
  for_each = local.duration_functions

  alarm_name          = "${var.name}-lambda-duration-p95-${each.key}"
  alarm_description   = "${each.value.function_name} p95 duration above ${each.value.duration_p95_ms} ms in 2 of 3 five-minute periods."
  namespace           = "AWS/Lambda"
  metric_name         = "Duration"
  dimensions          = { FunctionName = each.value.function_name }
  extended_statistic  = "p95"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = each.value.duration_p95_ms
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

# The account holds one environment (O2), so the account-wide Lambda metrics cover every function, including the
# ones without their own alarm.
resource "aws_cloudwatch_metric_alarm" "account_lambda_errors" {
  count = local.off ? 0 : 1

  alarm_name          = "${var.name}-lambda-errors-all"
  alarm_description   = "Some function of ${var.name} failed in the last 5 minutes; the dashboard's Lambda errors widget shows which."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

moved {
  from = aws_cloudwatch_metric_alarm.account_lambda_errors
  to   = aws_cloudwatch_metric_alarm.account_lambda_errors[0]
}

resource "aws_cloudwatch_metric_alarm" "account_lambda_throttles" {
  count = local.off ? 0 : 1

  alarm_name          = "${var.name}-lambda-throttles-all"
  alarm_description   = "Some function of ${var.name} was throttled: check the account concurrency quota (README step 1)."
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

moved {
  from = aws_cloudwatch_metric_alarm.account_lambda_throttles
  to   = aws_cloudwatch_metric_alarm.account_lambda_throttles[0]
}

# ------------------------------------------------------------------ HTTP API

resource "aws_cloudwatch_metric_alarm" "api_5xx_rate" {
  count = local.minimal || local.off ? 0 : 1

  alarm_name          = "${var.name}-api-5xx-rate"
  alarm_description   = "HTTP API 5xx above ${local.t.api_5xx_rate_percent}% of requests over 5 minutes (only with at least ${local.t.api_min_requests} requests). Correlate with the access log by requestId."
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.t.api_5xx_rate_percent
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags

  metric_query {
    id          = "rate"
    expression  = "IF(requests >= ${local.t.api_min_requests}, 100 * errors / requests, 0)"
    label       = "5xx rate (%)"
    return_data = true
  }

  metric_query {
    id = "errors"
    metric {
      namespace   = "AWS/ApiGateway"
      metric_name = "5xx"
      dimensions  = local.http_dims
      stat        = "Sum"
      period      = 300
    }
  }

  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/ApiGateway"
      metric_name = "Count"
      dimensions  = local.http_dims
      stat        = "Sum"
      period      = 300
    }
  }
}

moved {
  from = aws_cloudwatch_metric_alarm.api_5xx_rate
  to   = aws_cloudwatch_metric_alarm.api_5xx_rate[0]
}

# minimal: one metric instead of the rate (5xx / Count), so the alarm stays a single free alarm metric.
resource "aws_cloudwatch_metric_alarm" "api_5xx_count" {
  count = local.minimal ? 1 : 0

  alarm_name          = "${var.name}-api-5xx"
  alarm_description   = "HTTP API returned at least ${local.t.api_5xx_count} 5xx responses in 5 minutes. Correlate with the access log by requestId."
  namespace           = "AWS/ApiGateway"
  metric_name         = "5xx"
  dimensions          = local.http_dims
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.t.api_5xx_count
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "api_latency" {
  count = local.off ? 0 : 1

  alarm_name          = "${var.name}-api-latency-p95"
  alarm_description   = "HTTP API p95 latency above ${local.t.api_latency_p95_ms} ms in 2 of 3 five-minute periods."
  namespace           = "AWS/ApiGateway"
  metric_name         = "Latency"
  dimensions          = local.http_dims
  extended_statistic  = "p95"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.t.api_latency_p95_ms
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

moved {
  from = aws_cloudwatch_metric_alarm.api_latency
  to   = aws_cloudwatch_metric_alarm.api_latency[0]
}

# ------------------------------------------------------------------ WebSocket API

resource "aws_cloudwatch_metric_alarm" "websocket_errors" {
  count = local.off ? 0 : 1

  alarm_name          = "${var.name}-websocket-execution-errors"
  alarm_description   = "WebSocket API could not run its integration (realtime-ws). $connect refusals (401/403/429) are client errors and do not count."
  namespace           = "AWS/ApiGateway"
  metric_name         = "ExecutionError"
  dimensions          = local.ws_dims
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.t.websocket_execution_errors
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

moved {
  from = aws_cloudwatch_metric_alarm.websocket_errors
  to   = aws_cloudwatch_metric_alarm.websocket_errors[0]
}

# ------------------------------------------------------------------ DynamoDB

# ThrottledRequests and SystemErrors are published per operation (TableName, Operation); a Metrics Insights query
# sums every operation of the table into one series.
resource "aws_cloudwatch_metric_alarm" "dynamodb" {
  for_each = local.dynamodb_alarms

  alarm_name          = "${var.name}-dynamodb-${each.key}"
  alarm_description   = each.value.description
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags

  metric_query {
    id          = "q"
    expression  = "SELECT SUM(${each.value.metric}) FROM SCHEMA(\"AWS/DynamoDB\", Operation, TableName) WHERE TableName = '${var.table_name}'"
    period      = 300
    label       = each.value.metric
    return_data = true
  }
}

# minimal: the table-level read and write throttle events (single metrics, no Metrics Insights query).
resource "aws_cloudwatch_metric_alarm" "dynamodb_throttle_events" {
  for_each = local.dynamodb_throttle_events

  alarm_name          = "${var.name}-dynamodb-${each.key}-throttles"
  alarm_description   = "DynamoDB ${each.value} on ${var.table_name}: the on-demand max throughput ceiling (or a hot key) was hit."
  namespace           = "AWS/DynamoDB"
  metric_name         = each.value
  dimensions          = { TableName = var.table_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

# ------------------------------------------------------------------ streams and dead-letter queues

resource "aws_cloudwatch_metric_alarm" "iterator_age" {
  for_each = local.stream_consumers

  alarm_name          = "${var.name}-stream-iterator-age-${each.key}"
  alarm_description   = "${each.value.function_name} is more than ${local.t.iterator_age_ms / 1000} s behind the table stream (failing batches or not keeping up)."
  namespace           = "AWS/Lambda"
  metric_name         = "IteratorAge"
  dimensions          = { FunctionName = each.value.function_name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 3
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.t.iterator_age_ms
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "dlq_depth" {
  for_each = local.dlq_consumers

  alarm_name          = "${var.name}-dlq-depth-${each.key}"
  alarm_description   = "${each.value.dlq_name} holds failed stream records (3 retries exhausted). Inspect, fix, then redrive (README: dead-letter queues)."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value.dlq_name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags
}

# ------------------------------------------------------------------ CloudFront

resource "aws_cloudwatch_metric_alarm" "cloudfront_5xx" {
  count = local.minimal || local.off ? 0 : 1

  alarm_name          = "${var.name}-cloudfront-5xx-rate"
  alarm_description   = "CloudFront 5xx above ${local.t.cloudfront_5xx_rate_percent}% of requests in 2 of 3 five-minute periods (only with at least ${local.t.cloudfront_min_requests} requests): an origin (S3, HTTP API) is failing."
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.t.cloudfront_5xx_rate_percent
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
  tags                = var.tags

  metric_query {
    id          = "rate"
    expression  = "IF(requests >= ${local.t.cloudfront_min_requests}, errors, 0)"
    label       = "5xx rate (%)"
    return_data = true
  }

  metric_query {
    id = "errors"
    metric {
      namespace   = "AWS/CloudFront"
      metric_name = "5xxErrorRate"
      dimensions  = local.cf_dims
      stat        = "Average"
      period      = 300
    }
  }

  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/CloudFront"
      metric_name = "Requests"
      dimensions  = local.cf_dims
      stat        = "Sum"
      period      = 300
    }
  }
}

moved {
  from = aws_cloudwatch_metric_alarm.cloudfront_5xx
  to   = aws_cloudwatch_metric_alarm.cloudfront_5xx[0]
}

# ------------------------------------------------------------------ cost guardrails

resource "aws_budgets_budget" "monthly" {
  count = var.monthly_budget_usd > 0 ? 1 : 0

  name         = "${var.name}-monthly"
  budget_type  = "COST"
  limit_amount = format("%.2f", var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 80
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = local.actions
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = local.actions
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = var.forecast_alert_usd
    threshold_type            = "ABSOLUTE_VALUE"
    notification_type         = "FORECASTED"
    subscriber_sns_topic_arns = local.actions
  }

  tags = var.tags

  depends_on = [aws_sns_topic_policy.alerts]
}

resource "aws_ce_anomaly_monitor" "services" {
  count = var.cost_anomaly_detection == "create" ? 1 : 0

  name              = "${var.name}-services"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
  tags              = var.tags
}

resource "aws_ce_anomaly_subscription" "alerts" {
  count = var.cost_anomaly_detection == "off" ? 0 : 1

  name             = "${var.name}-anomalies"
  frequency        = "IMMEDIATE"
  monitor_arn_list = var.cost_anomaly_detection == "create" ? [aws_ce_anomaly_monitor.services[0].arn] : [var.cost_anomaly_monitor_arn]

  subscriber {
    type    = "SNS"
    address = aws_sns_topic.alerts.arn
  }

  threshold_expression {
    dimension {
      key           = "ANOMALY_TOTAL_IMPACT_ABSOLUTE"
      match_options = ["GREATER_THAN_OR_EQUAL"]
      values        = [tostring(var.cost_anomaly_threshold_usd)]
    }
  }

  tags = var.tags

  depends_on = [aws_sns_topic_policy.alerts]
}
