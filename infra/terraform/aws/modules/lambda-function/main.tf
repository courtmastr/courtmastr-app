# One Lambda function (Node 22, arm64) with its own least-privilege role, a log group with retention, a published
# version and the "live" alias that API Gateway, Cognito and the stream mappings invoke (ADR-001 4.3, 4.8: a rollback
# re-applies the previous artifact and moves the alias).

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

resource "aws_iam_role" "this" {
  name                 = var.name
  path                 = var.role_path
  assume_role_policy   = data.aws_iam_policy_document.assume.json
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
}

data "aws_iam_policy_document" "logs" {
  statement {
    sid       = "WriteOwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this.arn}:*"]
  }

  dynamic "statement" {
    for_each = var.tracing ? [1] : []
    content {
      sid       = "XRay"
      actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
      resources = ["*"]
    }
  }
}

resource "aws_iam_role_policy" "logs" {
  name   = "logs"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.logs.json
}

data "aws_iam_policy_document" "app" {
  count = length(var.policy_statements) > 0 ? 1 : 0

  dynamic "statement" {
    for_each = var.policy_statements
    content {
      sid       = statement.value.sid
      effect    = statement.value.effect
      actions   = statement.value.actions
      resources = statement.value.resources

      dynamic "condition" {
        for_each = statement.value.conditions
        content {
          test     = condition.value.test
          variable = condition.value.variable
          values   = condition.value.values
        }
      }
    }
  }
}

resource "aws_iam_role_policy" "app" {
  count = length(var.policy_statements) > 0 ? 1 : 0

  name   = "app"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.app[0].json
}

resource "aws_lambda_function" "this" {
  function_name = var.name
  description   = var.description
  role          = aws_iam_role.this.arn
  handler       = var.handler
  runtime       = "nodejs22.x"
  architectures = ["arm64"]
  memory_size   = var.memory_size
  timeout       = var.timeout
  publish       = true

  filename         = var.artifact.filename
  s3_bucket        = var.artifact.s3_bucket
  s3_key           = var.artifact.s3_key
  source_code_hash = var.artifact.source_code_hash

  reserved_concurrent_executions = var.reserved_concurrency

  environment {
    variables = merge(
      {
        NODE_OPTIONS                 = "--enable-source-maps"
        POWERTOOLS_SERVICE_NAME      = var.service_name
        POWERTOOLS_LOG_LEVEL         = var.log_level
        POWERTOOLS_METRICS_NAMESPACE = "CourtMastr"
        COURTMASTR_ENV               = var.deployment_environment
      },
      var.environment,
    )
  }

  # Text: the Powertools JSON lines and the EMF metric lines reach CloudWatch unwrapped (the JSON log format would
  # wrap EMF lines in a message field, and CloudWatch would no longer extract the metrics).
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.this.name
  }

  # Active: Lambda samples the first request each second and 5% of the rest (ADR-001 4.9).
  tracing_config {
    mode = var.tracing ? "Active" : "PassThrough"
  }

  tags = var.tags

  # The role exists before the function; the log group too, so the first invocation cannot create an
  # unretained one.
  depends_on = [aws_cloudwatch_log_group.this, aws_iam_role_policy.logs]
}

resource "aws_lambda_alias" "live" {
  name             = "live"
  description      = "The version API Gateway, Cognito and the stream mappings invoke."
  function_name    = aws_lambda_function.this.function_name
  function_version = aws_lambda_function.this.version
}
