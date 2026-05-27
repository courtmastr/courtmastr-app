"""TenantContext — immutable value object injected into request.state.tenant."""
from dataclasses import dataclass


@dataclass(frozen=True)
class TenantContext:
    academy_id: str
    slug: str
    plan: str
    status: str

    @property
    def is_active(self) -> bool:
        return self.status == "active"
