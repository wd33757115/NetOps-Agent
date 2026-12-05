"""Explicit inventory/CSV device identity resolution (no CLI text guessing)."""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .policy import ParserPolicy


@dataclass(frozen=True)
class DeviceIdentity:
    vendor: str | None
    model: str | None
    family: str | None
    confidence: float
    evidence_command: str | None = None
    evidence_text: str | None = None
    source: str = "unresolved"

    @property
    def detected(self) -> bool:
        return bool(self.vendor and self.model)

    @property
    def status(self) -> str:
        if not self.detected:
            return "unknown"
        return "known" if self.confidence >= 0.8 else "low_confidence"


class DeviceIdentityResolver:
    def __init__(self, *, repository=None, policy=None):
        if repository is None:
            from .runtime_repository import ParserRuntimeRepository

            repository = ParserRuntimeRepository()
        self.repository = repository
        self.policy = policy

    @staticmethod
    def _normalize_model(model: str) -> str:
        value = model.strip().strip(",")
        if re.fullmatch(r"C(?:9364C|93180YC-FX)", value, re.IGNORECASE):
            value = f"N9K-{value.upper()}"
        return value.upper()

    def family_for(self, vendor: str, model: str) -> str | None:
        profile = self.repository.find_device_profile(vendor, model)
        if profile:
            return profile.get("family")
        upper = model.upper()
        if vendor.lower() == "huawei":
            return "VRP"
        if vendor.lower() == "h3c" and re.match(r"^(S|MSR)", upper):
            return "Comware7"
        if vendor.lower() == "cisco":
            if upper.startswith("N9K-"):
                return "NXOS9K"
            if upper.startswith("WS-C2960"):
                return "IOS-C2960"
            if upper.startswith("ISR"):
                return "IOS-XE-ISR"
        return None

    def resolve(
        self,
        *,
        blocks: Iterable[Any] = (),
        path: str | Path | None = None,
        vendor: str | None = None,
        model: str | None = None,
    ) -> DeviceIdentity:
        del blocks  # Identity is authoritative from inventory or offline CSV mapping only.
        clean_vendor = str(vendor or "").strip()
        clean_model = str(model or "").strip()
        if clean_vendor and clean_model:
            normalized = self._normalize_model(clean_model)
            return DeviceIdentity(
                vendor=clean_vendor,
                model=normalized,
                family=self.family_for(clean_vendor, normalized),
                confidence=1.0,
                evidence_text="explicit parameters",
                source="explicit",
            )

        return DeviceIdentity(
            vendor=clean_vendor or None,
            model=self._normalize_model(clean_model) if clean_model else None,
            family=None,
            confidence=0.0,
            evidence_text=Path(path).name if path else None,
        )
