# Per-account bootstrap (ADR-001 4.8): the Terraform state bucket (versioned, S3-native locking), the Lambda artifacts
# bucket, and GitHub OIDC with the deploy and plan roles. Applied once per account by the owner with admin
# credentials; everything else is applied by CI through the deploy role.

data "aws_caller_identity" "current" {}

locals {
  account = data.aws_caller_identity.current.account_id
  # Not under the courtmastr-<env>-* prefix the deploy role administers, so CI cannot delete or repoint them.
  # Names match /mnt/project-files/courtmastr-ga/aws-account-contract.md (one environment per account).
  state_bucket     = "courtmastr-tfstate-${local.account}"
  artifacts_bucket = "courtmastr-artifacts-${var.environment}-${local.account}"
}

module "state_bucket" {
  source = "../modules/s3-bucket"

  name                    = local.state_bucket
  versioning              = true
  noncurrent_version_days = 90
}

module "artifacts_bucket" {
  source = "../modules/s3-bucket"

  name       = local.artifacts_bucket
  versioning = true
  # Current objects are kept: a rollback re-applies a previous release's zips (ADR-001 4.8).
  noncurrent_version_days = 30
}

data "aws_iam_policy_document" "tls_only" {
  for_each = {
    state     = module.state_bucket.arn
    artifacts = module.artifacts_bucket.arn
  }

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [each.value, "${each.value}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = module.state_bucket.id
  policy = data.aws_iam_policy_document.tls_only["state"].json
}

resource "aws_s3_bucket_policy" "artifacts" {
  bucket = module.artifacts_bucket.id
  policy = data.aws_iam_policy_document.tls_only["artifacts"].json
}

module "github_oidc" {
  source = "../modules/github-oidc"

  name_prefix          = "courtmastr-${var.environment}"
  deploy_role_name     = "courtmastr-gha-deploy"
  plan_role_name       = "courtmastr-gha-plan"
  github_repository    = var.github_repository
  github_environment   = var.environment
  state_bucket_arn     = module.state_bucket.arn
  artifacts_bucket_arn = module.artifacts_bucket.arn
  parameter_root       = "courtmastr/${var.environment}"
}
