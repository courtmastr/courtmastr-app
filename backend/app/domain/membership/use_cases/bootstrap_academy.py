"""BootstrapAcademy use case — creates a new academy tenant.

Validation:
  - slug: 3-32 chars, lowercase alphanumeric + hyphens, must start/end with alphanumeric
  - slug uniqueness: checked against repository before creation
  - Academy lands in PENDING status; activation is a separate lifecycle step
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from ..models import Academy, AcademyPlan
from ..repository import IMembershipRepository

_SLUG_RE = re.compile(r'^[a-z0-9][a-z0-9\-]{1,30}[a-z0-9]$')


class SlugAlreadyTakenError(Exception):
    """Raised when the requested slug is already in use."""


class InvalidSlugError(ValueError):
    """Raised when the slug format is invalid."""


@dataclass(frozen=True)
class BootstrapAcademyCommand:
    name: str
    slug: str
    admin_email: str
    plan: AcademyPlan = AcademyPlan.TRIAL


@dataclass(frozen=True)
class BootstrapAcademyResult:
    academy: Academy


class BootstrapAcademy:
    def __init__(self, membership_repo: IMembershipRepository) -> None:
        self._repo = membership_repo

    async def execute(self, cmd: BootstrapAcademyCommand) -> BootstrapAcademyResult:
        slug = cmd.slug.lower().strip()
        _validate_slug(slug)

        if await self._repo.exists_by_slug(slug):
            raise SlugAlreadyTakenError(f"Slug '{slug}' is already taken")

        academy = Academy.create(
            name=cmd.name,
            slug=slug,
            admin_email=cmd.admin_email,
            plan=cmd.plan,
        )
        saved = await self._repo.save(academy)
        return BootstrapAcademyResult(academy=saved)


def _validate_slug(slug: str) -> None:
    if not _SLUG_RE.match(slug):
        raise InvalidSlugError(
            "Slug must be 3–32 characters, lowercase alphanumeric + hyphens, "
            "starting and ending with a letter or digit."
        )
