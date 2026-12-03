# Lambda functions (ADR-001 4.3): one per OpenAPI tag for the HTTP API (routes.gen.json `functions`), the volunteer
# authorizer, the WebSocket routes, the two stream consumers and the four Cognito triggers. Every function gets only
# the grants its code uses.

locals {
  table_arns = [module.table.arn, "${module.table.arn}/index/*"]

  ddb_read  = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
  ddb_write = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem", "dynamodb:ConditionCheckItem"]

  ssm_arn          = module.secrets.arns
  cognito_pool_arn = "arn:${local.partition}:cognito-idp:${local.region}:${local.account}:userpool/*"

  api_functions = keys(local.gateway.functions)

  # Grants beyond the table, per tag folder. The SSM session key verifies volunteer tokens (every tag with a
  # volunteerSession route) and signs sessions and live tickets; the pepper hashes PINs.
  session_key_tags = toset(concat(
    [for name, fn in local.gateway.functions : name if fn.volunteerSession],
    ["public", "volunteer-access"],
  ))
  pepper_tags        = toset(["public", "volunteer-access"])
  upload_write_tags  = toset(["uploads"])
  upload_read_prefix = { "registrations" = "imports/", "bug-reports" = "bug-screenshots/" }
  cognito_actions = {
    users = [
      "cognito-idp:ListUsers", "cognito-idp:ListUsersInGroup", "cognito-idp:AdminListGroupsForUser",
      "cognito-idp:AdminAddUserToGroup", "cognito-idp:AdminRemoveUserFromGroup", "cognito-idp:AdminEnableUser",
      "cognito-idp:AdminDisableUser", "cognito-idp:AdminUserGlobalSignOut",
    ]
    organizations      = ["cognito-idp:ListUsers"]
    "tournament-staff" = ["cognito-idp:ListUsers"]
    me                 = ["cognito-idp:ListUsers", "cognito-idp:AdminDeleteUser"] # DELETE /me: the caller's own user
  }

  api_memory = merge({ "match-commands" = 1024 }, var.api_memory_overrides)

  common_api_env = {
    TABLE_NAME                     = module.table.name
    COGNITO_USER_POOL_ID           = module.cognito.user_pool_id
    COGNITO_CLIENT_ID              = module.cognito.client_id
    IP_HASH_SALT                   = random_password.ip_hash_salt.result
    ORIGIN_VERIFY_SECRET           = random_password.origin_verify.result
    VOLUNTEER_PIN_PEPPER_PARAM     = module.secrets.names["volunteer-pin-pepper"]
    VOLUNTEER_SESSION_SECRET_PARAM = module.secrets.names["volunteer-session-secret"]
    APP_ORIGINS                    = join(",", local.app_origins)
    PUBLIC_BASE_URL                = "${local.app_url}/v1/public"
    ASSET_BASE_URL                 = local.app_url
    WS_URL                         = module.websocket.ws_url
    PUBLIC_WS_ENABLED              = var.public_ws_enabled ? "true" : "false"
  }

  api_statements = {
    for name in local.api_functions : name => concat(
      [{
        sid        = "Table"
        effect     = "Allow"
        actions    = concat(local.ddb_read, local.ddb_write)
        resources  = local.table_arns
        conditions = []
      }],
      contains(local.session_key_tags, name) ? [{
        sid        = "VolunteerSessionKey"
        effect     = "Allow"
        actions    = ["ssm:GetParameter"]
        resources  = [local.ssm_arn["volunteer-session-secret"]]
        conditions = []
      }] : [],
      contains(local.pepper_tags, name) ? [{
        sid        = "VolunteerPinPepper"
        effect     = "Allow"
        actions    = ["ssm:GetParameter"]
        resources  = [local.ssm_arn["volunteer-pin-pepper"]]
        conditions = []
      }] : [],
      name == "bug-reports" ? [{
        sid        = "GitHubToken"
        effect     = "Allow"
        actions    = ["ssm:GetParameter"]
        resources  = [local.ssm_arn["github-bug-report-token"]]
        conditions = []
      }] : [],
      contains(local.upload_write_tags, name) ? [{
        sid     = "Uploads"
        effect  = "Allow"
        actions = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
        resources = [
          "${module.uploads_bucket.arn}/branding/*",
          "${module.uploads_bucket.arn}/imports/*",
          "${module.uploads_bucket.arn}/bug-screenshots/*",
        ]
        conditions = []
      }] : [],
      contains(keys(local.upload_read_prefix), name) ? [{
        sid        = "UploadsRead"
        effect     = "Allow"
        actions    = ["s3:GetObject"]
        resources  = ["${module.uploads_bucket.arn}/${lookup(local.upload_read_prefix, name, "none/")}*"]
        conditions = []
      }] : [],
      contains(keys(local.cognito_actions), name) ? [{
        sid        = "UserDirectory"
        effect     = "Allow"
        actions    = lookup(local.cognito_actions, name, [])
        resources  = [module.cognito.user_pool_arn]
        conditions = []
      }] : [],
    )
  }

  api_extra_env = {
    for name in local.api_functions : name => merge(
      contains(concat(tolist(local.upload_write_tags), keys(local.upload_read_prefix)), name) ? { UPLOAD_BUCKET = module.uploads_bucket.id } : {},
      name == "bug-reports" ? { GITHUB_BUG_REPORT_TOKEN_PARAM = module.secrets.names["github-bug-report-token"] } : {},
      name == "bug-reports" && var.github_bug_report_repository != "" ? { GITHUB_BUG_REPORT_REPO = var.github_bug_report_repository } : {},
    )
  }
}

