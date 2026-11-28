output "dlq_arn" {
  description = "On-failure SQS queue ARN."
  value       = aws_sqs_queue.dlq.arn
}

output "dlq_name" {
  description = "On-failure SQS queue name (depth alarm)."
  value       = aws_sqs_queue.dlq.name
}

output "dlq_url" {
  description = "On-failure SQS queue URL (redrive runbook)."
  value       = aws_sqs_queue.dlq.url
}

output "mapping_uuid" {
  description = "Event source mapping id."
  value       = aws_lambda_event_source_mapping.this.uuid
}
