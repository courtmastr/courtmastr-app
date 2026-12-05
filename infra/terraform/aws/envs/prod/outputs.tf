output "app_url" {
  description = "The SPA URL."
  value       = module.courtmastr.app_url
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution id."
  value       = module.courtmastr.cloudfront_distribution_id
}

output "cloudfront_domain_name" {
  description = "CNAME target for the custom domain."
  value       = module.courtmastr.cloudfront_domain_name
}

output "certificate_validation_records" {
  description = "ACM DNS validation records to create at the DNS provider."
  value       = module.courtmastr.certificate_validation_records
}

output "email_dkim_records" {
  description = "SES DKIM records to create at the DNS provider."
  value       = module.courtmastr.email_dkim_records
}

output "spa_bucket" {
  description = "SPA bucket (upload to releases/<spa_release>/)."
  value       = module.courtmastr.spa_bucket
}

output "public_bucket" {
  description = "Public read-model bucket."
  value       = module.courtmastr.public_bucket
}

output "uploads_bucket" {
  description = "Uploads bucket."
  value       = module.courtmastr.uploads_bucket
}

output "table_name" {
  description = "DynamoDB table."
  value       = module.courtmastr.table_name
}

output "http_api_origin" {
  description = "HTTP API host behind CloudFront."
  value       = module.courtmastr.http_api_origin
}

output "websocket_url" {
  description = "WebSocket URL."
  value       = module.courtmastr.websocket_url
}

output "user_pool_id" {
  description = "Cognito user pool id."
  value       = module.courtmastr.user_pool_id
}

output "ssm_parameters" {
  description = "SSM parameters to set outside Terraform."
  value       = module.courtmastr.ssm_parameters
}

output "dead_letter_queues" {
  description = "Stream consumer DLQs."
  value       = module.courtmastr.dead_letter_queues
}

output "spa_build_env" {
  description = "VITE_* values for this environment's SPA build."
  value       = module.courtmastr.spa_build_env
}

output "alerts_topic_arn" {
  description = "SNS alerts topic (alarms, budget, cost anomalies)."
  value       = module.courtmastr.alerts_topic_arn
}

output "dashboard_name" {
  description = "CloudWatch dashboard."
  value       = module.courtmastr.dashboard_name
}

output "spa_release" {
  description = "SPA release the distribution serves; CI plans reuse it so a plan does not show a rollback."
  value       = var.spa_release
}
