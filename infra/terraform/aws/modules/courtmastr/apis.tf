# Identity, APIs and the edge.

module "cognito" {
  source = "../cognito"

  name                    = local.prefix
  deletion_protection     = var.deletion_protection
  domain_prefix           = var.cognito_domain_prefix
  callback_urls           = [for origin in local.app_origins : "${origin}/login"]
  logout_urls             = [for origin in local.app_origins : "${origin}/"]
  google_client_id        = var.google_client_id
  google_client_secret    = var.google_client_secret
  password_minimum_length = var.password_minimum_length
  ses_sender = var.email_ses_enabled ? {
    identity_arn = aws_sesv2_email_identity.app[0].arn
    from_address = var.email_from_address != "" ? var.email_from_address : "CourtMastr <no-reply@${var.email_domain}>"
  } : null
  triggers = {
    for key, fn in module.trigger : key => {
      function_name = fn.function_name
      alias_name    = fn.alias_name
      alias_arn     = fn.alias_arn
    }
  }
  tags = local.tags
}

module "http_api" {
  source = "../http-api"

  name         = "${local.prefix}-api"
  jwt_issuer   = module.cognito.issuer
  jwt_audience = [module.cognito.client_id]
  functions = {
    for name, fn in module.api : name => {
      function_name    = fn.function_name
      alias_name       = fn.alias_name
      alias_invoke_arn = fn.alias_invoke_arn
    }
  }
  authorizer = {
    function_name    = module.authorizer.function_name
    alias_name       = module.authorizer.alias_name
    alias_invoke_arn = module.authorizer.alias_invoke_arn
  }
  throttling_rate_limit  = var.api_throttling_rate_limit
  throttling_burst_limit = var.api_throttling_burst_limit
  log_retention_days     = var.log_retention_days
  tags                   = local.tags
}

module "websocket" {
  source = "../websocket-api"

  name = "${local.prefix}-ws"
  function = {
    function_name    = module.realtime_ws.function_name
    alias_name       = module.realtime_ws.alias_name
    alias_invoke_arn = module.realtime_ws.alias_invoke_arn
  }
  throttling_rate_limit  = var.ws_throttling_rate_limit
  throttling_burst_limit = var.ws_throttling_burst_limit
  log_retention_days     = var.log_retention_days
  tags                   = local.tags

  depends_on = [aws_api_gateway_account.this]
}

locals {
  # The SPA talks to its own origin (/v1 through CloudFront), Cognito, the WebSocket API and S3 presigned uploads.
  content_security_policy = join("; ", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    join(" ", [
      "connect-src 'self'",
      "https://cognito-idp.${local.region}.amazonaws.com",
      local.cognito_domain_url,
      "wss://${module.websocket.api_id}.execute-api.${local.region}.amazonaws.com",
      "https://${module.uploads_bucket.id}.s3.amazonaws.com",
      "https://${module.uploads_bucket.id}.s3.${local.region}.amazonaws.com",
    ]),
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' ${local.cognito_domain_url}",
  ])
}

module "cdn" {
  source = "../cdn"

  name        = local.prefix
  spa_release = var.spa_release
  # Attributes, not the module objects: a whole-module reference would also wait on the uploads CORS rules, which
  # need the distribution's domain (a cycle).
  spa_bucket              = { id = module.spa_bucket.id, arn = module.spa_bucket.arn, regional_domain_name = module.spa_bucket.regional_domain_name }
  public_bucket           = { id = module.public_bucket.id, arn = module.public_bucket.arn, regional_domain_name = module.public_bucket.regional_domain_name }
  uploads_bucket          = { id = module.uploads_bucket.id, arn = module.uploads_bucket.arn, regional_domain_name = module.uploads_bucket.regional_domain_name }
  api_origin_domain       = module.http_api.origin_domain
  origin_verify_secret    = random_password.origin_verify.result
  aliases                 = local.custom_domain ? var.domain_names : []
  certificate_arn         = local.custom_domain ? aws_acm_certificate.app[0].arn : null
  price_class             = var.cloudfront_price_class
  content_security_policy = local.content_security_policy
  tags                    = local.tags

  internal_docs_auth_sha256 = var.internal_docs_auth_sha256
}
