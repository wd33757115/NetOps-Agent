"""Zone-based firewall security policy evaluation for one traced flow.

Vendor-neutral and evidence-bound: rules are evaluated in the device's own order
against ingress/egress security zones, source/destination IPv4 prefixes and
protocol/port/ICMP service definitions. Any condition the mapping could not read
or a packet field the caller left open turns a potentially matching rule into
``undetermined`` rather than guessing permit or deny.
"""

from __future__ import annotations

import ipaddress

PROTOCOLS = {
    "icmp": 1,
    "igmp": 2,
    "tcp": 6,
    "udp": 17,
    "gre": 47,
    "esp": 50,
    "ah": 51,
    "icmpv6": 58,
    "ospf": 89,
    "vrrp": 112,
}

# Standard IANA/RFC well-known predefined service names commonly referenced by name.
WELL_KNOWN_SERVICES: dict[str, list[dict]] = {
    "any": [],
    "ip": [],
    "icmp": [{"protocol": 1}],
    "ping": [{"protocol": 1, "icmp": [8, 0]}, {"protocol": 1, "icmp": [0, 0]}],
    "tcp": [{"protocol": 6}],
    "udp": [{"protocol": 17}],
    "ospf": [{"protocol": 89}],
    "gre": [{"protocol": 47}],
    "esp": [{"protocol": 50}],
    "ftp": [{"protocol": 6, "dst_ports": [21, 21]}],
    "ssh": [{"protocol": 6, "dst_ports": [22, 22]}],
    "telnet": [{"protocol": 6, "dst_ports": [23, 23]}],
    "smtp": [{"protocol": 6, "dst_ports": [25, 25]}],
    "dns": [{"protocol": 17, "dst_ports": [53, 53]}, {"protocol": 6, "dst_ports": [53, 53]}],
    "http": [{"protocol": 6, "dst_ports": [80, 80]}],
    "pop3": [{"protocol": 6, "dst_ports": [110, 110]}],
    "ntp": [{"protocol": 17, "dst_ports": [123, 123]}],
    "imap": [{"protocol": 6, "dst_ports": [143, 143]}],
    "snmp": [{"protocol": 17, "dst_ports": [161, 161]}],
    "bgp": [{"protocol": 6, "dst_ports": [179, 179]}],
    "https": [{"protocol": 6, "dst_ports": [443, 443]}],
    "syslog": [{"protocol": 17, "dst_ports": [514, 514]}],
    "rdp": [{"protocol": 6, "dst_ports": [3389, 3389]}],
}


def parse_protocol(value) -> int | None:
    if isinstance(value, int):
        return value if 0 <= value <= 255 else None
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip().lower()
    if text in PROTOCOLS:
        return PROTOCOLS[text]
    if text.isdigit():
        num = int(text)
        return num if 0 <= num <= 255 else None
    return None


def parse_port_range(value) -> list[int] | None:
    if value is None or value == "":
        return None
    if isinstance(value, int):
        return [value, value] if 0 <= value <= 65535 else None
    if isinstance(value, (list, tuple)) and len(value) == 2:
        low, high = value
        if isinstance(low, int) and isinstance(high, int) and 0 <= low <= high <= 65535:
            return [low, high]
        return None
    text = str(value).strip()
    if "-" in text:
        a, _, b = text.partition("-")
        if a.strip().isdigit() and b.strip().isdigit():
            low, high = int(a.strip()), int(b.strip())
            return [low, high] if 0 <= low <= high <= 65535 else None
        return None
    if text.isdigit():
        port = int(text)
        return [port, port] if 0 <= port <= 65535 else None
    return None


def _zone(facts, ifname):
    if ifname is None:
        return "local"
    found = {
        row["zone"]
        for row in facts.get("security_zones") or []
        if row.get("ifname") == ifname and row.get("zone")
    }
    return found.pop() if len(found) == 1 else None


def _prefix_match(address, prefixes):
    if not prefixes:
        return True
    if address is None:
        return None
    addr = ipaddress.ip_address(address)
    return any(addr in ipaddress.ip_network(prefix) for prefix in prefixes)


