"""Application settings — loaded once via lru_cache."""
from __future__ import annotations

from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # MongoDB
    mongo_dsn: str = "mongodb://localhost:27017"
    mongo_db: str = "courtmastr_v2"

    # Multi-tenant routing
    base_domain: str = "courtmastr.com"
    # When True, X-Academy-Slug header is trusted for tenant resolution.
    # Enable only in internal/BFF contexts; never expose to public internet.
    allow_slug_header: bool = False

    # Feature flag — set by Wave 1 (COU-13); defaults to False so this code
    # is safe to deploy before Wave 1 lands.
    v2_saas_mode: bool = False

    log_level: str = "INFO"

    # Deployment environment — gates security-sensitive CORS rules.
    # Set to "production" or "prod" in production deployments.
    app_env: str = ""


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
