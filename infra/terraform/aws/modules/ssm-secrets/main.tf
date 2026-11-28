# SSM SecureString parameters for the volunteer PIN pepper, the volunteer session signing key and the GitHub bug
# report token (ADR-001 4.4; free standard parameters with the AWS managed aws/ssm key). Terraform creates each
# parameter with a placeholder and never manages the value: the owner sets the real one with `aws ssm put-parameter
# --overwrite` (README), and ignore_changes keeps Terraform from reverting it. The runtime rejects values shorter
# than 32 characters (services/api/src/secrets.ts), so the placeholder fails closed.

resource "aws_ssm_parameter" "this" {
  for_each = var.parameters

  name        = "${var.path_prefix}/${each.key}"
  description = each.value
  type        = "SecureString"
  tier        = "Standard"
  value       = "set-outside-terraform"
  tags        = var.tags

  lifecycle {
    ignore_changes = [value, description]
  }
}