def _service_item_match(item, packet):
    """True (matched), False (definitely not matched), or list[str] of missing packet fields."""
    needs = []
    proto = item.get("protocol")
    if proto is not None:
        if packet.get("protocol") is None:
            needs.append("protocol")
        elif packet["protocol"] != proto:
            return False
    for pkey, rkey in (("src_port", "src_ports"), ("dst_port", "dst_ports")):
        rng = item.get(rkey)
        if not rng or rng == [0, 65535]:
            continue
        if packet.get(pkey) is None:
            needs.append(pkey)
        elif not (rng[0] <= packet[pkey] <= rng[1]):
            return False
    icmp = item.get("icmp")
    if icmp is not None:
        pkt_icmp = packet.get("icmp")
        if pkt_icmp is None:
            if packet.get("protocol") is not None and packet["protocol"] != 1:
                return False
            needs.append("icmp_type")
        else:
            t_req, c_req = icmp
            t_pkt, c_pkt = pkt_icmp
            if t_req is not None and t_pkt != t_req:
                return False
            if c_req is not None and c_pkt != c_req:
                return False
    return needs if needs else True


def _services_match(services, packet):
    """Any item in ``services`` matching permits the match; empty list means any service."""
    if not services:
        return True
    missing = set()
    for item in services:
        res = _service_item_match(item, packet)
        if res is True:
            return True
        if isinstance(res, list):
            missing.update(res)
    return sorted(missing) if missing else False


def evaluate(facts, in_if, out_if, packet, *, session_permitted=False):
    """Evaluate a firewall's zone-based security policy for one hop.

    Returns None when the device has no security policy table or neither interface is in
    a security zone; otherwise returns a dict with ``result`` in
    ``{"permit", "deny", "undetermined"}``.
    """
    rules = facts.get("security_policies")
    if rules is None:
        return None
    src_zone = _zone(facts, in_if)
    dst_zone = _zone(facts, out_if)
    if src_zone is None and dst_zone is None:
        return None
    if session_permitted:
        return {
            "result": "permit",
            "rule": "stateful-session",
            "basis": "stateful_session",
            "source_zone": src_zone,
            "destination_zone": dst_zone,
        }
    ordered = sorted(rules, key=lambda r: r.get("order", 0))
    for rule in ordered:
        if rule.get("enabled") is False:
            continue
        needs = []
        # Zone check first: a rule for other zones never matches and cannot taint this flow.
        src_zones = rule.get("source_zones") or []
        dst_zones = rule.get("destination_zones") or []
        if src_zones:
            if src_zone is None:
                needs.append("zone_of_in_interface")
            elif src_zone not in src_zones:
                continue
        if dst_zones:
            if dst_zone is None:
                needs.append("zone_of_out_interface")
            elif dst_zone not in dst_zones:
                continue

        # Address check
        src_ok = _prefix_match(packet.get("src"), rule.get("sources") or [])
        if src_ok is False:
            continue
        if src_ok is None:
            needs.append("src")
        dst_ok = _prefix_match(packet.get("dst"), rule.get("destinations") or [])
        if dst_ok is False:
            continue
        if dst_ok is None:
            needs.append("dst")

        # Service check
        svc = _services_match(rule.get("services") or [], packet)
        if svc is False:
            continue
        if isinstance(svc, list):
            needs.extend(svc)

        unsupported = list(rule.get("unsupported") or [])
        if needs or unsupported:
            return {
                "result": "undetermined",
                "rule": rule["name"],
                "source_zone": src_zone,
                "destination_zone": dst_zone,
                "needs": sorted(set(needs + unsupported)),
            }

        action = rule.get("action")
        if action not in {"permit", "deny"}:
            return {
                "result": "undetermined",
                "rule": rule["name"],
                "source_zone": src_zone,
                "destination_zone": dst_zone,
                "needs": [f"action:{action}"],
            }
        return {
            "result": action,
            "rule": rule["name"],
            "source_zone": src_zone,
            "destination_zone": dst_zone,
            **({"hit_count": rule["hit_count"]} if rule.get("hit_count") is not None else {}),
        }

    # No explicit rule matched: intra-zone traffic defaults to permit unless denied above;
    # inter-zone traffic falls through to the device's default security policy rule.
    if src_zone is not None and src_zone == dst_zone:
        return {
            "result": "permit",
            "rule": "intra-zone-default",
            "source_zone": src_zone,
            "destination_zone": dst_zone,
        }
    default = facts.get("security_policy_default")
    if isinstance(default, dict) and default.get("action") in {"permit", "deny"}:
        return {
            "result": default["action"],
            "rule": "default",
            "source_zone": src_zone,
            "destination_zone": dst_zone,
            **(
                {"hit_count": default["hit_count"]}
                if default.get("hit_count") is not None
                else {}
            ),
        }
    return {
        "result": "undetermined",
        "rule": "default",
        "source_zone": src_zone,
        "destination_zone": dst_zone,
        "needs": ["default_security_policy_action"],
    }
