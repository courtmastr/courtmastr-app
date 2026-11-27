# Bootstrap creates the state bucket it is stored in. The first apply runs on local state through a git-ignored
# local_override.tf (copy local_override.tf.example), then the state moves into the new bucket with
#   terraform init -migrate-state -backend-config=<env>.s3.tfbackend
# (README step 3). One bootstrap state per account; the key does not name the environment.
terraform {
  backend "s3" {
    key          = "bootstrap/terraform.tfstate"
    region       = "us-east-1"
    use_lockfile = true
    encrypt      = true
  }
}
