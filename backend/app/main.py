"""CourtMastr v2 FastAPI application.

Lifespan:
  1. Connect to MongoDB
  2. Instantiate MongoMembershipRepository + store on app.state
  3. Ensure all required indexes exist
  4. Register TenantResolverMiddleware

Integrates with Wave 1 (COU-13) via:
  - settings.v2_saas_mode  → gates /v2/docs exposure
  - app.state.membership_repo → consumed by tenant resolver and v2 route handlers
"""
from __future__ import annotations

import logging
import logging.config
from contextlib import asynccontextmanager
from typing import AsyncGenerator

from fastapi import FastAPI
from motor.motor_asyncio import AsyncIOMotorClient

from .api.middleware.tenant_resolver import TenantResolverMiddleware
from .infra.mongo.indexes import ensure_indexes
from .infra.mongo.membership_repository import MongoMembershipRepository
from .settings import get_settings

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    settings = get_settings()

    logging.basicConfig(level=settings.log_level)

    # Connect to MongoDB
    client: AsyncIOMotorClient = AsyncIOMotorClient(settings.mongo_dsn)
    db = client[settings.mongo_db]

    # Wire repositories into app.state (read by middleware + route handlers)
    app.state.settings = settings
    app.state.mongo_client = client
    app.state.db = db
    app.state.membership_repo = MongoMembershipRepository(db)

    # Bootstrap indexes (idempotent)
    await ensure_indexes(db)

    logger.info(
        "v2_backend_started",
        extra={"db": settings.mongo_db, "v2_saas_mode": settings.v2_saas_mode},
    )

    yield

    client.close()
    logger.info("v2_backend_stopped")


def create_app() -> FastAPI:
    settings = get_settings()

    app = FastAPI(
        title="CourtMastr v2 BFF",
        version="2.0.0",
        # Docs only exposed when SaaS mode is active (Wave 1 flag)
        docs_url="/v2/docs" if settings.v2_saas_mode else None,
        redoc_url="/v2/redoc" if settings.v2_saas_mode else None,
        lifespan=lifespan,
    )

    # Tenant resolution runs before every route handler.
    # Middleware reads app.state.membership_repo (populated in lifespan).
    app.add_middleware(TenantResolverMiddleware)

    return app


app = create_app()
