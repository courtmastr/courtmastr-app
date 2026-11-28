# One CloudWatch dashboard per environment (ADR-001 4.9; the first 3 dashboards of an account are free).

locals {
  ns = var.metrics_namespace

  # One SEARCH per widget instead of one line per function: about 40 functions x 3 metrics would put the dashboard far
  # past the 50 metrics the free tier allows a dashboard ($3/month otherwise). No name filter: an account holds one
  # environment, so every function in it is this environment's.
  lambda_search = { for metric, stat in { Errors = "Sum", Throttles = "Sum", Duration = "p95" } :
    metric => "SEARCH('{AWS/Lambda,FunctionName} MetricName=\"${metric}\"', '${stat}', 300)"
  }

  # SEARCH over the services' EMF metrics: one line per operationId that emitted the metric in the time range.
  emf_search = { for metric in ["ScoringCommand", "ScoringCommandError", "Conflict409", "PreconditionFailed412", "PreconditionRequired428", "IdempotentReplay", "RateLimited"] :
    metric => "SEARCH('{${local.ns},Environment,OperationId} MetricName=\"${metric}\" Environment=\"${var.environment}\"', 'Sum', 300)"
  }

  widget = {
    text = {
      type = "text", x = 0, y = 0, width = 24, height = 2
      properties = {
        markdown = "## ${var.name}\nAlarms notify the SNS topic `${aws_sns_topic.alerts.name}`. Logs are JSON (Powertools): query by `requestId` (the `correlationId` of a problem response) in Logs Insights. Custom metrics: namespace `${local.ns}`, dimensions `Environment` and `OperationId`."
      }
    }
    alarms = {
      type = "alarm", x = 0, y = 2, width = 24, height = 4
      properties = {
        title = "Alarms"
        alarms = concat(
          [for a in aws_cloudwatch_metric_alarm.lambda_errors : a.arn],
          [for a in aws_cloudwatch_metric_alarm.lambda_throttles : a.arn],
          [for a in aws_cloudwatch_metric_alarm.lambda_duration : a.arn],
          aws_cloudwatch_metric_alarm.account_lambda_errors[*].arn,
          aws_cloudwatch_metric_alarm.account_lambda_throttles[*].arn,
          aws_cloudwatch_metric_alarm.api_5xx_rate[*].arn,
          aws_cloudwatch_metric_alarm.api_5xx_count[*].arn,
          aws_cloudwatch_metric_alarm.api_latency[*].arn,
          aws_cloudwatch_metric_alarm.websocket_errors[*].arn,
          [for a in aws_cloudwatch_metric_alarm.dynamodb : a.arn],
          [for a in aws_cloudwatch_metric_alarm.dynamodb_throttle_events : a.arn],
          [for a in aws_cloudwatch_metric_alarm.iterator_age : a.arn],
          [for a in aws_cloudwatch_metric_alarm.dlq_depth : a.arn],
          aws_cloudwatch_metric_alarm.cloudfront_5xx[*].arn,
        )
      }
    }
  }

  metric_widgets = [for w in [
    { key = "api_requests", x = 0, y = 6, title = "HTTP API requests and errors", stat = "Sum", metrics = [
      ["AWS/ApiGateway", "Count", "ApiId", var.http_api.api_id, "Stage", var.http_api.stage],
      ["AWS/ApiGateway", "4xx", "ApiId", var.http_api.api_id, "Stage", var.http_api.stage],
      ["AWS/ApiGateway", "5xx", "ApiId", var.http_api.api_id, "Stage", var.http_api.stage],
    ] },
    { key = "api_latency", x = 8, y = 6, title = "HTTP API latency (ms)", stat = "p95", metrics = [
      ["AWS/ApiGateway", "Latency", "ApiId", var.http_api.api_id, "Stage", var.http_api.stage, { stat = "p50" }],
      ["AWS/ApiGateway", "Latency", "ApiId", var.http_api.api_id, "Stage", var.http_api.stage, { stat = "p95" }],
      ["AWS/ApiGateway", "IntegrationLatency", "ApiId", var.http_api.api_id, "Stage", var.http_api.stage, { stat = "p95" }],
    ] },
    { key = "websocket", x = 16, y = 6, title = "WebSocket", stat = "Sum", metrics = [
      ["AWS/ApiGateway", "ConnectCount", "ApiId", var.websocket_api.api_id, "Stage", var.websocket_api.stage],
      ["AWS/ApiGateway", "MessageCount", "ApiId", var.websocket_api.api_id, "Stage", var.websocket_api.stage],
      ["AWS/ApiGateway", "ClientError", "ApiId", var.websocket_api.api_id, "Stage", var.websocket_api.stage],
      ["AWS/ApiGateway", "ExecutionError", "ApiId", var.websocket_api.api_id, "Stage", var.websocket_api.stage],
    ] },
    { key = "lambda_errors", x = 0, y = 12, title = "Lambda errors", stat = "Sum", metrics = [[{ expression = local.lambda_search["Errors"], id = "errors" }]] },
    { key = "lambda_throttles", x = 8, y = 12, title = "Lambda throttles", stat = "Sum", metrics = [[{ expression = local.lambda_search["Throttles"], id = "throttles" }]] },
    { key = "lambda_duration", x = 16, y = 12, title = "Lambda duration p95 (ms)", stat = "p95", metrics = [[{ expression = local.lambda_search["Duration"], id = "p95" }]] },
    { key = "dynamodb", x = 0, y = 18, title = "DynamoDB capacity and throttles", stat = "Sum", metrics = [
      ["AWS/DynamoDB", "ConsumedReadCapacityUnits", "TableName", var.table_name],
      ["AWS/DynamoDB", "ConsumedWriteCapacityUnits", "TableName", var.table_name],
      [{ expression = "SELECT SUM(ThrottledRequests) FROM SCHEMA(\"AWS/DynamoDB\", Operation, TableName) WHERE TableName = '${var.table_name}'", label = "ThrottledRequests", id = "throttled" }],
      [{ expression = "SELECT SUM(SystemErrors) FROM SCHEMA(\"AWS/DynamoDB\", Operation, TableName) WHERE TableName = '${var.table_name}'", label = "SystemErrors", id = "system" }],
    ] },
    { key = "streams", x = 8, y = 18, title = "Stream iterator age (ms) and DLQ depth", stat = "Maximum", metrics = concat(
      [for c in values(var.stream_consumers) : ["AWS/Lambda", "IteratorAge", "FunctionName", c.function_name]],
      [for c in values(var.stream_consumers) : ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", c.dlq_name, { yAxis = "right" }]],
    ) },
    { key = "cloudfront", x = 16, y = 18, title = "CloudFront", stat = "Average", metrics = [
      ["AWS/CloudFront", "Requests", "DistributionId", var.cloudfront_distribution_id, "Region", "Global", { stat = "Sum", yAxis = "right" }],
      ["AWS/CloudFront", "4xxErrorRate", "DistributionId", var.cloudfront_distribution_id, "Region", "Global"],
      ["AWS/CloudFront", "5xxErrorRate", "DistributionId", var.cloudfront_distribution_id, "Region", "Global"],
    ] },
    { key = "scoring", x = 0, y = 24, title = "Scoring commands by operation", stat = "Sum", metrics = [
      [{ expression = local.emf_search["ScoringCommand"], id = "commands" }],
      [{ expression = local.emf_search["ScoringCommandError"], id = "failed" }],
    ] },
    { key = "conflicts", x = 8, y = 24, title = "Conflicts (409 / 412 / 428)", stat = "Sum", metrics = [
      [{ expression = local.emf_search["Conflict409"], id = "c409" }],
      [{ expression = local.emf_search["PreconditionFailed412"], id = "c412" }],
      [{ expression = local.emf_search["PreconditionRequired428"], id = "c428" }],
    ] },
    { key = "replays", x = 16, y = 24, title = "Idempotent replays, rate limits and client errors", stat = "Sum", metrics = [
      [{ expression = local.emf_search["IdempotentReplay"], id = "replays" }],
      [{ expression = local.emf_search["RateLimited"], id = "limited" }],
      [local.ns, "ClientError", "Environment", var.environment],
    ] },
    ] : {
    type   = "metric"
    x      = w.x
    y      = w.y
    width  = 8
    height = 6
    properties = {
      title   = w.title
      region  = local.region
      view    = "timeSeries"
      stacked = false
      period  = 300
      stat    = w.stat
      metrics = w.metrics
    }
  }]
}

resource "aws_cloudwatch_dashboard" "this" {
  dashboard_name = var.name
  dashboard_body = jsonencode({
    # An alarm widget must list at least one alarm, so alarm_profile = off leaves it out.
    widgets = concat([local.widget.text], local.off ? [] : [local.widget.alarms], local.metric_widgets)
  })
}
