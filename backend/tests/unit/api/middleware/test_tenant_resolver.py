"""Unit tests for TenantResolverMiddleware.

Uses FastAPI TestClient (sync httpx) — no MongoDB required.
The middleware reads app.state.membership_repo and app.state.settings,
so we wire fakes onto app.state directly.
"""
from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.api.middleware.tenant_resolver import TenantResolverMiddleware, require_tenant
from app.domain.membership.models import Academy, AcademyPlan, AcademyStatus
from app.settings import Settings


def _academy(slug: str, custom_domain: str | None = None) -> Academy:
    now = datetime.now(timezone.utc)
    return Academy(
        id="acad-test-id",
        slug=slug,
        name="Test Academy",
        admin_email="admin@test.com",
        plan=AcademyPlan.TRIAL,
        status=AcademyStatus.ACTIVE,
        custom_domain=custom_domain,
        created_at=now,
        updated_at=now,
    )


def _make_app(repo, *, allow_slug_header: bool = False) -> FastAPI:
    """Build a minimal FastAPI app with the middleware and a probe route."""
    settings = Settings(
        mongo_dsn="mongodb://localhost:27017",
        mongo_db="test",
        base_domain="courtmastr.com",
        allow_slug_header=allow_slug_header,
    )

    app = FastAPI()
    app.state.settings = settings
    app.state.membership_repo = repo

    @app.get("/probe")
    async def probe(request: Request):
        tenant = getattr(request.state, "tenant", None)
        return {"tenant": tenant.slug if tenant else None}

    @app.get("/gated")
    async def gated(request: Request):
        t = require_tenant(request)
        return {"tenant": t.slug}

    app.add_middleware(TenantResolverMiddleware)
    return app


@pytest.fixture
def repo():
    r = AsyncMock()
    r.find_by_slug.return_value = None
    r.find_by_custom_domain.return_value = None
    return r


# ── subdomain resolution ─────────────────────────────────────────────────────

def test_subdomain_resolves_to_tenant(repo):
    repo.find_by_slug.return_value = _academy("falcon-badminton")
    client = TestClient(_make_app(repo), base_url="http://falcon-badminton.courtmastr.com")
    assert client.get("/probe").json() == {"tenant": "falcon-badminton"}
    repo.find_by_slug.assert_called_once_with("falcon-badminton")


def test_base_domain_has_no_tenant(repo):
    client = TestClient(_make_app(repo), base_url="http://courtmastr.com")
    assert client.get("/probe").json() == {"tenant": None}
    repo.find_by_slug.assert_not_called()


def test_www_subdomain_has_no_tenant(repo):
    client = TestClient(_make_app(repo), base_url="http://www.courtmastr.com")
    assert client.get("/probe").json() == {"tenant": None}
    repo.find_by_slug.assert_not_called()


def test_reserved_api_subdomain_not_resolved(repo):
    client = TestClient(_make_app(repo), base_url="http://api.courtmastr.com")
    assert client.get("/probe").json() == {"tenant": None}
    repo.find_by_slug.assert_not_called()


# ── custom domain resolution ─────────────────────────────────────────────────

def test_custom_domain_resolves_to_tenant(repo):
    repo.find_by_custom_domain.return_value = _academy(
        "falcon-badminton", "manage.falconbadminton.com"
    )
    client = TestClient(_make_app(repo), base_url="http://manage.falconbadminton.com")
    assert client.get("/probe").json() == {"tenant": "falcon-badminton"}


def test_unknown_custom_domain_has_no_tenant(repo):
    client = TestClient(_make_app(repo), base_url="http://unknown.example.com")
    assert client.get("/probe").json() == {"tenant": None}


# ── header resolution ────────────────────────────────────────────────────────

def test_slug_header_disabled_by_default(repo):
    repo.find_by_slug.return_value = _academy("my-academy")
    client = TestClient(_make_app(repo, allow_slug_header=False), base_url="http://courtmastr.com")
    resp = client.get("/probe", headers={"X-Academy-Slug": "my-academy"})
    # Header not trusted → no tenant
    assert resp.json() == {"tenant": None}


def test_slug_header_resolves_when_enabled(repo):
    repo.find_by_slug.return_value = _academy("my-academy")
    client = TestClient(_make_app(repo, allow_slug_header=True), base_url="http://courtmastr.com")
    resp = client.get("/probe", headers={"X-Academy-Slug": "my-academy"})
    assert resp.json() == {"tenant": "my-academy"}


# ── require_tenant dependency ────────────────────────────────────────────────

def test_gated_route_returns_422_without_tenant(repo):
    client = TestClient(_make_app(repo), base_url="http://courtmastr.com", raise_server_exceptions=False)
    resp = client.get("/gated")
    assert resp.status_code == 422


def test_gated_route_succeeds_with_resolved_tenant(repo):
    repo.find_by_slug.return_value = _academy("good-academy")
    client = TestClient(_make_app(repo), base_url="http://good-academy.courtmastr.com")
    resp = client.get("/gated")
    assert resp.status_code == 200
    assert resp.json() == {"tenant": "good-academy"}
