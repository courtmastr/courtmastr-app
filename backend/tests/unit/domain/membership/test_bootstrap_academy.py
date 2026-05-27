"""Unit tests for BootstrapAcademy use case.

All infra is mocked via AsyncMock — no MongoDB connection required.
"""
import pytest
from unittest.mock import AsyncMock

from app.domain.membership.models import AcademyPlan, AcademyStatus
from app.domain.membership.use_cases.bootstrap_academy import (
    BootstrapAcademy,
    BootstrapAcademyCommand,
    InvalidSlugError,
    SlugAlreadyTakenError,
)


@pytest.fixture
def repo():
    r = AsyncMock()
    r.exists_by_slug.return_value = False
    r.save.side_effect = lambda a: a   # identity: return the academy passed in
    return r


@pytest.fixture
def use_case(repo):
    return BootstrapAcademy(repo)


# ── happy path ───────────────────────────────────────────────────────────────

async def test_creates_academy_with_pending_status(use_case, repo):
    cmd = BootstrapAcademyCommand(
        name="Falcon Badminton Academy",
        slug="falcon-badminton",
        admin_email="admin@falcon.com",
    )
    result = await use_case.execute(cmd)

    assert result.academy.name == "Falcon Badminton Academy"
    assert result.academy.slug == "falcon-badminton"
    assert result.academy.status == AcademyStatus.PENDING
    assert result.academy.plan == AcademyPlan.TRIAL
    assert result.academy.id  # uuid was generated
    repo.save.assert_called_once()


async def test_explicit_plan_is_preserved(use_case):
    cmd = BootstrapAcademyCommand(
        name="Pro Academy",
        slug="pro-academy",
        admin_email="admin@pro.com",
        plan=AcademyPlan.PRO,
    )
    result = await use_case.execute(cmd)
    assert result.academy.plan == AcademyPlan.PRO


async def test_slug_normalised_to_lowercase(use_case, repo):
    # Command slug is already lower, but execute() strips and lowercases too
    cmd = BootstrapAcademyCommand(
        name="Mixed Academy",
        slug="  mixed-case  ",   # surrounding spaces trimmed
        admin_email="admin@mixed.com",
    )
    result = await use_case.execute(cmd)
    assert result.academy.slug == "mixed-case"


# ── slug uniqueness ──────────────────────────────────────────────────────────

async def test_raises_when_slug_taken(use_case, repo):
    repo.exists_by_slug.return_value = True
    cmd = BootstrapAcademyCommand(
        name="Duplicate", slug="taken-slug", admin_email="a@b.com"
    )
    with pytest.raises(SlugAlreadyTakenError):
        await use_case.execute(cmd)
    repo.save.assert_not_called()


# ── slug validation ──────────────────────────────────────────────────────────

@pytest.mark.parametrize(
    "bad_slug",
    [
        "ab",            # too short (< 3 chars including anchors)
        "-starts-dash",  # starts with hyphen
        "ends-dash-",    # ends with hyphen
        "has spaces",    # spaces not allowed
        "HAS_UPPER",     # uppercase not allowed
        "a" * 33,        # too long
    ],
)
async def test_invalid_slug_raises(use_case, bad_slug):
    cmd = BootstrapAcademyCommand(
        name="Bad", slug=bad_slug, admin_email="a@b.com"
    )
    with pytest.raises(InvalidSlugError):
        await use_case.execute(cmd)
