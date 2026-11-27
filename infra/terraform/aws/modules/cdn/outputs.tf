output "distribution_id" {
  description = "Distribution id (cache invalidations after an SPA release)."
  value       = aws_cloudfront_distribution.this.id
}

output "distribution_arn" {
  description = "Distribution ARN."
  value       = aws_cloudfront_distribution.this.arn
}

output "domain_name" {
  description = "cloudfront.net host name (the CNAME target for the custom domain)."
  value       = aws_cloudfront_distribution.this.domain_name
}
