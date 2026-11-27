variable "name" {
  description = "Table name, e.g. courtmastr-prod."
  type        = string
}

variable "deletion_protection" {
  description = "Refuse DeleteTable (on in prod)."
  type        = bool
}

variable "point_in_time_recovery" {
  description = "Continuous backups for 35 days (about $0.20/GB-month)."
  type        = bool
  default     = true
}

variable "max_read_request_units" {
  description = "On-demand maximum read throughput (RRU/s) for the table and each GSI: a hard cost ceiling."
  type        = number
}

variable "max_write_request_units" {
  description = "On-demand maximum write throughput (WRU/s) for the table and each GSI: a hard cost ceiling."
  type        = number
}

variable "tags" {
  description = "Extra tags (the provider adds the default tags)."
  type        = map(string)
  default     = {}
}
