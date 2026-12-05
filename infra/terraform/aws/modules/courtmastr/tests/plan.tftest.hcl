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

# Issue #231: partner sites read the public read models cross-origin and frame only the embed pages.
run "cross_site_public_access" {
  command = plan

  assert {
    condition = alltrue([
      for path in ["/v1/public/tournaments/*", "/v1/public/orgs/*", "/v1/public/tid/*", "/v1/public/open-tournaments"] :
      join(",", module.cdn.header_policies.behaviors[path]) == "GET,HEAD,OPTIONS"
    ])
    error_message = "The read-model behaviors accept OPTIONS (the rewrite function answers the CORS preflight) and nothing that writes."
  }

  assert {
    condition = (
      module.cdn.header_policies.public_read_cors.allow_credentials == false &&
      join(",", module.cdn.header_policies.public_read_cors.allow_origins) == "*" &&
      join(",", module.cdn.header_policies.public_read_cors.allow_methods) == "GET,HEAD,OPTIONS"
    )
    error_message = "Read-model CORS: any origin, read-only methods, never credentials."
  }

  assert {
    condition     = toset(module.cdn.header_policies.embeddable_paths) == toset(["/tournaments/*/bracket", "/tournaments/*/schedule", "/tournaments/*/live"]) && alltrue([for path in module.cdn.header_policies.embeddable_paths : contains(keys(module.cdn.header_policies.behaviors), path)])
    error_message = "Only the bracket, schedule and live-score embeds have a framable behavior."
  }

  assert {
    condition     = module.cdn.header_policies.frame_ancestors.security == "frame-ancestors 'none'" && module.cdn.header_policies.frame_ancestors.public_read == "frame-ancestors 'none'" && module.cdn.header_policies.frame_ancestors.embeddable == "frame-ancestors *"
    error_message = "Everything but the embed pages (the authenticated app included) refuses framing."
  }
}

# Local zips (npm run bundle:lambdas first): the plan hashes each zip for source_code_hash.
run "push_off_until_credentials" {
  command = plan

  assert {
    condition     = length(aws_sns_platform_application.push) == 0 && module.push.function_name == "courtmastr-staging-push"
    error_message = "Without push credentials no SNS platform application exists; the push consumer still runs (in-app alerts)."
  }
}

run "push_with_credentials" {
  command = plan

  variables {
    push_apns_signing_key         = "-----BEGIN PRIVATE KEY-----test-----END PRIVATE KEY-----"
    push_apns_key_id              = "ABC123DEFG"
    push_apns_team_id             = "TEAM123456"
    push_apns_bundle_id           = "app.courtmastr.mobile"
    push_fcm_service_account_json = "{\"type\":\"service_account\"}"
  }

  assert {
    condition     = toset(keys(aws_sns_platform_application.push)) == toset(["apns", "apns_sandbox", "fcm"]) && aws_sns_platform_application.push["fcm"].platform == "GCM"
    error_message = "APNs (production and sandbox) and FCM platform applications when their credentials are set."
  }
}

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

run "email_default_sender" {
  command = plan

  assert {
    condition     = length(aws_sesv2_email_identity.app) == 0 && length(output.email_dkim_records) == 0
    error_message = "No SES identity without email_domain."
  }

  assert {
    condition     = module.cognito.email_sending_account == "COGNITO_DEFAULT"
    error_message = "The user pool uses Cognito's default sender until SES is switched on."
  }
}

run "email_identity_before_ses" {
  command = plan

  variables {
    email_domain = "courtmastr.example"
  }

  assert {
    condition     = aws_sesv2_email_identity.app[0].email_identity == "courtmastr.example"
    error_message = "email_domain creates the SES domain identity."
  }

  assert {
    condition     = module.cognito.email_sending_account == "COGNITO_DEFAULT"
    error_message = "The identity alone does not switch the sender: SES may still be in the sandbox."
  }
}

run "email_through_ses" {
  command = plan

  variables {
    email_domain      = "courtmastr.example"
    email_ses_enabled = true
  }

  assert {
    condition     = module.cognito.email_sending_account == "DEVELOPER"
    error_message = "email_ses_enabled sends the user pool's email through SES."
  }

  assert {
    condition     = module.cognito.email_from_address == "CourtMastr <no-reply@courtmastr.example>"
    error_message = "The default FROM address is no-reply at the email domain."
  }
}

