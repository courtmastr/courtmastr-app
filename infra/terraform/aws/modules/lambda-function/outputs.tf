output "function_name" {
  description = "Function name."
  value       = aws_lambda_function.this.function_name
}

output "function_arn" {
  description = "Unqualified function ARN."
  value       = aws_lambda_function.this.arn
}

output "alias_name" {
  description = "The alias every trigger invokes."
  value       = aws_lambda_alias.live.name
}

output "alias_arn" {
  description = "ARN of the live alias."
  value       = aws_lambda_alias.live.arn
}

output "alias_invoke_arn" {
  description = "API Gateway invoke ARN of the live alias."
  value       = aws_lambda_alias.live.invoke_arn
}

output "role_name" {
  description = "Execution role name (stream consumers attach their read policy to it)."
  value       = aws_iam_role.this.name
}

output "role_arn" {
  description = "Execution role ARN."
  value       = aws_iam_role.this.arn
}

output "log_group_name" {
  description = "Log group name."
  value       = aws_cloudwatch_log_group.this.name
}

output "role_permissions_boundary" {
  description = "Permissions boundary of the function role."
  value       = aws_iam_role.this.permissions_boundary
}

output "tracing" {
  description = "Whether X-Ray active tracing is on."
  value       = aws_lambda_function.this.tracing_config[0].mode == "Active"
}
