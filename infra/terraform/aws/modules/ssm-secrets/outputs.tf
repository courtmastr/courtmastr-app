output "names" {
  description = "Parameter key -> full parameter name."
  value       = { for key, p in aws_ssm_parameter.this : key => p.name }
}

output "arns" {
  description = "Parameter key -> ARN (for GetParameter grants)."
  value       = { for key, p in aws_ssm_parameter.this : key => p.arn }
}
