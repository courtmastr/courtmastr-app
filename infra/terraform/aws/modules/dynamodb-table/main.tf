# The CourtMastr single table (DYNAMODB_DESIGN.md): on-demand, three GSIs, TTL, PITR, streams for the broadcaster and
# the projector. Keys and indexes come from schema.json, the same definition the local runner and the tests use.

locals {
  schema = jsondecode(file("${path.module}/schema.json"))
}

resource "aws_dynamodb_table" "this" {
  name         = var.name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = local.schema.hashKey
  range_key    = local.schema.rangeKey
  table_class  = "STANDARD"

  deletion_protection_enabled = var.deletion_protection

  # Two consumers only (broadcaster, projector): a third reader per shard would be throttled (ADR-001 4.1).
  stream_enabled   = true
  stream_view_type = local.schema.streamViewType

  dynamic "attribute" {
    for_each = local.schema.attributes
    content {
      name = attribute.value
      type = "S"
    }
  }

  dynamic "global_secondary_index" {
    for_each = local.schema.globalSecondaryIndexes
    content {
      name               = global_secondary_index.value.name
      projection_type    = global_secondary_index.value.projectionType
      non_key_attributes = length(global_secondary_index.value.nonKeyAttributes) > 0 ? global_secondary_index.value.nonKeyAttributes : null

      key_schema {
        attribute_name = global_secondary_index.value.hashKey
        key_type       = "HASH"
      }
      key_schema {
        attribute_name = global_secondary_index.value.rangeKey
        key_type       = "RANGE"
      }

      # Hard cost ceiling per index (DYNAMODB_DESIGN section 2, cost guardrail).
      on_demand_throughput {
        max_read_request_units  = var.max_read_request_units
        max_write_request_units = var.max_write_request_units
      }
    }
  }

  on_demand_throughput {
    max_read_request_units  = var.max_read_request_units
    max_write_request_units = var.max_write_request_units
  }

  ttl {
    attribute_name = local.schema.ttlAttribute
    enabled        = true
  }

  point_in_time_recovery {
    enabled = var.point_in_time_recovery
  }

  # Default encryption with the AWS owned key: no KMS key charge (ADR-001 section 5, fixed costs avoided).
  server_side_encryption {
    enabled = false
  }

  tags = var.tags
}
