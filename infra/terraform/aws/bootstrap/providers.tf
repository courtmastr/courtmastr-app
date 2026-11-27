provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project     = "courtmastr"
      Environment = var.environment
      ManagedBy   = "terraform"
      Repository  = var.github_repository
      Stack       = "infra/terraform/aws/bootstrap"
    }
  }
}
