output "alerts_topic_arn" {
  description = "SNS topic every alarm, budget and anomaly alert publishes to."
  value       = aws_sns_topic.alerts.arn
}

output "dashboard_name" {
  description = "CloudWatch dashboard name."
  value       = aws_cloudwatch_dashboard.this.dashboard_name
}

output "alarm_names" {
  description = "Every alarm of the environment."
  value = concat(
    [for a in aws_cloudwatch_metric_alarm.lambda_errors : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.lambda_throttles : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.lambda_duration : a.alarm_name],
    aws_cloudwatch_metric_alarm.account_lambda_errors[*].alarm_name,
    aws_cloudwatch_metric_alarm.account_lambda_throttles[*].alarm_name,
    aws_cloudwatch_metric_alarm.api_5xx_rate[*].alarm_name,
    aws_cloudwatch_metric_alarm.api_5xx_count[*].alarm_name,
    aws_cloudwatch_metric_alarm.api_latency[*].alarm_name,
    aws_cloudwatch_metric_alarm.websocket_errors[*].alarm_name,
    [for a in aws_cloudwatch_metric_alarm.dynamodb : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.dynamodb_throttle_events : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.iterator_age : a.alarm_name],
    [for a in aws_cloudwatch_metric_alarm.dlq_depth : a.alarm_name],
    aws_cloudwatch_metric_alarm.cloudfront_5xx[*].alarm_name,
  )
}

output "budget" {
  description = "Monthly budget name and limit (null when disabled)."
  value       = one([for b in aws_budgets_budget.monthly : { name = b.name, limit_amount = b.limit_amount }])
}

output "email_subscription_count" {
  description = "Email subscriptions on the alerts topic."
  value       = length(aws_sns_topic_subscription.email)
}

output "cost_anomaly" {
  description = "Whether this stack created the anomaly monitor and the SNS subscription."
  value = {
    monitor_created      = length(aws_ce_anomaly_monitor.services) == 1
    subscription_created = length(aws_ce_anomaly_subscription.alerts) == 1
  }
}

output "function_alarms" {
  description = "Per-function alarms: the functions with an error alarm, with a throttle alarm, and the p95 duration ceilings (ms)."
  value = {
    errors          = keys(aws_cloudwatch_metric_alarm.lambda_errors)
    throttles       = keys(aws_cloudwatch_metric_alarm.lambda_throttles)
    duration_p95_ms = { for key, a in aws_cloudwatch_metric_alarm.lambda_duration : key => a.threshold }
  }
}
