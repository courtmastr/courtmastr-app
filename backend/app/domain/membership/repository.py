"""IMembershipRepository — pure domain interface; no infra imports."""
from abc import ABC, abstractmethod
from typing import Optional

from .models import Academy


class IMembershipRepository(ABC):
    @abstractmethod
    async def save(self, academy: Academy) -> Academy: ...

    @abstractmethod
    async def find_by_id(self, academy_id: str) -> Optional[Academy]: ...

    @abstractmethod
    async def find_by_slug(self, slug: str) -> Optional[Academy]: ...

    @abstractmethod
    async def find_by_custom_domain(self, domain: str) -> Optional[Academy]: ...

    @abstractmethod
    async def exists_by_slug(self, slug: str) -> bool: ...