run "rejects_ses_without_domain" {
  command = plan

  variables {
    email_ses_enabled = true
  }

  expect_failures = [var.email_ses_enabled]
}

run "observability_defaults" {
  command = plan

  variables {
    alert_emails = ["ops@courtmastr.example"]
  }

  assert {
    condition     = length(module.observability.alarm_names) == 31 && contains(module.observability.alarm_names, "courtmastr-staging-dlq-depth-push")
    error_message = "Critical set: 10 error, 1 throttle and 6 duration alarms, plus 14 environment alarms (account Lambda, API, WebSocket, DynamoDB, three stream consumers' lag and DLQs, CloudFront)."
  }

  assert {
    condition     = contains(module.observability.alarm_names, "courtmastr-staging-lambda-errors-api-match-commands") && contains(module.observability.alarm_names, "courtmastr-staging-dlq-depth-projector")
    error_message = "Alarms are named courtmastr-<env>-<kind>-<function short name or consumer>."
  }

  assert {
    condition     = module.observability.email_subscription_count == 1
    error_message = "One email subscription per alert address."
  }

  assert {
    condition     = module.observability.budget == { name = "courtmastr-staging-monthly", limit_amount = "10.00" }
    error_message = "The monthly budget defaults to $10 (ADR-001 4.9)."
  }

  assert {
    condition     = module.observability.cost_anomaly == { monitor_created = true, subscription_created = true }
    error_message = "A services anomaly monitor and its subscription are created by default."
  }

  assert {
    condition     = !anytrue([for fn in module.api : fn.tracing]) && !module.projector.tracing
    error_message = "Tracing stays off unless asked for."
  }
}

run "observability_all_functions" {
  command = plan

  variables {
    alarm_profile            = "all"
    tracing_functions        = ["api-match-commands", "projector"]
    monthly_budget_usd       = 0
    cost_anomaly_detection   = "existing"
    cost_anomaly_monitor_arn = "arn:aws:ce::000000000000:anomalymonitor/00000000-0000-0000-0000-000000000000"
  }

  assert {
    condition     = length(module.observability.function_alarms.errors) == length(module.api) + 9
    error_message = "alarm_profile = all alarms on every function."
  }

  assert {
    condition     = module.observability.function_alarms.duration_p95_ms["api-courts"] == 14000 && module.observability.function_alarms.duration_p95_ms["api-match-commands"] == 2000
    error_message = "Without a critical ceiling the p95 alarm is half the timeout."
  }

  assert {
    condition     = module.api["match-commands"].tracing && module.projector.tracing && !module.api["courts"].tracing
    error_message = "tracing_functions turns X-Ray on for the named functions only."
  }

  assert {
    condition     = module.observability.budget == null && module.observability.cost_anomaly == { monitor_created = false, subscription_created = true }
    error_message = "monthly_budget_usd = 0 drops the budget; existing reuses the account's monitor."
  }
}

run "observability_minimal" {
  command = plan

  variables {
    alarm_profile = "minimal"
  }

  assert {
    condition     = length(module.observability.alarm_names) == 10
    error_message = "minimal stays inside the 10 free alarms."
  }

  assert {
    condition = toset(module.observability.alarm_names) == toset([
      "courtmastr-staging-lambda-errors-all", "courtmastr-staging-lambda-throttles-all",
      "courtmastr-staging-api-5xx", "courtmastr-staging-api-latency-p95", "courtmastr-staging-websocket-execution-errors",
      "courtmastr-staging-dynamodb-read-throttles", "courtmastr-staging-dynamodb-write-throttles",
      "courtmastr-staging-stream-iterator-age-projector", "courtmastr-staging-stream-iterator-age-broadcaster",
      "courtmastr-staging-dlq-depth-projector",
    ])
    error_message = "minimal: account-wide Lambda, API 5xx count and p95, WebSocket, DynamoDB throttle events, stream lag and the projector DLQ; no per-function, metric math or Metrics Insights alarms."
  }

  assert {
    condition     = length(module.observability.function_alarms.errors) == 0
    error_message = "minimal has no per-function alarms."
  }
}

run "observability_off" {
  command = plan

  variables {
    alarm_profile = "off"
  }

  assert {
    condition     = length(module.observability.alarm_names) == 0
    error_message = "off creates no alarms (zero idle cost)."
  }
}

run "rejects_unknown_traced_function" {
  command = plan

  variables {
    tracing_functions = ["api-nope"]
  }

  expect_failures = [check.alarmed_functions_exist]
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
