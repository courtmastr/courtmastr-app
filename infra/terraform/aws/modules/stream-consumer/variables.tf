variable "name" {
  description = "Prefix of the DLQ name, e.g. courtmastr-prod-projector."
  type        = string
}

variable "stream_arn" {
  description = "DynamoDB stream ARN."
  type        = string
}

variable "function_arn" {
  description = "Function or alias ARN to invoke (the live alias)."
  type        = string
}

variable "role_name" {
  description = "Execution role of the function; the stream read and DLQ send permissions are attached to it."
  type        = string
}

variable "item_types" {
  description = "Item `type` values that invoke the function (the code's PROJECTED_TYPES / BROADCAST_TYPES)."
  type        = list(string)

  validation {
    condition     = length(var.item_types) > 0
    error_message = "At least one item type is required."
  }
}

variable "batch_size" {
  description = "Maximum records per invocation."
  type        = number
  default     = 100
}

variable "batching_window_seconds" {
  description = "Batching window: 0 s for the broadcaster (latency), 2 s for the projector (coalescing)."
  type        = number
}

variable "maximum_record_age_seconds" {
  description = "Records older than this go to the DLQ instead of being retried."
  type        = number
  default     = 3600
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
