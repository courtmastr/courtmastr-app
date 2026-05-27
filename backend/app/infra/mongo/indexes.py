"""MongoDB index definitions for v2 SaaS academies collection.

Call ensure_indexes() once at application startup (after DB connection).
Idempotent: pymongo skips creation if the index already matches.
"""
from __future__ import annotations

import logging

from motor.motor_asyncio import AsyncIOMotorDatabase
from pymongo import ASCENDING, IndexModel

logger = logging.getLogger(__name__)

ACADEMIES_INDEXES: list[IndexModel] = [
    # Primary tenant lookup — must be unique
    IndexModel([("slug", ASCENDING)], name="slug_unique", unique=True),
    # Optional custom-domain lookup — sparse excludes docs where field is absent
    IndexModel(
        [("custom_domain", ASCENDING)],
        name="custom_domain_unique",
        unique=True,
        sparse=True,
    ),
    # Filter by lifecycle state (active / suspended / pending)
    IndexModel([("status", ASCENDING)], name="status"),
    # Pagination / audit range queries
    IndexModel([("created_at", ASCENDING)], name="created_at"),
    # Support lookup by admin email
    IndexModel([("admin_email", ASCENDING)], name="admin_email"),
]


async def ensure_indexes(db: AsyncIOMotorDatabase) -> None:
    """Create or verify all required indexes. Safe to call on every startup."""
    coll = db["academies"]
    created = await coll.create_indexes(ACADEMIES_INDEXES)
    logger.info(
        "mongo_indexes_ensured",
        extra={"collection": "academies", "indexes": created},
    )
