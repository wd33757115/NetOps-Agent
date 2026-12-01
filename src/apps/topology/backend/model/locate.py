"""Endpoint location: where does an IP or MAC attach, and which router serves its subnet.

Reuses the builder's attachment decision: a host's L2 link in the built tree is its
attachment. The link's other ends classify the answer:

- one device port: ``confirmed``;
- several observed ports, or a port learning other MACs: ``shared_segment``
  (shared attachment evidence, not proof of one broadcast domain or a hidden switch);
- a port on a device that was only advertised: ``behind_uncollected``;
- no attachment evidence: ``not_found``;
- an address or MAC of a collected device itself: ``device``.
- a VRRP virtual address: ``virtual_router``, every member with its RFC 8347 state.
- one IP answered by several MACs: ``conflict``, every MAC located.

A port is backed by the MAC table when a MAC row names it, otherwise it is inferred
from ARP (``basis``). Nothing is guessed: missing facts give ``not_found``.
"""

from __future__ import annotations

import ipaddress

from ..collectors.tiers.common import valid_mac
from .builder import L2T, NT, ST, _Topology

# A model once read the subnet's router interface as the host's own gateway and
# ruled out a misconfigured host on that "fact". Say plainly what is not seen.
HOST_SETTINGS_UNSEEN = (
    "router_interfaces 是该网段在路由器上的三层接口；终端自己配置的网关、掩码看不到，不能当作已证实"
)
VIRTUAL_ROUTER_NOTE = (
    "VRRP 虚拟地址（RFC 5798/8347）：由组内 state 为 master 的成员应答；"
    "各成员的 state 与 last_adv_source（主设备地址）取自采集时各自的 VRRP 状态"
)


def _query(value):
    value = value.strip()
    try:
        return "ip", str(ipaddress.ip_address(value))
    except ValueError:
        mac = valid_mac(value)
        if mac:
            return "mac", mac
    raise ValueError("请输入 IP 地址或 MAC 地址")


