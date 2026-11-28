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

output "header_policies" {
  description = "Allowed methods per path pattern, the framable SPA paths, each policy's Content-Security-Policy and the read-model CORS settings (terraform test, issue #231)."
  value = {
    behaviors        = { for b in aws_cloudfront_distribution.this.ordered_cache_behavior : b.path_pattern => sort(b.allowed_methods) }
    embeddable_paths = local.embed_paths
    csp = {
      security    = aws_cloudfront_response_headers_policy.security.security_headers_config[0].content_security_policy[0].content_security_policy
      embeddable  = aws_cloudfront_response_headers_policy.embeddable.security_headers_config[0].content_security_policy[0].content_security_policy
      public_read = aws_cloudfront_response_headers_policy.public_read.security_headers_config[0].content_security_policy[0].content_security_policy
    }
    public_read_cors = {
      allow_credentials = aws_cloudfront_response_headers_policy.public_read.cors_config[0].access_control_allow_credentials
      allow_origins     = sort(aws_cloudfront_response_headers_policy.public_read.cors_config[0].access_control_allow_origins[0].items)
      allow_methods     = sort(aws_cloudfront_response_headers_policy.public_read.cors_config[0].access_control_allow_methods[0].items)
    }
  }
}
