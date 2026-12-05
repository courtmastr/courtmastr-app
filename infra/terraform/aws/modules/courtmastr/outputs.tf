output "app_url" {
  description = "The SPA URL."
  value       = local.app_url
}

output "cloudfront_distribution_id" {
  description = "Distribution id (invalidate /index.html after an SPA release)."
  value       = module.cdn.distribution_id
}

output "cloudfront_domain_name" {
  description = "cloudfront.net host name; the CNAME target for the custom domain."
  value       = module.cdn.domain_name
}

output "certificate_validation_records" {
  description = "DNS records to create at the current DNS provider before setting certificate_validated = true."
  value = length(aws_acm_certificate.app) == 0 ? [] : [
    for o in aws_acm_certificate.app[0].domain_validation_options : {
      domain = o.domain_name
      name   = o.resource_record_name
      type   = o.resource_record_type
      value  = o.resource_record_value
    }
  ]
}

output "email_dkim_records" {
  description = "CNAME records to create at the current DNS provider so SES can verify email_domain; then leave the SES sandbox and set email_ses_enabled = true."
  value = [
    for token in flatten(aws_sesv2_email_identity.app[*].dkim_signing_attributes[*].tokens) : {
      name  = "${token}._domainkey.${var.email_domain}"
      type  = "CNAME"
      value = "${token}.dkim.amazonses.com"
    }
  ]
}

output "spa_bucket" {
  description = "SPA bucket; upload a build to releases/<version>/ and set spa_release."
  value       = module.spa_bucket.id
}

output "public_bucket" {
  description = "Public read-model bucket (projector only)."
  value       = module.public_bucket.id
}

output "uploads_bucket" {
  description = "Uploads bucket."
  value       = module.uploads_bucket.id
}

output "table_name" {
  description = "DynamoDB table."
  value       = module.table.name
}

output "http_api_origin" {
  description = "HTTP API execute-api host (behind CloudFront /v1/*)."
  value       = module.http_api.origin_domain
}

output "websocket_url" {
  description = "WebSocket URL (VITE_WS_URL)."
  value       = module.websocket.ws_url
}

output "user_pool_id" {
  description = "Cognito user pool id."
  value       = module.cognito.user_pool_id
}

output "ssm_parameters" {
  description = "SSM SecureString parameters whose values must be set outside Terraform."
  value       = module.secrets.names
}

output "dead_letter_queues" {
  description = "Stream consumer DLQs (redrive runbook)."
  value = {
    projector   = module.projector_stream.dlq_url
    broadcaster = module.broadcaster_stream.dlq_url
  }
}

output "spa_build_env" {
  description = "VITE_* values for the SPA build of this environment."
  value = {
    VITE_BACKEND              = "aws"
    VITE_API_BASE_URL         = "/v1"
    VITE_WS_URL               = module.websocket.ws_url
    VITE_COGNITO_USER_POOL_ID = module.cognito.user_pool_id
    VITE_COGNITO_CLIENT_ID    = module.cognito.client_id
    VITE_COGNITO_DOMAIN       = module.cognito.domain_url
    VITE_PUBLIC_WS_ENABLED    = var.public_ws_enabled ? "true" : "false"
  }
}

output "alerts_topic_arn" {
  description = "SNS topic of every alarm, budget and cost anomaly alert (email subscriptions need confirming)."
  value       = module.observability.alerts_topic_arn
}

output "dashboard_name" {
  description = "CloudWatch dashboard of the environment."
  value       = module.observability.dashboard_name
}

output "alarm_names" {
  description = "Every CloudWatch alarm of the environment."
  value       = module.observability.alarm_names
}