class _Locator:
    def __init__(self, devices, base, observed, *, prepared=False):
        self.devices, self.base, self.observed = devices, base, observed
        self.topo = _Topology(devices, base, prepared=prepared, include_ospf=False)
        tree, self.evidence = self.topo.build(l2_only=True)
        self.tree = tree
        networks = tree["ietf-network:networks"]["network"]
        self.l2 = next(n for n in networks if n["network-id"] == base + "l2")
        self.nodes = {n["node-id"]: n for n in self.l2["node"]}
        self.collected = {
            self.topo.device_node(chassis): key for key, chassis in self.topo.chassis.items()
        }
        # Pre-compiled read-only lookup indexes so cached locators answer queries in O(1)/O(<=33).
        self._vrrp_rows = []
        self._vrrp_by_ip = {}
        self._subnets = []
        subnet_buckets = {4: {}, 6: {}}
        self._arp_by_ip = {}
        self._arp_by_mac = {}
        self._mac_by_dev_mac_port = {}
        for key, facts in sorted(self.devices.items()):
            for rec in facts.get("vrrp", []):
                self._vrrp_rows.append((key, rec))
                for vip in rec.get("virtual_addresses", ()):
                    self._vrrp_by_ip.setdefault(vip, []).append((key, rec))
            for rec in facts.get("ip", []):
                network = ipaddress.ip_interface(f"{rec['address']}/{rec['prefix_len']}").network
                if network.prefixlen < network.max_prefixlen:
                    entry = (network, key, rec)
                    self._subnets.append(entry)
                    subnet_buckets[network.version].setdefault(network.prefixlen, {}).setdefault(
                        int(network.network_address), []
                    ).append(entry)
            for rec in facts.get("arp", []):
                row = {"device": key, **rec}
                if "ip" in rec:
                    self._arp_by_ip.setdefault(rec["ip"], []).append(row)
                if "mac" in rec:
                    self._arp_by_mac.setdefault(rec["mac"], []).append(row)
            mac_map = {}
            for rec in facts.get("mac", []):
                mac_map[(rec["mac"], rec["port"])] = rec.get("vlan_or_bd")
            self._mac_by_dev_mac_port[key] = mac_map
        self._subnet_trie = {}
        for version, max_bits in ((4, 32), (6, 128)):
            full = (1 << max_bits) - 1
            self._subnet_trie[version] = tuple(
                (full ^ ((1 << (max_bits - plen)) - 1), bucket)
                for plen, bucket in sorted(subnet_buckets[version].items(), reverse=True)
            )
        self._tp_names = {
            node_id: {
                tp["tp-id"]: tp.get(L2T + "l2-termination-point-attributes", {}).get(
                    "interface-name"
                )
                for tp in node.get(NT + "termination-point", [])
            }
            for node_id, node in self.nodes.items()
        }
        self._host_links = {}
        for link in self.l2.get(NT + "link", []):
            for tp in link[ST + "tp"]:
                self._host_links.setdefault((tp["node-ref"], tp["tp-ref"]), link)

    def device(self, node_id):
        node = self.nodes.get(node_id, {})
        name = node.get(L2T + "l2-node-attributes", {}).get("name") or node_id
        key = self.collected.get(node_id)
        item = {"node_id": node_id, "name": name, "address": key, "collected": key is not None}
        if key is not None:
            # The identified platform lets a diagnosis log in with the right command policy;
            # the vendor, model and software version let it write commands for this device.
            item["platform"] = self.devices[key].get("platform") or None
            item.update(chassis_identity(self.devices[key].get("platform_inventory")))
        if key in self.observed:
            item.update(self.observed[key])
        return item

    def vrrp(self):
        """VRRP instances (RFC 8347 state) on collected devices: [(device key, record)]."""
        return list(self._vrrp_rows)

    def virtual_router(self, ip):
        """Every collected member of the VRRP groups that hold this virtual address."""
        return [
            {
                **self.device(self.topo.device_node(self.topo.chassis[key])),
                "interface": rec["ifname"],
                "vrid": rec["vrid"],
                "state": rec["state"],
                "priority": rec.get("priority"),
                "last_adv_source": rec.get("last_adv_source"),
            }
            for key, rec in self._vrrp_by_ip.get(ip, ())
        ]

    def router_interfaces(self, ip):
        found = []
        address = ipaddress.ip_address(ip)
        addr_int = int(address)
        for mask, bucket in self._subnet_trie.get(address.version, ()):
            for network, key, rec in bucket.get(addr_int & mask, ()):
                found.append(
                    {
                        **self.device(self.topo.device_node(self.topo.chassis[key])),
                        "interface": rec["ifname"],
                        "interface_ip": rec["address"],
                        "subnet": str(network),
                        "vrf": rec.get("vrf", "default"),
                    }
                )
        return found

    def own(self, kind, value):
        """All matching device-local identities; an IP is not a global identity.

        RFC 8529 network-instance names are device-local. A MAC learned by ARP
        identifies an owner only when that observation establishes its adjacency.
        """
        if kind == "ip":
            candidates = self.topo.ip_candidates(value)
        else:
            if value in self.topo.ambiguous_macs:
                return []
            candidates = {
                candidate
                for row in self._arp_by_mac.get(value, ())
                if row.get("ip")
                for candidate in self.topo.neighbour_candidates(
                    row["device"], row.get("vrf", "default"), row["ip"], row["ifname"]
                )
            }
        return [
            {
                "status": "device",
                "device": self.device(self.topo.device_node(self.topo.chassis[key])),
                "interface": ifname,
                "vrf": vrf,
            }
            for key, ifname, vrf in sorted(candidates)
        ]

    def arp(self, ip=None, mac=None):
        if ip and not mac:
            return list(self._arp_by_ip.get(ip, ()))
        if mac and not ip:
            return list(self._arp_by_mac.get(mac, ()))
        rows = []
        for key, facts in sorted(self.devices.items()):
            for rec in facts.get("arp", []):
                if (ip and rec["ip"] == ip) or (mac and rec["mac"] == mac):
                    rows.append({"device": key, **rec})
        return rows

    def attachment(self, mac):
        host = self.topo.host_node(mac)
        nic = self.topo.nic_tp(mac)
        link = self._host_links.get((host, nic))
        if link is None:
            return None
        ports = []
        for end in link[ST + "tp"]:
            if end["node-ref"].startswith(self.base + "host:"):
                continue
            device = self.device(end["node-ref"])
            port = self._tp_names.get(end["node-ref"], {}).get(end["tp-ref"])
            basis, vlan = "arp", None
            mac_map = self._mac_by_dev_mac_port.get(device["address"], {})
            if (mac, port) in mac_map:
                basis, vlan = "mac", mac_map[(mac, port)]
            ports.append(
                {**device, "port": port, "tp_id": end["tp-ref"], "basis": basis, "vlan": vlan}
            )
        if any(not p["collected"] for p in ports):
            status = "behind_uncollected"
        elif (
            len(ports) == 1
            and len(link[ST + "tp"]) == 2
            and not any(
                row["port"] == ports[0]["port"] and row["mac"] != mac
                for row in self.devices[ports[0]["address"]].get("mac", [])
            )
        ):
            status = "confirmed"
        else:
            status = "shared_segment"
        ports.sort(key=lambda p: (not p["collected"], p["name"], p["port"]))
        return {
            "status": status,
            "host_node": host,
            "link_id": link["link-id"],
            "ports": ports,
            "inferred": not any(p["basis"] == "mac" for p in ports if p["collected"]),
            "evidence": self.evidence.get(link["link-id"], []),
        }


