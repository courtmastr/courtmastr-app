"""TenantResolverMiddleware — resolves the current tenant from each incoming request.

Resolution order (first match wins):
  1. Subdomain  — {slug}.courtmastr.com  (reserved subdomains are skipped)
  2. Custom domain — full host matches an academy's custom_domain field
  3. Approved header — X-Academy-Slug (only when ALLOW_SLUG_HEADER=true in settings)

Result:
  request.state.tenant = TenantContext  (or None for unresolvable hosts)

Tenant-gated routes should declare `require_tenant` as a FastAPI dependency.
"""
from __future__ import annotations

import logging
from typing import Callable, Optional

from fastapi import HTTPException, Request
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import Response

from ...domain.membership.models import Academy
from ...domain.shared.tenant import TenantContext

logger = logging.getLogger(__name__)

_RESERVED_SUBDOMAINS = frozenset(
    {"www", "api", "admin", "app", "static", "assets", "mail", "help", "status"}
)
_SLUG_HEADER = "X-Academy-Slug"


class TenantResolverMiddleware(BaseHTTPMiddleware):
    """Starlette/FastAPI middleware that populates request.state.tenant."""

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        settings = request.app.state.settings
        membership_repo = request.app.state.membership_repo

        tenant = await _resolve(request, settings, membership_repo)
        request.state.tenant = tenant

        if tenant:
            logger.debug(
                "tenant_resolved",
                extra={
                    "tenant_id": tenant.academy_id,
                    "slug": tenant.slug,
                    "path": request.url.path,
                },
            )

        return await call_next(request)


async def _resolve(request: Request, settings, repo) -> Optional[TenantContext]:
    host = request.headers.get("host", "").lower().split(":")[0]
    base = settings.base_domain

    # 1. Subdomain
    if host.endswith(f".{base}"):
        subdomain = host[: -(len(base) + 1)]
        if subdomain and subdomain not in _RESERVED_SUBDOMAINS:
            return await _by_slug(subdomain, repo)

    # 2. Custom domain (host is not the base domain itself)
    if host and host != base and host != f"www.{base}":
        tenant = await _by_custom_domain(host, repo)
        if tenant:
            return tenant

    # 3. Approved header (opt-in flag)
    if settings.allow_slug_header:
        slug = request.headers.get(_SLUG_HEADER, "").strip()
        if slug:
            return await _by_slug(slug, repo)

    return None


async def _by_slug(slug: str, repo) -> Optional[TenantContext]:
    academy = await repo.find_by_slug(slug)
    return _to_tenant(academy) if academy else None


async def _by_custom_domain(domain: str, repo) -> Optional[TenantContext]:
    academy = await repo.find_by_custom_domain(domain)
    return _to_tenant(academy) if academy else None


def _to_tenant(academy: Academy) -> TenantContext:
    return TenantContext(
        academy_id=academy.id,
        slug=academy.slug,
        plan=academy.plan.value,
        status=academy.status.value,
    )


# ── FastAPI dependency ──────────────────────────────────────────────────────

def require_tenant(request: Request) -> TenantContext:
    """FastAPI dependency that enforces tenant resolution.

    Usage:
        @router.get("/dashboard")
        async def dashboard(tenant: TenantContext = Depends(require_tenant)):
            ...

    Raises HTTP 422 when no tenant could be resolved from the request host.
    """
    tenant: Optional[TenantContext] = getattr(request.state, "tenant", None)
    if tenant is None:
        raise HTTPException(
            status_code=422,
            detail="Could not resolve academy tenant from host or headers.",
        )
    return tenant