check "api_grants_name_real_tags" {
  assert {
    condition = alltrue([
      for name in concat(tolist(local.pepper_tags), tolist(local.upload_write_tags), keys(local.upload_read_prefix), keys(local.cognito_actions), keys(var.api_memory_overrides)) :
      contains(local.api_functions, name)
    ])
    error_message = "A per-tag grant or override names a function that routes.gen.json does not have (was a tag renamed?)."
  }
}

module "api" {
  source   = "../lambda-function"
  for_each = toset(local.api_functions)

  name                   = "${local.prefix}-api-${each.key}"
  description            = "CourtMastr API: ${local.gateway.functions[each.key].tag} (${local.gateway.functions[each.key].operations} operations)."
  service_name           = "courtmastr-api"
  handler                = "index.handler"
  artifact               = local.artifact["api"]
  memory_size            = lookup(local.api_memory, each.key, 512)
  timeout                = 28
  environment            = merge(local.common_api_env, local.api_extra_env[each.key])
  policy_statements      = local.api_statements[each.key]
  reserved_concurrency   = each.key == "public" ? var.public_reserved_concurrency : -1
  log_retention_days     = var.log_retention_days
  permissions_boundary   = local.app_boundary_arn
  tracing                = var.tracing || contains(var.tracing_functions, "api-${each.key}")
  deployment_environment = var.environment
  tags                   = local.tags
}

module "authorizer" {
  source = "../lambda-function"

  name         = "${local.prefix}-authorizer"
  description  = "CourtMastr HTTP API REQUEST authorizer: Cognito JWT, volunteer and kiosk session tokens."
  service_name = "courtmastr-authorizer"
  handler      = "index.handler"
  artifact     = local.artifact["authorizer"]
  memory_size  = 512
  timeout      = 10
  environment = {
    TABLE_NAME                     = module.table.name
    COGNITO_USER_POOL_ID           = module.cognito.user_pool_id
    COGNITO_CLIENT_ID              = module.cognito.client_id
    IP_HASH_SALT                   = random_password.ip_hash_salt.result
    VOLUNTEER_PIN_PEPPER_PARAM     = module.secrets.names["volunteer-pin-pepper"]
    VOLUNTEER_SESSION_SECRET_PARAM = module.secrets.names["volunteer-session-secret"]
  }
  policy_statements = [
    { sid = "TableRead", actions = local.ddb_read, resources = local.table_arns },
    { sid = "VolunteerSessionKey", actions = ["ssm:GetParameter"], resources = [local.ssm_arn["volunteer-session-secret"]] },
  ]
  log_retention_days     = var.log_retention_days
  permissions_boundary   = local.app_boundary_arn
  tracing                = var.tracing || contains(var.tracing_functions, "authorizer")
  deployment_environment = var.environment
  tags                   = local.tags
}

