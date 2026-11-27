# tflint for infra/terraform/aws (CI job `terraform`; locally: tflint --init, then
# tflint --chdir=infra/terraform/aws --recursive --config="$PWD/infra/terraform/aws/.tflint.hcl").
config {
  call_module_type = "local"
}

plugin "terraform" {
  enabled = true
  preset  = "all"
}

plugin "aws" {
  enabled = true
  version = "0.50.0"
  source  = "github.com/terraform-linters/tflint-ruleset-aws"
}
