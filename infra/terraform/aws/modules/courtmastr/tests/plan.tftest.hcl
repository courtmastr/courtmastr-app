# Offline plan of a whole environment with mocked providers (terraform test; no AWS account or credentials).
# Catches wiring mistakes that validate cannot: for_each keys, conditional resources, per-tag grants and settings.
# Run: cd infra/terraform/aws/modules/courtmastr && terraform init -backend=false && terraform test

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "000000000000"
    }
  }
  mock_data "aws_region" {
    defaults = {
      region = "us-east-1"
    }
  }
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{}"
    }
  }
}

mock_provider "random" {}

variables {
  environment = "staging"
  lambda_artifacts = {
    s3_bucket = "artifacts-bucket"
    version   = "0123abc"
  }
  spa_release                   = "initial"
  cognito_domain_prefix         = "courtmastr-test"
  deletion_protection           = false
  table_max_read_request_units  = 500
  table_max_write_request_units = 200
  log_retention_days            = 14
  api_throttling_rate_limit     = 50
  api_throttling_burst_limit    = 100
  ws_throttling_rate_limit      = 50
  ws_throttling_burst_limit     = 100
}

run "staging_defaults" {
  command = plan

  assert {
    condition     = length(module.api) == length(jsondecode(file("${path.module}/../http-api/routes.gen.json")).functions)
    error_message = "One API function per tag in routes.gen.json."
  }

  assert {
    condition     = module.api["match-commands"].function_name == "courtmastr-staging-api-match-commands"
    error_message = "Function names are courtmastr-<env>-api-<tag folder>."
  }

  assert {
    condition     = length(aws_acm_certificate.app) == 0
    error_message = "No certificate without domain names."
  }

  assert {
    condition     = length(module.trigger) == 4
    error_message = "Four Cognito triggers."
  }

  assert {
    condition = alltrue(concat(
      [for fn in module.api : fn.role_permissions_boundary == "arn:aws:iam::000000000000:policy/courtmastr-ci/courtmastr-staging-app-boundary"],
      [aws_iam_role.apigw_logs.permissions_boundary == "arn:aws:iam::000000000000:policy/courtmastr-ci/courtmastr-staging-app-boundary"],
    ))
    error_message = "Every application role carries the bootstrap permissions boundary (the CI deploy role cannot create one without it)."
  }

  assert {
    condition     = module.http_api.route_count == length(jsondecode(file("${path.module}/../http-api/routes.gen.json")).routes)
    error_message = "Every generated route is deployed."
  }
}

# Local zips (npm run bundle:lambdas first): the plan hashes each zip for source_code_hash.
run "local_artifacts" {
  command = plan

  variables {
    lambda_artifacts = {
      local_dir = "../../../../../build/lambda"
    }
  }

  assert {
    condition     = output.spa_build_env.VITE_BACKEND == "aws"
    error_message = "The SPA build env points at the AWS backend."
  }
}

run "prod_with_custom_domain" {
  command = plan

  variables {
    environment           = "prod"
    deletion_protection   = true
    domain_names          = ["courtmastr.example", "www.courtmastr.example"]
    certificate_validated = true
  }

  assert {
    condition     = output.app_url == "https://courtmastr.example"
    error_message = "The first domain name is the app URL once the certificate is validated."
  }

  assert {
    condition     = length(aws_acm_certificate.app) == 1
    error_message = "A certificate is requested for the domain names."
  }
}

run "rejects_two_artifact_sources" {
  command = plan

  variables {
    lambda_artifacts = {
      local_dir = "/tmp/lambda"
      s3_bucket = "artifacts-bucket"
      version   = "0123abc"
    }
  }

  expect_failures = [var.lambda_artifacts]
}
