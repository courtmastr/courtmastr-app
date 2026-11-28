provider "aws" {
  region = var.region

  # Refuse to run against any account but this environment's (O2: one account per environment).
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project     = "courtmastr"
      Environment = "staging"
      ManagedBy   = "terraform"
      Repository  = var.github_repository
      Stack       = "infra/terraform/aws/envs/staging"
    }
  }
}
