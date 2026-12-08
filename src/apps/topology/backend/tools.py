from pydantic import BaseModel, ConfigDict, Field

from src.platform.tools.registry import Tool

from . import service

# Internal identifiers a model does not reason with; a path answer for an assistant must
# fit its evidence budget, so they are left out of what the tool returns (the API keeps them).
INTERNAL = frozenset({"node_id", "collected", "platform", "evidence_id", "observed_at", "link_id"})
DEVICE = ("name", "address", "platform", "collected", "vendor", "model", "software_version")


def _devices(value, found):
    """Every device a topology answer names, once, in order of appearance."""
    if isinstance(value, dict):
        if value.get("address") and "collected" in value and "node_id" in value:
            found.setdefault(value["address"], {key: value.get(key) for key in DEVICE})
        for item in value.values():
            _devices(item, found)
    elif isinstance(value, list):
        for item in value:
            _devices(item, found)
    return found


def _path_view(results):
    """Each network's path answer in its model view, with the devices it names listed once
    (name, address, platform, collected): the hops name them as "name (address)", and the
    assistant scopes its device logins by this list."""
    return [
        {**_model_view(result), "devices": list(_devices(result, {}).values())}
        for result in results
    ]


def _model_view(value):
    """A path answer as a model reads it: a device as "name (address)", only the interface
    states that are not plainly up, no internal identifiers. Nothing else is dropped."""
    if isinstance(value, list):
        return [_model_view(item) for item in value]
    if not isinstance(value, dict):
        return value
    view = {}
    for key, item in value.items():
        if key in INTERNAL:
            continue
        if key == "device" and isinstance(item, dict) and "name" in item:
            view[key] = f"{item['name']} ({item['address']})" if item.get("address") else item["name"]
        elif key == "interface_states" and isinstance(item, dict):
            unusual = {
                role: _model_view(state)
                for role, state in item.items()
                if state.get("oper_status") != "up" or state.get("admin_status")
            }
            if unusual:
                view[key] = unusual
        else:
            view[key] = _model_view(item)
    return view