locals {
  realtime_env = {
    TABLE_NAME                     = module.table.name
    COGNITO_USER_POOL_ID           = module.cognito.user_pool_id
    COGNITO_CLIENT_ID              = module.cognito.client_id
    VOLUNTEER_PIN_PEPPER_PARAM     = module.secrets.names["volunteer-pin-pepper"]
    VOLUNTEER_SESSION_SECRET_PARAM = module.secrets.names["volunteer-session-secret"]
    WS_MANAGEMENT_ENDPOINT         = module.websocket.management_endpoint
    API_BASE_URL                   = "${local.app_url}/v1"
    PUBLIC_BASE_URL                = "${local.app_url}/v1/public"
    PUBLIC_WS_ENABLED              = var.public_ws_enabled ? "true" : "false"
    PUBLIC_FANOUT_CAP              = "1500"
  }
  ws_connections_arn = "${module.websocket.execution_arn}/${module.websocket.stage_name}/*/@connections/*"
}

module "realtime_ws" {
  source = "../lambda-function"

  name         = "${local.prefix}-realtime-ws"
  description  = "CourtMastr WebSocket routes: $connect, $disconnect, subscribe, unsubscribe, ping."
  service_name = "courtmastr-realtime"
  handler      = "index.websocketHandler"
  artifact     = local.artifact["realtime"]
  memory_size  = 512
  timeout      = 10
  environment  = local.realtime_env
  policy_statements = [
    { sid = "Table", actions = concat(local.ddb_read, local.ddb_write), resources = local.table_arns },
    { sid = "VolunteerSessionKey", actions = ["ssm:GetParameter"], resources = [local.ssm_arn["volunteer-session-secret"]] },
    { sid = "Connections", actions = ["execute-api:ManageConnections"], resources = [local.ws_connections_arn] },
  ]
  log_retention_days     = var.log_retention_days
  permissions_boundary   = local.app_boundary_arn
  tracing                = var.tracing || contains(var.tracing_functions, "realtime-ws")
  deployment_environment = var.environment
  tags                   = local.tags
}

module "broadcaster" {
  source = "../lambda-function"

  name         = "${local.prefix}-broadcaster"
  description  = "CourtMastr stream consumer: coalesced match and court events to WebSocket subscribers."
  service_name = "courtmastr-realtime"
  handler      = "index.streamHandler"
  artifact     = local.artifact["realtime"]
  # 1024 MB for the CPU a 200+ subscriber fan-out of TLS posts needs (spec 01, 2 s gate). Billed per ms: no idle cost.
  memory_size = 1024
  timeout     = 60
  environment = local.realtime_env
  policy_statements = [
    # Reads topics and items; deletes the connection items of gone (410) connections.
    { sid = "Table", actions = concat(local.ddb_read, ["dynamodb:DeleteItem"]), resources = local.table_arns },
    { sid = "Connections", actions = ["execute-api:ManageConnections"], resources = [local.ws_connections_arn] },
  ]
  log_retention_days     = var.log_retention_days
  permissions_boundary   = local.app_boundary_arn
  tracing                = var.tracing || contains(var.tracing_functions, "broadcaster")
  deployment_environment = var.environment
  tags                   = local.tags
}

module "projector" {
  source = "../lambda-function"

