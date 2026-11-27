# API Gateway HTTP API for /v1 (ADR-001 4.4): the routes come from routes.gen.json (npm run api:gen, from
# api/openapi.yaml), each integrated with its tag's Lambda alias. JWT-only routes use the built-in Cognito JWT
# authorizer (no Lambda cost); routes that also accept a volunteer or kiosk session use the Lambda REQUEST authorizer.
# The stage is named v1, so CloudFront forwards /v1/* unchanged and the route keys match the spec paths.

locals {
  gateway   = jsondecode(file("${path.module}/routes.gen.json"))
  routes    = local.gateway.routes
  functions = keys(local.gateway.functions)

  authorization_type = { none = "NONE", jwt = "JWT", lambda = "CUSTOM" }
}

resource "aws_apigatewayv2_api" "this" {
  name          = var.name
  description   = "CourtMastr API (${var.name}); routes generated from api/openapi.yaml."
  protocol_type = "HTTP"
  tags          = var.tags
}

resource "aws_apigatewayv2_authorizer" "jwt" {
  api_id           = aws_apigatewayv2_api.this.id
  name             = "cognito-jwt"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  jwt_configuration {
    issuer   = var.jwt_issuer
    audience = var.jwt_audience
  }
}

# The volunteer/kiosk/JWT REQUEST authorizer (services/api/src/authorizers). The decision is cached per
# Authorization header, route key and concrete path: without the route key an allow for one route would be reused
# for another, and without the path an allow for tournament A would be reused for tournament B (SEC-06).
resource "aws_apigatewayv2_authorizer" "volunteer" {
  api_id                            = aws_apigatewayv2_api.this.id
  name                              = "volunteer-session"
  authorizer_type                   = "REQUEST"
  authorizer_uri                    = var.authorizer.alias_invoke_arn
  authorizer_payload_format_version = "2.0"
  enable_simple_responses           = true
  identity_sources                  = ["$request.header.Authorization", "$context.routeKey", "$context.path"]
  authorizer_result_ttl_in_seconds  = var.authorizer_cache_ttl_seconds
}

resource "aws_lambda_permission" "authorizer" {
  statement_id  = "AllowHttpApiAuthorizer"
  action        = "lambda:InvokeFunction"
  function_name = var.authorizer.function_name
  qualifier     = var.authorizer.alias_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/authorizers/${aws_apigatewayv2_authorizer.volunteer.id}"
}

resource "aws_apigatewayv2_integration" "tag" {
  for_each = toset(local.functions)

  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = var.functions[each.key].alias_invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 29000
}

resource "aws_lambda_permission" "tag" {
  for_each = toset(local.functions)

  statement_id  = "AllowHttpApiInvoke"
  action        = "lambda:InvokeFunction"
  function_name = var.functions[each.key].function_name
  qualifier     = var.functions[each.key].alias_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/${var.stage_name}/*"
}

resource "aws_apigatewayv2_route" "this" {
  for_each = local.routes

  api_id             = aws_apigatewayv2_api.this.id
  route_key          = each.key
  operation_name     = each.value.operationId
  target             = "integrations/${aws_apigatewayv2_integration.tag[each.value.function].id}"
  authorization_type = local.authorization_type[each.value.authorizer]
  authorizer_id = (
    each.value.authorizer == "jwt" ? aws_apigatewayv2_authorizer.jwt.id :
    each.value.authorizer == "lambda" ? aws_apigatewayv2_authorizer.volunteer.id : null
  )
}

resource "aws_cloudwatch_log_group" "access" {
  name              = "/aws/apigateway/${var.name}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

resource "aws_apigatewayv2_stage" "this" {
  api_id      = aws_apigatewayv2_api.this.id
  name        = var.stage_name
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = var.throttling_burst_limit
    throttling_rate_limit  = var.throttling_rate_limit
  }

  # Unauthenticated writes (volunteer PIN exchange, reviews, live tickets) get a strict per-route limit; the
  # DynamoDB counters behind them do the per-subject limiting (DYNAMODB_DESIGN 5.6).
  dynamic "route_settings" {
    for_each = { for key, route in local.routes : key => route if route.publicWrite }
    content {
      route_key              = route_settings.key
      throttling_burst_limit = var.public_write_burst_limit
      throttling_rate_limit  = var.public_write_rate_limit
    }
  }

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.access.arn
    format = jsonencode({
      requestId         = "$context.requestId"
      routeKey          = "$context.routeKey"
      status            = "$context.status"
      latencyMs         = "$context.responseLatency"
      integrationStatus = "$context.integrationStatus"
      integrationError  = "$context.integrationErrorMessage"
      authorizerError   = "$context.authorizer.error"
      requestTime       = "$context.requestTimeEpoch"
    })
  }

  tags = var.tags

  depends_on = [aws_apigatewayv2_route.this]
}
