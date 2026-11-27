output "state_bucket" {
  description = "Put this in envs/<env>/backend.s3.tfbackend (bucket = ...)."
  value       = module.state_bucket.id
}

output "artifacts_bucket" {
  description = "Lambda artifacts bucket (artifact_bucket in envs/<env>; CI uploads <sha>/<artifact>.zip)."
  value       = module.artifacts_bucket.id
}

output "deploy_role_arn" {
  description = "GitHub Environment variable AWS_DEPLOY_ROLE_ARN."
  value       = module.github_oidc.deploy_role_arn
}

output "plan_role_arn" {
  description = "GitHub repository variable AWS_PLAN_ROLE_ARN_<ENV>."
  value       = module.github_oidc.plan_role_arn
}

output "oidc_provider_arn" {
  description = "GitHub OIDC provider."
  value       = module.github_oidc.oidc_provider_arn
}
