output "api_id" {
  description = "HTTP API id."
  value       = aws_apigatewayv2_api.this.id
}

output "execution_arn" {
  description = "Execution ARN."
  value       = aws_apigatewayv2_api.this.execution_arn
}

output "origin_domain" {
  description = "execute-api host name, the CloudFront origin for /v1/*."
  value       = replace(aws_apigatewayv2_api.this.api_endpoint, "https://", "")
}

output "invoke_url" {
  description = "Direct stage URL (CloudFront is the public entry point)."
  value       = aws_apigatewayv2_stage.this.invoke_url
}

output "route_count" {
  description = "Number of routes from routes.gen.json."
  value       = length(local.routes)
}

output "stage_name" {
  description = "Stage name (the ApiId + Stage metric dimensions)."
  value       = aws_apigatewayv2_stage.this.name
}
