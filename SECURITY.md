# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 1.0.x   | :white_check_mark: |

## Reporting a Vulnerability

If you discover a security vulnerability, please report it by emailing:

**ramc.venkatasamy@e14s.com**

Please include:
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

We will respond within 48 hours and work to resolve the issue promptly.

## Security Best Practices

CourtMastr runs on AWS (API Gateway, Lambda, DynamoDB, Cognito, S3 and CloudFront). This repository is public, so:
- Never commit secrets, `.env` files, Terraform variable files, signing keys or real player data. Secrets live in SSM Parameter Store and GitHub environment secrets.
- Clients never read or write DynamoDB. Every data access goes through an API route with an `x-courtmastr-authz` rule in `api/openapi.yaml`.
- Passwords are held by Cognito only. The application never stores or logs them.
- Infrastructure changes go through Terraform in `infra/terraform/aws`.