def chassis_identity(inventory):
    """The component that names the device itself (chassis/linecard-like, else the
    fullest row); fans, PSUs and transceivers name parts, not the device. Values
    stay None when the device named its components but did not populate state."""
    if not inventory:
        return {"vendor": None, "model": None, "software_version": None}

    def rank(row):
        return (
            any(
                word in (row.get("class") or "").upper()
                for word in ("CHASSIS", "LINECARD", "MODULE", "BACKPLANE")
            ),
            len(row),
        )

    best = max(inventory, key=rank)
    return {
        "vendor": best.get("mfg-name"),
        "model": best.get("model-name"),
        "software_version": best.get("software-rev"),
    }


def locate(devices, base, query, observed=None, *, locator=None):
    """devices: builder input keyed by collected address; observed: {address: evidence}.

    Returns the router interfaces in an IP's subnet and one location per MAC seen for it
    (normally one;
    several MACs for one IP are reported, never resolved by choosing one).
    """
    kind, value = _query(query)
    return answer(locator or _Locator(devices, base, observed or {}), kind, value)


def answer(locator, kind, value):
    """One query against an already built locator (path tracing asks twice)."""
    result = {"query": value, "kind": kind, "router_interfaces": [], "locations": []}
    own = locator.own(kind, value)
    if own:
        result["locations"].extend(own)
        if kind == "ip":
            # An address owned somewhere does not identify an ARP endpoint in an
            # unrelated device-local NI. Preserve observations we cannot associate.
            unassociated = {
                (row["device"], row.get("vrf", "default"), row["ifname"], row["mac"])
                for row in locator.arp(ip=value)
                if not locator.topo.ip_candidates(
                    value, device=row["device"], vrf=row.get("vrf", "default")
                )
                and not locator.topo.neighbour_candidates(
                    row["device"], row.get("vrf", "default"), value, row["ifname"]
                )
            }
            result["locations"].extend(
                {
                    "status": "not_found",
                    "ambiguity": "address_scope",
                    "ports": [],
                    "mac": mac,
                    "ips": [value],
                    "arp": [{"device": key, "vrf": vrf, "interface": ifname, "ip": value}],
                }
                for key, vrf, ifname, mac in sorted(unassociated)
            )
        result["status"] = "device" if len(result["locations"]) == 1 else "conflict"
        if result["status"] == "conflict":
            result["note"] = "地址匹配多个设备/本地网络实例；缺少作用域，不能选定其中一个。"
        return result
    if kind == "ip":
        members = locator.virtual_router(value)
        if members:
            # A gateway, not a host: each member's own VRRP state answers who holds it.
            result.update(
                status="virtual_router",
                members=members,
                router_interfaces=locator.router_interfaces(value),
                note=VIRTUAL_ROUTER_NOTE,
            )
            return result
        result["router_interfaces"] = locator.router_interfaces(value)
        # The network side only; what the host itself has configured is not observed.
        result["note"] = HOST_SETTINGS_UNSEEN
        rows = locator.arp(ip=value)
        macs = sorted({row["mac"] for row in rows})
    else:
        rows = locator.arp(mac=value)
        macs = [value]
    for mac in macs:
        if mac in locator.topo.ambiguous_macs:
            fdb = [
                {"device": key, **row}
                for key, facts in sorted(locator.devices.items())
                for row in facts.get("mac", [])
                if row["mac"] == mac
            ]
            vlans = {locator.topo.mac_vlan(row) for row in fdb} - {None}
            location = {
                "status": "conflict",
                "ports": [],
                "ambiguity": "vlan_scope" if len(vlans) > 1 else "attachment_scope",
                "note": "同一 MAC 出现在多个作用域或未证明相连的观察端口，不能合并为一个端点。",
                "fdb": fdb,
            }
        else:
            location = locator.attachment(mac) or {"status": "not_found", "ports": []}
        location["mac"] = mac
        location["ips"] = sorted({row["ip"] for row in locator.arp(mac=mac)})
        location["arp"] = [
            {
                "device": row["device"],
                "ip": row["ip"],
                "interface": row["ifname"],
                "vrf": row.get("vrf", "default"),
                **({"vlan": row["vlan"]} if "vlan" in row else {}),
            }
            for row in rows
            if row["mac"] == mac
        ]
        result["locations"].append(location)
    locations = result["locations"]
    # Several MACs for one IP is itself a finding; none is chosen as the answer.
    result["status"] = (
        "not_found"
        if not locations
        else locations[0]["status"]
        if len(locations) == 1
        else "conflict"
    )
    return result
