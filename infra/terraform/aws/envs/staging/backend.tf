# Remote state in the bootstrap state bucket of this account, with native S3 locking (use_lockfile, Terraform >= 1.10;
# no DynamoDB lock table). The bucket name is account-specific, so it comes from the partial backend config:
#   terraform init -backend-config=backend.s3.tfbackend
terraform {
  backend "s3" {
    key          = "envs/staging/terraform.tfstate"
    region       = "us-east-1"
    use_lockfile = true
    encrypt      = true
  }
}