class Read(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_id: str


class Locate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(min_length=1, max_length=64, description="IP 地址或 MAC 地址")


class Trace(BaseModel):
    model_config = ConfigDict(extra="forbid")
    src: str = Field(min_length=1, max_length=64, description="源 IP 地址")
    dst: str = Field(min_length=1, max_length=64, description="目的 IP 地址")
    src_vrf: str | None = Field(
        default=None,
        min_length=1,
        max_length=64,
        description=(
            "源所在的网络实例（VRF，在其第一跳设备上的本地名称）；地址在多个 VPN 中重复时指定"
        ),
    )
    dst_vrf: str | None = Field(
        default=None,
        min_length=1,
        max_length=64,
        description="目的所在的网络实例（VRF，在其第一跳设备上的本地名称），用于反方向",
    )
    protocol: str | None = Field(
        default=None,
        min_length=1,
        max_length=8,
        description="协议：tcp、udp、icmp 或协议号；不填时 ACL 中看协议的规则判断不了",
    )
    src_port: int | None = Field(
        default=None, ge=1, le=65535, description="源端口（仅 TCP/UDP）；不填时看源端口的规则判断不了"
    )
    dst_port: int | None = Field(
        default=None, ge=1, le=65535, description="目的端口（仅 TCP/UDP），如 80、443"
    )


class Services(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Evidence(BaseModel):
    model_config = ConfigDict(extra="forbid")
    observation_id: str
    section: str | None = Field(
        default="index",
        max_length=128,
        description="切片名：填 'index' 先看可用段落目录与大小，再按段落名（如 outputs.route）精准读取，避免超长截断",
    )
    max_chars: int | None = Field(
        default=16000,
        ge=100,
        le=200000,
        description="单次返回的最大字符数，默认 16000",
    )


class DeviceTables(BaseModel):
    model_config = ConfigDict(extra="forbid")
    address: str = Field(min_length=1, max_length=64, description="设备管理 IP 地址")
    table: str = Field(
        default="summary",
        max_length=32,
        description=(
            "表名：先传 summary 看各表条目计数，再按需查 routes / interfaces / ip / arp / mac / "
            "lldp / vlan / acl_rules / acl_bindings / nat_rules / nat_bindings / security_zones / "
            "security_policies / pbr_bindings / pbr_rules"
        ),
    )
    q: str | None = Field(
        default=None,
        max_length=128,
        description="关键词过滤（如前缀 10.1.20.、接口名、协议、规则名）；大表必传以精准筛选",
    )
    offset: int = Field(default=0, ge=0, description="分页偏移量")
    limit: int = Field(default=30, ge=1, le=80, description="单次返回条数（1-80）")


class CompareSnapshots(BaseModel):
    model_config = ConfigDict(extra="forbid")
    before_snapshot_id: str | None = Field(
        default=None,
        max_length=64,
        description="历史对比快照 ID；留空时自动将最新快照与上一次历史快照对比",
    )


TOOLS = [
    Tool(
        "locate",
        "端点定位：在活跃拓扑（用户在网络拓扑 App 中设为活跃的那个网络）的当前快照中"
        "查询 IP 或 MAC 的设备身份候选、观察端口和 VLAN；"
        "端口观察不等于物理直连，同一地址跨设备/本地网络实例或 MAC 跨 VLAN 有冲突时保留候选，"
        "以及该网段在路由器上的三层接口（router_interfaces）；VRRP 虚拟地址返回各成员的主备状态；"
        "终端自己配置的网关、掩码看不到，"
        "不能当作已证实；不在已采网络里的 IP（如互联网地址）返回 external 和 exits："
        "已采设备发往它的出口设备、出接口、下一跳和命中的路由，出口之外看不到；"
        "若匹配用户在拓扑中人工登记的非采集设备（如仅 Web 管理的 WAF、负载均衡、IPS，或其 VIP/后端服务），"
        "会附带 manual_nodes / behind_manual_services（含 Web 管理地址与备注，标明 basis=manual_declaration，不等于设备实采证据）；"
        "附依据与观测时间；只读，不登录设备，查不到即返回空，不代表终端不存在",
        Locate,
        lambda user, body: service.locate_current(user.user_id, body.query),
        evidence=True,
        label="定位网络终端",
    ),
    Tool(
        "trace_path",
        "候选转发路径推导：在活跃拓扑的当前快照中，用本地网络实例、路由、邻接、接口状态及已采到的二层 VLAN、MPLS/VXLAN、NAT、IPv4 ACL 和防火墙域间安全策略，推导 src→dst 与 dst→src 的候选跳点、入/出接口与命中规则（附采集时间）。"
        "多 VPN 复用地址时用 src_vrf/dst_vrf 指定实例；规则看协议/端口时需填 protocol/src_port/dst_port，否则返回 undetermined。"
        "complete 仅表示快照推导证据齐备，不等于数据面实测成功；缺邻接、缺表项、策略路由、地址池 NAT 或人工串接设备会标 partial 并列出具体缺口（详细状态码判读见 network-diagnosis 技能）。"
        "只读，不登录设备。",
        Trace,
        lambda user, body: _path_view(
            service.trace_current(
                user.user_id,
                body.src,
                body.dst,
                body.src_vrf,
                body.dst_vrf,
                flow={
                    "protocol": body.protocol,
                    "src_port": body.src_port,
                    "dst_port": body.dst_port,
                },
            )
        ),
        evidence=True,
        label="计算网络路径",
    ),
    Tool(
        "vpn_services",
        "VPN 服务视图：从活跃拓扑的当前快照读出三层 VPN（RFC 9182 L3NM）与 EVPN 二层服务"
        "（RFC 9291 L2NM）。导出同一 RT 的设备本地实例（VRF/EVI）归为一个服务；"
        "只靠导入关联的（共享服务泄漏、hub-spoke）是不同服务，在 relations 中列出谁导入了谁的 RT。"
        "每个成员给出设备、本地实例名、RD/RT、接入接口及其地址和状态；"
        "承载（LDP、VXLAN）只在所有成员都有证据时给出，未证明的写入 gaps。"
        "这是由设备配置和状态推出的网络层服务，不是客户订单或服务合同；"
        "vpn-id 由平台按最小导出 RT 分配；只读，不登录设备。",
        Services,
        lambda user, body: service.services_current(user.user_id),
        evidence=True,
        label="查询 VPN 服务视图",
    ),
    Tool(
        "device_tables",
        "查询活跃拓扑最新快照中某台设备的结构化表（路由/接口/ARP/MAC/VLAN/LLDP/ACL/NAT/安全策略等），"
        "支持按关键词 q 过滤与分页，适合大型网络上万条路由/ARP 表的快速离线检索而不必上设备刷整表。"
        "建议先传 table='summary' 查看各表规模，再用 q 精确过滤；只读快照，不登录设备。",
        DeviceTables,
        lambda user, body: service.device_tables_current(
            user.user_id,
            body.address,
            table=body.table,
            q=body.q,
            offset=body.offset,
            limit=body.limit,
        ),
        evidence=True,
        label="查询设备结构化表",
    ),
    Tool(
        "compare_snapshots",
        "对比活跃拓扑最新快照与历史快照（默认前一次）之间的全网节点、链路及每台设备路由/接口/策略变化，"
        "用于快速定位“上次拓扑采集至今网络变了什么”；只读快照，不登录设备。",
        CompareSnapshots,
        lambda user, body: service.compare_latest(
            user.user_id, before_snapshot_id=body.before_snapshot_id
        ),
        evidence=True,
        label="对比拓扑快照变更",
    ),
    Tool(
        "read_run",
        "查询本人拓扑任务、带时间和候选身份标记的观测图；不是仿真或实时状态",
        Read,
        lambda user, body: service.read(user.user_id, body.run_id),
        evidence=True,
        label="查询拓扑采集任务",
    ),
    Tool(
        "read_evidence",
        "查询本人拓扑观测的原始命令/NETCONF 证据；默认先返回段落索引（section='index'），再按段落名切片读取",
        Evidence,
        lambda user, body: service.evidence(
            user.user_id, body.observation_id, section=body.section, max_chars=body.max_chars
        ),
        evidence=True,
        label="阅读拓扑采集证据",
    ),
]
