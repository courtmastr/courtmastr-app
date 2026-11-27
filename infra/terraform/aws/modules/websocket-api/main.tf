# API Gateway WebSocket API (ADR-001 4.5, DYNAMODB_DESIGN section 7). One function serves $connect, $disconnect and
# $default (subscribe / unsubscribe / ping, selected by the `action` field). $connect authenticates the `token` query
# parameter itself (Cognito JWT, volunteer token or public live ticket) and refuses with 401/403/429, so no gateway
# authorizer runs. Writes never go over the socket; the broadcaster pushes through the management endpoint.

data "aws_region" "current" {}

resource "aws_apigatewayv2_api" "this" {
  name                       = var.name
  description                = "CourtMastr realtime (${var.name})."
  protocol_type              = "WEBSOCKET"
  route_selection_expression = "$request.body.action"
  tags                       = var.tags
}

resource "aws_apigatewayv2_integration" "this" {
  api_id                    = aws_apigatewayv2_api.this.id
  integration_type          = "AWS_PROXY"
  integration_method        = "POST"
  integration_uri           = var.function.alias_invoke_arn
  content_handling_strategy = "CONVERT_TO_TEXT"
}

resource "aws_apigatewayv2_route" "this" {
  for_each = toset(["$connect", "$disconnect", "$default"])

  api_id             = aws_apigatewayv2_api.this.id
  route_key          = each.key
  authorization_type = "NONE"
  target             = "integrations/${aws_apigatewayv2_integration.this.id}"
}

resource "aws_lambda_permission" "this" {
  statement_id  = "AllowWebSocketApiInvoke"
  action        = "lambda:InvokeFunction"
  function_name = var.function.function_name
  qualifier     = var.function.alias_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/${var.stage_name}/*"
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

  # WebSocket access logs need the account-level API Gateway CloudWatch role (aws_api_gateway_account).
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.access.arn
    format = jsonencode({
      requestId    = "$context.requestId"
      routeKey     = "$context.routeKey"
      eventType    = "$context.eventType"
      status       = "$context.status"
      connectionId = "$context.connectionId"
      error        = "$context.error.message"
      requestTime  = "$context.requestTimeEpoch"
    })
  }

  tags = var.tags

  depends_on = [aws_apigatewayv2_route.this]
}
