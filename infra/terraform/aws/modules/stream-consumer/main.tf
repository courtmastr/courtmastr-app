# DynamoDB Streams -> Lambda event source mapping with the failure handling ADR-001 4.5 requires: partial batch
# responses (ReportBatchItemFailures), bisect on error, 3 retries, then the record metadata goes to an SQS DLQ
# (SSE, 14 days) so a poison record never blocks its shard.

resource "aws_sqs_queue" "dlq" {
  name                      = "${var.name}-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
  tags                      = var.tags
}

data "aws_iam_policy_document" "consumer" {
  statement {
    sid       = "ReadStream"
    actions   = ["dynamodb:DescribeStream", "dynamodb:GetRecords", "dynamodb:GetShardIterator"]
    resources = [var.stream_arn]
  }

  statement {
    sid       = "ListStreams"
    actions   = ["dynamodb:ListStreams"]
    resources = ["*"]
  }

  statement {
    sid       = "OnFailureDestination"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.dlq.arn]
  }
}

resource "aws_iam_role_policy" "consumer" {
  name   = "stream-consumer"
  role   = var.role_name
  policy = data.aws_iam_policy_document.consumer.json
}

resource "aws_lambda_event_source_mapping" "this" {
  event_source_arn  = var.stream_arn
  function_name     = var.function_arn
  starting_position = "LATEST"

  batch_size                         = var.batch_size
  maximum_batching_window_in_seconds = var.batching_window_seconds
  parallelization_factor             = 1

  function_response_types        = ["ReportBatchItemFailures"]
  bisect_batch_on_function_error = true
  maximum_retry_attempts         = 3
  maximum_record_age_in_seconds  = var.maximum_record_age_seconds

  destination_config {
    on_failure {
      destination_arn = aws_sqs_queue.dlq.arn
    }
  }

  # Only these item types invoke the function; the rest of the stream never costs an invocation. An item matches on
  # its new image (insert, modify) or its old image (remove).
  filter_criteria {
    filter {
      pattern = jsonencode({ dynamodb = { NewImage = { type = { S = var.item_types } } } })
    }
    filter {
      pattern = jsonencode({ eventName = ["REMOVE"], dynamodb = { OldImage = { type = { S = var.item_types } } } })
    }
  }

  tags = var.tags

  depends_on = [aws_iam_role_policy.consumer]
}
