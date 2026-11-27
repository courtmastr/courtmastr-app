output "api_id" {
  description = "WebSocket API id."
  value       = aws_apigatewayv2_api.this.id
}

output "execution_arn" {
  description = "Execution ARN (ManageConnections policies use <execution_arn>/<stage>/POST/@connections/*)."
  value       = aws_apigatewayv2_api.this.execution_arn
}

output "stage_name" {
  description = "Stage name."
  value       = var.stage_name
}

output "ws_url" {
  description = "wss URL clients connect to (VITE_WS_URL)."
  value       = "wss://${aws_apigatewayv2_api.this.id}.execute-api.${data.aws_region.current.region}.amazonaws.com/${var.stage_name}"
}

output "management_endpoint" {
  description = "PostToConnection endpoint (WS_MANAGEMENT_ENDPOINT)."
  value       = "https://${aws_apigatewayv2_api.this.id}.execute-api.${data.aws_region.current.region}.amazonaws.com/${var.stage_name}"
}
