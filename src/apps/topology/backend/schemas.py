import ipaddress
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator


class Schema(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Credentials(Schema):
    username: str = Field(min_length=1, max_length=128)
    password: SecretStr = Field(min_length=1, max_length=1024)


class Discovery(Schema):
    request_id: str = Field(min_length=1, max_length=100)
    network_id: str | None = None
    name: str = Field(default="网络拓扑", min_length=1, max_length=128)
    seeds: list[str] = Field(min_length=1, max_length=2000)
    allowed_cidrs: list[str] = Field(min_length=1, max_length=64)
    port: int = Field(default=22, ge=1, le=65535)
    # A manual choice applies only to seeds; every discovered neighbor starts at auto.
    profile_id: Literal["auto", "comware-lldp-v1", "nxos-lldp-v1"] = "auto"
    max_depth: int = Field(default=8, ge=0, le=16)
    max_targets: int = Field(default=200, ge=1, le=5000)
    # NETCONF first for the tables netconf-api publishes ("prefer"), never ("off"), or
    # as well as the CLI, compared fact by fact ("compare").
    netconf: Literal["prefer", "off", "compare"] = "prefer"
    # A temporary login for this run only, never saved; empty uses the default login.
    credentials: Credentials | None = None

    @field_validator("seeds")
    @classmethod
    def addresses(cls, values):
        return list(dict.fromkeys(str(ipaddress.ip_address(value)) for value in values))

    @field_validator("allowed_cidrs")
    @classmethod
    def networks(cls, values):
        return [str(ipaddress.ip_network(value, strict=True)) for value in values]


class Resolve(Schema):
    request_id: str = Field(min_length=1, max_length=100)
    version: int = Field(ge=1)
    action: Literal["retry", "skip"]
    credentials: Credentials | None = None
    profile_id: Literal["auto", "comware-lldp-v1", "nxos-lldp-v1"] | None = None


class BatchResolve(Schema):
    request_id: str = Field(min_length=1, max_length=100)
    action: Literal["retry", "skip"]
    target_ids: list[str] | None = Field(default=None, max_length=1000)
    reason: str | None = Field(default=None, max_length=128)
    credentials: Credentials | None = None
    profile_id: Literal["auto", "comware-lldp-v1", "nxos-lldp-v1"] | None = None


class Capture(Schema):
    address: str
    observed_at: str
    outputs: dict[str, str]
    complete: bool = True

    @field_validator("address")
    @classmethod
    def address_valid(cls, value):
        return str(ipaddress.ip_address(value))

    @field_validator("observed_at")
    @classmethod
    def time_valid(cls, value):
        from datetime import datetime

        parsed = datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            raise ValueError("观测时间必须包含时区")
        return parsed.isoformat()


class Import(Schema):
    request_id: str = Field(min_length=1, max_length=100)
    network_id: str | None = None
    name: str = Field(default="离线拓扑", max_length=128)
    profile_id: Literal["comware-lldp-v1", "nxos-lldp-v1"]
    captures: list[Capture] = Field(min_length=1, max_length=2000)


MANUAL_ROLES = Literal[
    "waf",
    "lb",
    "ips",
    "firewall",
    "proxy",
    "bastion",
    "appliance",
    "router",
    "switch",
    "other",
]
MANUAL_ACCESS_MODES = Literal["web_only", "no_collection", "opaque"]
MANUAL_DEPLOY_MODES = Literal["attached", "inline"]


def _optional_ip(value: str | None) -> str | None:
    if value is None:
        return None
    text = value.strip()
    if not text:
        return None
    return str(ipaddress.ip_address(text))


class ManualConnection(Schema):
    local_port: str = Field(default="eth0", min_length=1, max_length=64)
    peer_address: str = Field(min_length=1, max_length=64)
    peer_port: str | None = Field(default=None, max_length=64)
    vlan: int | None = Field(default=None, ge=1, le=4094)

    @field_validator("peer_address")
    @classmethod
    def valid_peer_ip(cls, value: str) -> str:
        return str(ipaddress.ip_address(value.strip()))

    @field_validator("peer_port")
    @classmethod
    def clean_peer_port(cls, value: str | None) -> str | None:
        if value is None:
            return None
        text = value.strip()
        return text or None


class ManualVip(Schema):
    vip: str = Field(min_length=1, max_length=64)
    protocol: Literal["tcp", "udp", "any", "http", "https"] = "tcp"
    port: int | None = Field(default=None, ge=1, le=65535)
    backends: list[str] = Field(default_factory=list, max_length=64)
    note: str | None = Field(default=None, max_length=200)

    @field_validator("vip")
    @classmethod
    def valid_vip(cls, value: str) -> str:
        return str(ipaddress.ip_address(value.strip()))

    @field_validator("backends")
    @classmethod
    def valid_backends(cls, values: list[str]) -> list[str]:
        return list(
            dict.fromkeys(str(ipaddress.ip_address(v.strip())) for v in values if v.strip())
        )


class ManualNodeCreate(Schema):
    name: str = Field(min_length=1, max_length=128)
    role: MANUAL_ROLES = "waf"
    vendor: str | None = Field(default=None, max_length=64)
    model: str | None = Field(default=None, max_length=64)
    access_mode: MANUAL_ACCESS_MODES = "web_only"
    deploy_mode: MANUAL_DEPLOY_MODES = "attached"
    management_ip: str | None = Field(default=None, max_length=64)
    mgmt_url: str | None = Field(default=None, max_length=256)
    addresses: list[str] = Field(default_factory=list, max_length=64)
    vips: list[ManualVip] = Field(default_factory=list, max_length=64)
    connections: list[ManualConnection] = Field(default_factory=list, max_length=16)
    notes: str | None = Field(default=None, max_length=2000)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("设备名称不能为空")
        return text

    @field_validator("management_ip")
    @classmethod
    def valid_mgmt_ip(cls, value: str | None) -> str | None:
        return _optional_ip(value)

    @field_validator("addresses")
    @classmethod
    def valid_addresses(cls, values: list[str]) -> list[str]:
        return list(
            dict.fromkeys(str(ipaddress.ip_address(v.strip())) for v in values if v.strip())
        )

    @field_validator("mgmt_url")
    @classmethod
    def valid_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        text = value.strip()
        if not text:
            return None
        if not (text.startswith("http://") or text.startswith("https://")):
            raise ValueError("Web 管理地址需以 http:// 或 https:// 开头")
        return text


class ManualNodeUpdate(ManualNodeCreate):
    pass
