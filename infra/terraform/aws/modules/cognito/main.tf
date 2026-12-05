# Cognito user pool (ADR-001 4.4): Essentials tier (no paid threat protection), email as the sign-in name, the
# immutable custom:uid attribute, the `admin` group (the only platform authority, SEC-01), Google federation, and the
# four triggers: Pre Sign-up (Google auto-link), Post Confirmation (profile items), Migrate User (lazy Firebase
# migration) and Pre Token Generation V2 (custom:uid and the verified email in the access token).

locals {
  google_enabled = var.google_client_id != ""
  triggers = {
    pre_sign_up          = var.triggers.pre_sign_up
    post_confirmation    = var.triggers.post_confirmation
    user_migration       = var.triggers.user_migration
    pre_token_generation = var.triggers.pre_token_generation
  }
}

resource "aws_cognito_user_pool" "this" {
  name                = var.name
  user_pool_tier      = "ESSENTIALS"
  deletion_protection = var.deletion_protection ? "ACTIVE" : "INACTIVE"

  # The SPA signs up and in with the email as the username (CognitoAuthProvider); Cognito keeps a UUID username.
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  # A changed email stays pending until its code is confirmed; the verified address remains the active one, so a user
  # cannot put someone else's email on their account (add-member by email matches verified emails only).
  user_attribute_update_settings {
    attributes_require_verification_before_update = ["email"]
  }

  username_configuration {
    case_sensitive = false
  }

  # The policy applies when a password is set or changed. Firebase accepted 6-character passwords: Cognito does not
  # check the policy on a Migrate User sign-in (the trigger returns CONFIRMED), so those users keep signing in and
  # meet the minimum at their next password change.
  password_policy {
    minimum_length                   = var.password_minimum_length
    require_lowercase                = false
    require_uppercase                = false
    require_numbers                  = false
    require_symbols                  = false
    temporary_password_validity_days = 7
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  admin_create_user_config {
    allow_admin_create_user_only = false
  }

  # Cognito's own sender is free but capped at about 50 emails a day. With `ses_sender` set, the pool sends through
  # the account's SES identity instead: pay per email, no daily cap, nothing when idle (README step 11).
  email_configuration {
    email_sending_account = var.ses_sender == null ? "COGNITO_DEFAULT" : "DEVELOPER"
    source_arn            = var.ses_sender == null ? null : var.ses_sender.identity_arn
    from_email_address    = var.ses_sender == null ? null : var.ses_sender.from_address
  }

  schema {
    name                     = "email"
    attribute_data_type      = "String"
    required                 = true
    mutable                  = true
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 3
      max_length = 254
    }
  }

  # custom:uid: the internal user id (legacy Firebase uid for migrated users). Immutable, and not writable by the app
  # client (write_attributes below), so nobody can claim another user's id.
  schema {
    name                     = "uid"
    attribute_data_type      = "String"
    required                 = false
    mutable                  = false
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 1
      max_length = 64
    }
  }

  lambda_config {
    pre_sign_up       = local.triggers.pre_sign_up.alias_arn
    post_confirmation = local.triggers.post_confirmation.alias_arn
    user_migration    = local.triggers.user_migration.alias_arn

    pre_token_generation_config {
      lambda_arn     = local.triggers.pre_token_generation.alias_arn
      lambda_version = "V2_0"
    }
  }

  tags = var.tags
}

resource "aws_lambda_permission" "trigger" {
  for_each = local.triggers

  statement_id  = "AllowCognitoInvoke"
  action        = "lambda:InvokeFunction"
  function_name = each.value.function_name
  qualifier     = each.value.alias_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.this.arn
}

resource "aws_cognito_identity_provider" "google" {
  count = local.google_enabled ? 1 : 0

  user_pool_id  = aws_cognito_user_pool.this.id
  provider_name = "Google"
  provider_type = "Google"

  provider_details = {
    client_id        = var.google_client_id
    client_secret    = var.google_client_secret
    authorize_scopes = "openid email profile"
  }

  attribute_mapping = {
    email          = "email"
    email_verified = "email_verified"
    name           = "name"
    username       = "sub"
  }
}

resource "aws_cognito_user_pool_domain" "this" {
  domain                = var.domain_prefix
  user_pool_id          = aws_cognito_user_pool.this.id
  managed_login_version = 1
}

resource "aws_cognito_user_pool_client" "spa" {
  name         = "${var.name}-spa"
  user_pool_id = aws_cognito_user_pool.this.id

  generate_secret                               = false
  prevent_user_existence_errors                 = "ENABLED"
  enable_token_revocation                       = true
  enable_propagate_additional_user_context_data = false

  # USER_PASSWORD_AUTH is required while the Migrate User trigger needs the plaintext password; switch the SPA to
  # SRP and drop it after the migration window (ADR-001 4.4).
  explicit_auth_flows = ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]

  access_token_validity  = 60
  id_token_validity      = 60
  refresh_token_validity = 30
  # Refresh token rotation (ADR-001 4.4) stays off for now: with it on, Cognito refuses InitiateAuth
  # REFRESH_TOKEN_AUTH, which the SPA's refreshSession uses; turn it on together with a GetTokensFromRefreshToken client.
  # AWS returns 0 for the grace period even when rotation is off; leaving it unset makes provider 6.72 fail the
  # apply with "inconsistent result after apply".
  refresh_token_rotation {
    feature                    = "DISABLED"
    retry_grace_period_seconds = 0
  }

  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  read_attributes  = ["email", "email_verified", "name", "custom:uid"]
  write_attributes = ["email", "name"]

  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile", "aws.cognito.signin.user.admin"]
  callback_urls                        = var.callback_urls
  logout_urls                          = var.logout_urls
  supported_identity_providers         = local.google_enabled ? ["COGNITO", "Google"] : ["COGNITO"]

  depends_on = [aws_cognito_identity_provider.google]
}

resource "aws_cognito_user_group" "admin" {
  name         = "admin"
  user_pool_id = aws_cognito_user_pool.this.id
  description  = "Platform admins (platform:admin). Changed only through PUT /users/{userId}/platform-role, audited."
}
