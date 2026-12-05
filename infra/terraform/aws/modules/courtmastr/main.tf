# One CourtMastr environment in one AWS account (ADR-001 4.1, O2: staging and prod are separate accounts in
# us-east-1). Pay-per-use only: on-demand DynamoDB, Lambda, HTTP/WebSocket APIs, CloudFront, S3, Cognito Essentials
# and SSM standard parameters. No VPC, NAT, WAF, KMS keys or provisioned capacity (ADR-001 section 5).

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  prefix    = "courtmastr-${var.environment}"
  account   = data.aws_caller_identity.current.account_id
  partition = data.aws_partition.current.partition
  region    = data.aws_region.current.region

  gateway        = jsondecode(file("${path.module}/../http-api/routes.gen.json"))
  stream_filters = jsondecode(file("${path.module}/stream-filters.json"))

  custom_domain = length(var.domain_names) > 0 && var.certificate_validated
  app_host      = local.custom_domain ? var.domain_names[0] : module.cdn.domain_name
  app_url       = "https://${local.app_host}"
  app_origins   = distinct(concat([local.app_url], var.extra_app_origins))

  cognito_domain_url = "https://${var.cognito_domain_prefix}.auth.${local.region}.amazoncognito.com"

  # Created by bootstrap (modules/github-oidc, under the CI role path); every application role carries it.
  app_boundary_arn = "arn:${local.partition}:iam::${local.account}:policy/courtmastr-ci/${local.prefix}-app-boundary"

  # Lambda code: local zips from `npm run bundle:lambdas`, or the artifacts bucket at <artifact_version>/<name>.zip.
  use_s3_artifacts = var.lambda_artifacts.s3_bucket != null
  artifact = {
    for name in ["api", "authorizer", "realtime", "projector", "cognito-triggers"] : name => (
      local.use_s3_artifacts ? {
        filename         = null
        source_code_hash = null
        s3_bucket        = var.lambda_artifacts.s3_bucket
        s3_key           = "${var.lambda_artifacts.version}/${name}.zip"
        } : {
        filename         = "${var.lambda_artifacts.local_dir}/${name}.zip"
        source_code_hash = filebase64sha256("${var.lambda_artifacts.local_dir}/${name}.zip")
        s3_bucket        = null
        s3_key           = null
      }
    )
  }

  tags = { Component = "courtmastr" }
}

# ------------------------------------------------------------------ data

module "table" {
  source = "../dynamodb-table"

  name                    = local.prefix
  deletion_protection     = var.deletion_protection
  max_read_request_units  = var.table_max_read_request_units
  max_write_request_units = var.table_max_write_request_units
  tags                    = local.tags
}

module "secrets" {
  source = "../ssm-secrets"

  path_prefix = "/courtmastr/${var.environment}"
  parameters = {
    "volunteer-pin-pepper"     = "Volunteer PIN pepper (scrypt). Set with aws ssm put-parameter --overwrite; at least 32 characters."
    "volunteer-session-secret" = "Volunteer session and live ticket HMAC key. Set outside Terraform; at least 32 characters."
    "github-bug-report-token"  = "GitHub token that files bug reports as issues. Set outside Terraform."
  }
  tags = local.tags
}

# Salt for the IP hashes in rate-limit keys and logs. Not a credential: it keeps hashed IPs from being reversed with
# a lookup table. Generated once and kept in the (private, encrypted) state.
resource "random_password" "ip_hash_salt" {
  length  = 48
  special = false
}

# Shared secret between CloudFront and the API functions (issue #239). CloudFront sends it as the x-origin-verify
# origin header; services/api/src/http/adapter.ts believes x-viewer-ip only on requests that carry it,
# so a caller of the execute-api endpoint directly cannot pick its own client IP. Kept in the (private, encrypted) state.
resource "random_password" "origin_verify" {
  length  = 48
  special = false
}

# ------------------------------------------------------------------ storage

module "spa_bucket" {
  source = "../s3-bucket"

  name = "${local.prefix}-spa-${local.account}"
  # Old releases stay for rollback (ADR-001 4.8); prune them by hand or with a later lifecycle rule.
  tags = local.tags
}

module "public_bucket" {
  source = "../s3-bucket"

  name = "${local.prefix}-public-${local.account}"
  tags = local.tags
}

module "uploads_bucket" {
  source = "../s3-bucket"

  name = "${local.prefix}-uploads-${local.account}"
  expire_prefixes = {
    "imports/"         = 30
    "bug-screenshots/" = 180
  }
  # Presigned PUTs from the SPA (services/api/src/workspace/uploads.ts).
  cors_rules = [{
    allowed_methods = ["PUT"]
    allowed_origins = local.app_origins
    allowed_headers = ["content-type", "content-length"]
    expose_headers  = ["etag"]
    max_age_seconds = 3000
  }]
  tags = local.tags
}

# ------------------------------------------------------------------ email (SES identity; DNS stays with the current provider)

# Easy DKIM identity for the user pool's sender. Free: SES bills per email sent ($0.10 per 1,000), nothing when idle.
resource "aws_sesv2_email_identity" "app" {
  count = var.email_domain != "" ? 1 : 0

  email_identity = var.email_domain
  tags           = local.tags

  lifecycle {
    # Cognito refuses an unverified identity: fail here, before the user pool update, with a clear message.
    postcondition {
      condition     = !var.email_ses_enabled || self.verified_for_sending_status
      error_message = "SES has not verified email_domain yet. Add the email_dkim_records at the DNS provider and wait for Verified before setting email_ses_enabled = true."
    }
  }
}

# ------------------------------------------------------------------ certificate (DNS stays with the current provider, O3)

resource "aws_acm_certificate" "app" {
  count = length(var.domain_names) > 0 ? 1 : 0

  domain_name               = var.domain_names[0]
  subject_alternative_names = slice(var.domain_names, 1, length(var.domain_names))
  validation_method         = "DNS"
  tags                      = local.tags

  lifecycle {
    create_before_destroy = true
  }
}

# ------------------------------------------------------------------ API Gateway account logging role (WebSocket logs)

data "aws_iam_policy_document" "apigw_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["apigateway.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "apigw_logs" {
  name                 = "${local.prefix}-apigw-logs"
  path                 = "/courtmastr-app/"
  assume_role_policy   = data.aws_iam_policy_document.apigw_assume.json
  permissions_boundary = local.app_boundary_arn
  tags                 = local.tags
}

resource "aws_iam_role_policy_attachment" "apigw_logs" {
  role       = aws_iam_role.apigw_logs.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs"
}

resource "aws_api_gateway_account" "this" {
  cloudwatch_role_arn = aws_iam_role.apigw_logs.arn
  depends_on          = [aws_iam_role_policy_attachment.apigw_logs]
}
