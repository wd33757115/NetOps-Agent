"""Parse IP -> (vendor, model) CSV tables uploaded alongside offline patrol logs."""

from __future__ import annotations

import csv
import io
import ipaddress
from pathlib import Path
from typing import Any, Iterable

IP_HEADER_ALIASES = frozenset(
    {
        "ip",
        "ip_address",
        "ipaddress",
        "management_ip",
        "mgmt_ip",
        "management_address",
        "管理ip",
        "管理地址",
        "设备ip",
        "ip地址",
    }
)
VENDOR_HEADER_ALIASES = frozenset(
    {
        "vendor",
        "manufacturer",
        "厂商",
        "设备厂商",
    }
)
MODEL_HEADER_ALIASES = frozenset(
    {
        "model",
        "device_model",
        "型号",
        "设备型号",
    }
)


def _decode_csv_bytes(raw: bytes) -> str:
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _normalize_header(value: Any) -> str:
    return "".join(str(value or "").strip().lower().split())


def _match_header_role(header: str) -> str | None:
    key = _normalize_header(header)
    if key in IP_HEADER_ALIASES:
        return "ip"
    if key in VENDOR_HEADER_ALIASES:
        return "vendor"
    if key in MODEL_HEADER_ALIASES:
        return "model"
    return None


def parse_identity_csv_text(
    text: str,
    *,
    source_name: str = "devices.csv",
) -> dict[str, Any]:
    """Parse one IP-vendor-model CSV payload into a normalized mapping and error list."""
    mapping: dict[str, tuple[str, str]] = {}
    errors: list[dict[str, Any]] = []
    cleaned = text.lstrip("\ufeff")
    reader = csv.reader(io.StringIO(cleaned))
    header_row = next(reader, None)
    if not header_row:
        return {
            "mapping": {},
            "errors": [
                {
                    "code": "identity_csv_invalid",
                    "file": source_name,
                    "message": f"映射表 {source_name} 为空，需包含 管理IP、厂商、型号 列",
                }
            ],
            "row_count": 0,
        }

    role_indexes: dict[str, int] = {}
    for index, cell in enumerate(header_row):
        role = _match_header_role(cell)
        if role and role not in role_indexes:
            role_indexes[role] = index

    missing = [
        label
        for role, label in (("ip", "管理IP/ip"), ("vendor", "厂商/vendor"), ("model", "型号/model"))
        if role not in role_indexes
    ]
    if missing:
        return {
            "mapping": {},
            "errors": [
                {
                    "code": "identity_csv_invalid",
                    "file": source_name,
                    "message": f"映射表 {source_name} 缺少必填列：{', '.join(missing)}",
                }
            ],
            "row_count": 0,
        }

    row_count = 0
    for row_number, row in enumerate(reader, start=2):
        if not any(str(cell or "").strip() for cell in row):
            continue
        row_count += 1
        ip_raw = str(row[role_indexes["ip"]] if role_indexes["ip"] < len(row) else "").strip()
        vendor_raw = str(
            row[role_indexes["vendor"]] if role_indexes["vendor"] < len(row) else ""
        ).strip()
        model_raw = str(
            row[role_indexes["model"]] if role_indexes["model"] < len(row) else ""
        ).strip()

        if not ip_raw:
            errors.append(
                {
                    "code": "identity_csv_invalid",
                    "file": source_name,
                    "row": row_number,
                    "message": f"映射表 {source_name} 第 {row_number} 行管理 IP 为空",
                }
            )
            continue
        try:
            normalized_ip = str(ipaddress.IPv4Address(ip_raw))
        except ValueError:
            errors.append(
                {
                    "code": "identity_csv_invalid",
                    "file": source_name,
                    "row": row_number,
                    "message": f"映射表 {source_name} 第 {row_number} 行管理 IP 格式无效：{ip_raw}",
                }
            )
            continue
        if not vendor_raw or not model_raw:
            errors.append(
                {
                    "code": "identity_csv_invalid",
                    "file": source_name,
                    "row": row_number,
                    "message": (
                        f"映射表 {source_name} 第 {row_number} 行（{normalized_ip}）缺少厂商或型号"
                    ),
                }
            )
            continue
        previous = mapping.get(normalized_ip)
        if previous and previous != (vendor_raw, model_raw):
            errors.append(
                {
                    "code": "identity_csv_invalid",
                    "file": source_name,
                    "row": row_number,
                    "message": (
                        f"映射表 {source_name} 第 {row_number} 行 IP {normalized_ip} 存在冲突定义："
                        f"{previous[0]}/{previous[1]} 与 {vendor_raw}/{model_raw}"
                    ),
                }
            )
            continue
        mapping[normalized_ip] = (vendor_raw, model_raw)

    return {"mapping": mapping, "errors": errors, "row_count": row_count}


def load_identity_csv_files(paths: Iterable[Path]) -> dict[str, Any]:
    """Load and merge one or more IP-vendor-model CSV files."""
    merged: dict[str, tuple[str, str]] = {}
    errors: list[dict[str, Any]] = []
    files: list[str] = []
    for path in sorted(paths, key=lambda item: str(item)):
        files.append(path.name)
        parsed = parse_identity_csv_text(
            _decode_csv_bytes(path.read_bytes()),
            source_name=path.name,
        )
        errors.extend(parsed["errors"])
        for ip, pair in parsed["mapping"].items():
            previous = merged.get(ip)
            if previous and previous != pair:
                errors.append(
                    {
                        "code": "identity_csv_invalid",
                        "file": path.name,
                        "message": (
                            f"多份映射表中 IP {ip} 存在冲突定义："
                            f"{previous[0]}/{previous[1]} 与 {pair[0]}/{pair[1]}"
                        ),
                    }
                )
                continue
            merged[ip] = pair
    return {
        "mapping": merged,
        "errors": errors,
        "files": files,
        "mapped_count": len(merged),
    }


def load_identity_csv_from_directory(root: str | Path) -> dict[str, Any]:
    path = Path(root)
    if not path.is_dir():
        return {"mapping": {}, "errors": [], "files": [], "mapped_count": 0}
    csv_files = sorted(
        candidate
        for candidate in path.rglob("*")
        if candidate.is_file() and candidate.suffix.lower() == ".csv"
    )
    if not csv_files:
        return {"mapping": {}, "errors": [], "files": [], "mapped_count": 0}
    return load_identity_csv_files(csv_files)
