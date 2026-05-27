"""Unit tests for COU-37: preview CORS regex must be gated to non-production.

Verifies that _PREVIEW_ORIGIN_REGEX in app.main is:
  - None  when APP_ENV is "production" or "prod"
  - set   when APP_ENV is anything else (staging, dev, empty)
"""
from __future__ import annotations

import importlib
import os
import sys

import pytest


def _reload_main(app_env: str) -> object:
    """Set APP_ENV and force-reload app.main to re-evaluate the module-level constant."""
    os.environ["APP_ENV"] = app_env
    # Remove cached module so the constant is re-evaluated with new env
    sys.modules.pop("app.main", None)
    import app.main as m  # noqa: PLC0415
    return m


@pytest.fixture(autouse=True)
def _restore_app_env():
    original = os.environ.get("APP_ENV")
    yield
    if original is None:
        os.environ.pop("APP_ENV", None)
    else:
        os.environ["APP_ENV"] = original
    sys.modules.pop("app.main", None)


def test_preview_regex_is_none_in_production():
    m = _reload_main("production")
    assert m._PREVIEW_ORIGIN_REGEX is None


def test_preview_regex_is_none_for_prod_alias():
    m = _reload_main("prod")
    assert m._PREVIEW_ORIGIN_REGEX is None


def test_preview_regex_is_none_case_insensitive():
    m = _reload_main("PRODUCTION")
    assert m._PREVIEW_ORIGIN_REGEX is None


def test_preview_regex_active_in_staging():
    m = _reload_main("staging")
    assert m._PREVIEW_ORIGIN_REGEX is not None
    assert "preview.emergentagent.com" in m._PREVIEW_ORIGIN_REGEX


def test_preview_regex_active_when_env_unset():
    os.environ.pop("APP_ENV", None)
    sys.modules.pop("app.main", None)
    import app.main as m  # noqa: PLC0415
    assert m._PREVIEW_ORIGIN_REGEX is not None
