output "user_pool_id" {
  description = "User pool id (VITE_COGNITO_USER_POOL_ID)."
  value       = aws_cognito_user_pool.this.id
}

output "user_pool_arn" {
  description = "User pool ARN."
  value       = aws_cognito_user_pool.this.arn
}

output "issuer" {
  description = "Token issuer URL (JWT authorizer)."
  value       = "https://${aws_cognito_user_pool.this.endpoint}"
}

output "client_id" {
  description = "SPA app client id (VITE_COGNITO_CLIENT_ID)."
  value       = aws_cognito_user_pool_client.spa.id
}

output "domain_url" {
  description = "Hosted domain base URL (VITE_COGNITO_DOMAIN)."
  value       = "https://${aws_cognito_user_pool_domain.this.domain}.auth.${split("_", aws_cognito_user_pool.this.id)[0]}.amazoncognito.com"
}

output "admin_group" {
  description = "Platform admin group name."
  value       = aws_cognito_user_group.admin.name
}

output "email_sending_account" {
  description = "COGNITO_DEFAULT or DEVELOPER (SES)."
  value       = aws_cognito_user_pool.this.email_configuration[0].email_sending_account
}

output "email_from_address" {
  description = "FROM address when the pool sends through SES; null with the default sender."
  value       = aws_cognito_user_pool.this.email_configuration[0].from_email_address
}
