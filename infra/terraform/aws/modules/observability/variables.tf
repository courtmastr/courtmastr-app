variable "name" {
  description = "Resource name prefix (courtmastr-<env>)."
  type        = string
}

variable "environment" {
  description = "staging or prod (the Environment dimension of the custom metrics)."
  type        = string
}

variable "alert_emails" {
  description = "Email addresses subscribed to the alerts topic. Each address must confirm the subscription email from AWS."
  type        = list(string)
  default     = []
}

variable "functions" {
  description = "Per-function alarms, keyed by a short name: errors (Errors >= 1 in 5 min), throttles (Throttles >= 1 in 5 min) and a p95 Duration ceiling in ms (null: no duration alarm)."
  type = map(object({
    function_name   = string
    errors          = bool
    throttles       = bool
    duration_p95_ms = optional(number)
  }))
}

variable "dashboard_functions" {
  description = "Function names shown one line each in the dashboard's Lambda widgets (every function of the environment)."
  type        = list(string)
}

variable "stream_consumers" {
  description = "DynamoDB Streams consumers: their function (IteratorAge) and on-failure SQS queue (depth > 0). dlq_alarm_when_minimal keeps the DLQ alarm under alarm_profile = minimal (a failing consumer also trips the account-wide Lambda errors alarm)."
  type = map(object({
    function_name          = string
    dlq_name               = string
    dlq_alarm_when_minimal = optional(bool, false)
  }))
}

variable "alarm_profile" {
  description = "full: every environment alarm (12, plus the per-function alarms in functions). minimal: 10 single-metric alarms that fit the CloudWatch free tier: account-wide Lambda errors and throttles, HTTP API 5xx count and p95 latency, WebSocket errors, DynamoDB read and write throttles, stream iterator age per consumer, and the DLQs marked dlq_alarm_when_minimal. off: no alarms (zero idle cost). Pass functions = {} with minimal or off."
  type        = string
  default     = "full"

  validation {
    condition     = contains(["full", "minimal", "off"], var.alarm_profile)
    error_message = "alarm_profile is full, minimal or off."
  }
}

variable "http_api" {
  description = "HTTP API id and stage."
  type = object({
    api_id = string
    stage  = string
  })
}

variable "websocket_api" {
  description = "WebSocket API id and stage."
  type = object({
    api_id = string
    stage  = string
  })
}

variable "table_name" {
  description = "DynamoDB table name."
  type        = string
}

variable "cloudfront_distribution_id" {
  description = "CloudFront distribution id (its metrics are in us-east-1, the stack's region)."
  type        = string
}

variable "metrics_namespace" {
  description = "Namespace of the services' EMF custom metrics (services/api/src/metrics.ts)."
  type        = string
  default     = "CourtMastr"
}

variable "thresholds" {
  description = "Alarm thresholds."
  type = object({
    api_5xx_rate_percent        = optional(number, 1)
    api_5xx_count               = optional(number, 5)
    api_min_requests            = optional(number, 20)
    api_latency_p95_ms          = optional(number, 2500)
    websocket_execution_errors  = optional(number, 1)
    iterator_age_ms             = optional(number, 30000)
    cloudfront_5xx_rate_percent = optional(number, 5)
    cloudfront_min_requests     = optional(number, 50)
  })
  default = {}
}

variable "monthly_budget_usd" {
  description = "AWS Budgets monthly cost budget of the account (ADR-001 4.9: $10). Alerts at 80% and 100% of actual spend. 0 disables the budget."
  type        = number
  default     = 10
}

variable "forecast_alert_usd" {
  description = "Alert when the month's forecast spend exceeds this amount (ADR-001 4.9: $5)."
  type        = number
  default     = 5
}

variable "cost_anomaly_detection" {
  description = "Cost Anomaly Detection: create = a new AWS-services monitor; existing = subscribe the topic to cost_anomaly_monitor_arn (an account allows one services monitor, and AWS may have created a default one); off = none."
  type        = string
  default     = "create"

  validation {
    condition     = contains(["create", "existing", "off"], var.cost_anomaly_detection)
    error_message = "cost_anomaly_detection is create, existing or off."
  }
}

variable "cost_anomaly_monitor_arn" {
  description = "ARN of the account's existing services anomaly monitor (cost_anomaly_detection = existing)."
  type        = string
  default     = ""
}

variable "cost_anomaly_threshold_usd" {
  description = "Alert on anomalies whose total impact is at least this many dollars."
  type        = number
  default     = 3
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
