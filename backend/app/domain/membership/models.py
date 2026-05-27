"""Academy aggregate — core tenant entity."""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from enum import Enum
from typing import Optional


class AcademyStatus(str, Enum):
    PENDING = "pending"
    ACTIVE = "active"
    SUSPENDED = "suspended"
    CANCELLED = "cancelled"


class AcademyPlan(str, Enum):
    TRIAL = "trial"
    STARTER = "starter"
    PRO = "pro"
    ENTERPRISE = "enterprise"


@dataclass
class Academy:
    id: str
    slug: str           # subdomain-safe: lowercase alphanumeric + hyphens
    name: str
    admin_email: str
    plan: AcademyPlan
    status: AcademyStatus
    custom_domain: Optional[str]
    created_at: datetime
    updated_at: datetime

    @classmethod
    def create(
        cls,
        name: str,
        slug: str,
        admin_email: str,
        plan: AcademyPlan = AcademyPlan.TRIAL,
    ) -> Academy:
        now = datetime.now(timezone.utc)
        return cls(
            id=str(uuid.uuid4()),
            slug=slug,
            name=name,
            admin_email=admin_email,
            plan=plan,
            status=AcademyStatus.PENDING,
            custom_domain=None,
            created_at=now,
            updated_at=now,
        )

    def activate(self) -> Academy:
        return replace(self, status=AcademyStatus.ACTIVE, updated_at=datetime.now(timezone.utc))
