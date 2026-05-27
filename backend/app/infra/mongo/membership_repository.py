"""MongoMembershipRepository — async MongoDB adapter for the membership domain."""
from __future__ import annotations

from typing import Optional

from motor.motor_asyncio import AsyncIOMotorDatabase

from ...domain.membership.models import Academy, AcademyPlan, AcademyStatus
from ...domain.membership.repository import IMembershipRepository

_COLL = "academies"


class MongoMembershipRepository(IMembershipRepository):
    def __init__(self, db: AsyncIOMotorDatabase) -> None:
        self._db = db

    @property
    def _coll(self):
        return self._db[_COLL]

    async def save(self, academy: Academy) -> Academy:
        doc = _to_doc(academy)
        await self._coll.replace_one({"_id": academy.id}, doc, upsert=True)
        return academy

    async def find_by_id(self, academy_id: str) -> Optional[Academy]:
        doc = await self._coll.find_one({"_id": academy_id})
        return _from_doc(doc) if doc else None

    async def find_by_slug(self, slug: str) -> Optional[Academy]:
        doc = await self._coll.find_one({"slug": slug})
        return _from_doc(doc) if doc else None

    async def find_by_custom_domain(self, domain: str) -> Optional[Academy]:
        doc = await self._coll.find_one({"custom_domain": domain})
        return _from_doc(doc) if doc else None

    async def exists_by_slug(self, slug: str) -> bool:
        count = await self._coll.count_documents({"slug": slug}, limit=1)
        return count > 0


def _to_doc(a: Academy) -> dict:
    return {
        "_id": a.id,
        "slug": a.slug,
        "name": a.name,
        "admin_email": a.admin_email,
        "plan": a.plan.value,
        "status": a.status.value,
        "custom_domain": a.custom_domain,
        "created_at": a.created_at,
        "updated_at": a.updated_at,
    }


def _from_doc(doc: dict) -> Academy:
    return Academy(
        id=doc["_id"],
        slug=doc["slug"],
        name=doc["name"],
        admin_email=doc["admin_email"],
        plan=AcademyPlan(doc["plan"]),
        status=AcademyStatus(doc["status"]),
        custom_domain=doc.get("custom_domain"),
        created_at=doc["created_at"],
        updated_at=doc["updated_at"],
    )
