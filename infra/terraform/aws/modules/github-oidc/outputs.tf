output "oidc_provider_arn" {
  description = "GitHub OIDC provider ARN."
  value       = aws_iam_openid_connect_provider.github.arn
}

output "deploy_role_arn" {
  description = "Role for the GitHub Environment's deploy jobs (AWS_DEPLOY_ROLE_ARN)."
  value       = aws_iam_role.deploy.arn
}

output "plan_role_arn" {
  description = "Role for terraform plan on pull requests and master (AWS_PLAN_ROLE_ARN)."
  value       = aws_iam_role.plan.arn
}

output "app_boundary_arn" {
  description = "Permissions boundary every application role must carry (modules/courtmastr derives the same ARN)."
  value       = aws_iam_policy.app_boundary.arn
}