  name         = "${local.prefix}-projector"
  description  = "CourtMastr stream consumer: PII-free public read models to S3 public/* (the only writer, SEC-11)."
  service_name = "courtmastr-projector"
  handler      = "index.handler"
  artifact     = local.artifact["projector"]
  memory_size  = 1024
  timeout      = 120
  environment = {
    TABLE_NAME    = module.table.name
    PUBLIC_BUCKET = module.public_bucket.id
  }
  policy_statements = [
    { sid = "TableRead", actions = local.ddb_read, resources = local.table_arns },
    # The org change feed (ARCH-09): the projector writes OrgEvent items, and only in ORG#<o>#EVT partitions.
    {
      sid        = "OrgEventsWrite"
      actions    = ["dynamodb:BatchWriteItem", "dynamodb:PutItem"]
      resources  = [module.table.arn]
      conditions = [{ test = "ForAllValues:StringLike", variable = "dynamodb:LeadingKeys", values = ["ORG#*#EVT"] }]
    },
    # The org player index (GET /orgs/{orgId}/players): one item per tournament, only in ORG#<o>#PLAYERS partitions.
    # DeleteItem drops an item whose rewrite failed, so the API reads that tournament live instead of a stale roster.
    {
      sid        = "OrgPlayerIndexWrite"
      actions    = ["dynamodb:PutItem", "dynamodb:DeleteItem"]
      resources  = [module.table.arn]
      conditions = [{ test = "ForAllValues:StringLike", variable = "dynamodb:LeadingKeys", values = ["ORG#*#PLAYERS"] }]
    },
    # The per-tournament projection generation counter (ADD 1 per rebuild pass); reads go through TableRead.
    {
      sid        = "ProjectionGeneration"
      actions    = ["dynamodb:UpdateItem"]
      resources  = [module.table.arn]
      conditions = [{ test = "ForAllValues:StringLike", variable = "dynamodb:LeadingKeys", values = ["PROJGEN#*"] }]
    },
    # GetObject backs HeadObject: the projector reads an object's generation before its conditional write.
    { sid = "PublicReadModels", actions = ["s3:PutObject", "s3:GetObject"], resources = ["${module.public_bucket.arn}/public/*"] },
    # Without ListBucket, HeadObject on a key that does not exist yet answers 403 instead of 404 (the first write of
    # every new file). No s3:prefix condition: a HeadObject request carries no prefix, so the condition would fail and
    # bring the 403 back. The bucket holds only public read models.
    { sid = "PublicReadModelsList", actions = ["s3:ListBucket"], resources = [module.public_bucket.arn] },
  ]
  log_retention_days     = var.log_retention_days
  permissions_boundary   = local.app_boundary_arn
  tracing                = var.tracing || contains(var.tracing_functions, "projector")
  deployment_environment = var.environment
  tags                   = local.tags
}

module "projector_stream" {
  source = "../stream-consumer"

  name                    = "${local.prefix}-projector"
  stream_arn              = module.table.stream_arn
  function_arn            = module.projector.alias_arn
  role_name               = module.projector.role_name
  item_types              = local.stream_filters.projector
  batching_window_seconds = 2
  tags                    = local.tags
}

module "broadcaster_stream" {
  source = "../stream-consumer"

  name         = "${local.prefix}-broadcaster"
  stream_arn   = module.table.stream_arn
  function_arn = module.broadcaster.alias_arn
  role_name    = module.broadcaster.role_name
  item_types   = local.stream_filters.broadcaster
  # 0: deliver each score at once (spec 01, 2 s gate). Lambda stream polling is not billed, so no idle cost.
  batching_window_seconds = 0
  tags                    = local.tags
}

# ------------------------------------------------------------------ Cognito triggers (5 s Cognito deadline)

module "trigger" {
  source = "../lambda-function"
  for_each = {
    pre_sign_up = {
      handler = "preSignUpHandler"
      purpose = "Pre Sign-up: link a first Google sign-in to the native user with the same verified email."
      env     = {}
      statements = [{
        sid = "LinkGoogle", actions = ["cognito-idp:ListUsers", "cognito-idp:AdminLinkProviderForUser"], resources = [local.cognito_pool_arn]
      }]
    }
    post_confirmation = {
      handler    = "postConfirmationHandler"
      purpose    = "Post Confirmation: write the user profile and the COGNITO#sub link (never a role)."
      env        = { TABLE_NAME = module.table.name }
      statements = [{ sid = "Table", actions = concat(local.ddb_read, local.ddb_write), resources = local.table_arns }]
    }
    user_migration = {
      handler    = "migrateUserHandler"
      purpose    = "Migrate User: verify the Firebase password at first sign-in (lazy migration, O7)."
      env        = var.firebase_web_api_key != "" ? { FIREBASE_WEB_API_KEY = var.firebase_web_api_key } : {}
      statements = []
    }
    pre_token_generation = {
      handler    = "preTokenGenerationHandler"
      purpose    = "Pre Token Generation V2: custom:uid and the verified email in the access token."
      env        = {}
      statements = []
    }
  }

  name                   = "${local.prefix}-cognito-${replace(each.key, "_", "-")}"
  description            = each.value.purpose
  service_name           = "courtmastr-cognito-triggers"
  handler                = "index.${each.value.handler}"
  artifact               = local.artifact["cognito-triggers"]
  memory_size            = 512
  timeout                = 5
  environment            = each.value.env
  policy_statements      = each.value.statements
  log_retention_days     = var.log_retention_days
  permissions_boundary   = local.app_boundary_arn
  tracing                = var.tracing || contains(var.tracing_functions, "cognito-${replace(each.key, "_", "-")}")
  deployment_environment = var.environment
  tags                   = local.tags
}
