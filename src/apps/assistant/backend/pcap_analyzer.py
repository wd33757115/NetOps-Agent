"""Deterministic offline PCAP/PCAPNG analyzer powered by tshark (Wireshark CLI).

Security & operational guarantees:
- Offline files only (never passes -i / live capture flags).
- Strict magic-byte validation for libpcap & PCAPNG files.
- Subprocess runs with shell=False, -n (no DNS/port resolution), hard timeout,
  and frame-scan cap so oversized captures never stall the worker.
- No HTTP Cookie/Authorization/Body extraction; all surfaced strings are redacted.
- Bounded JSON output (<= 21 KB) fitting cleanly inside evidence.MAX_EVIDENCE_BYTES (24 KB).
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import subprocess
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MAX_RESULT_BYTES = 21000
MAX_SCAN_FRAMES = 100_000
MAX_INSPECT_LIMIT = 80
DEFAULT_INSPECT_LIMIT = 40
TSHARK_TIMEOUT_SECONDS = 20

# Libpcap (us/ns, little/big endian) and PCAPNG Section Header Block magic bytes.
_PCAP_MAGICS: dict[bytes, str] = {
    b"\xd4\xc3\xb2\xa1": "pcap",
    b"\xa1\xb2\xc3\xd4": "pcap",
    b"\x4d\x3c\xb2\xa1": "pcap",
    b"\xa1\xb2\x3c\x4d": "pcap",
    b"\x0a\x0d\x0d\x0a": "pcapng",
}

_SAFE_FILTER_RE = re.compile(r"^[A-Za-z0-9_.\-:=!<>&|()\[\],\"' /]+$")
_ALLOWED_PROTOCOLS = frozenset({"tcp", "udp", "icmp", "dns", "tls", "http"})

_SENSITIVE_KV_RE = re.compile(
    r"(?i)\b(authorization|cookie|set-cookie|password|passwd|pwd|token|access_token|"
    r"refresh_token|api[_-]?key|secret|sessionid|jsessionid)\s*([:=])\s*([^\s&;,\"']+)"
)
_BEARER_RE = re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}")

_DNS_RCODES: dict[str, str] = {
    "0": "NOERROR",
    "1": "FORMERR",
    "2": "SERVFAIL",
    "3": "NXDOMAIN",
    "4": "NOTIMP",
    "5": "REFUSED",
}

_TLS_ALERTS: dict[str, str] = {
    "0": "close_notify",
    "10": "unexpected_message",
    "20": "bad_record_mac",
    "21": "decryption_failed",
    "22": "record_overflow",
    "40": "handshake_failure",
    "42": "bad_certificate",
    "43": "unsupported_certificate",
    "44": "certificate_revoked",
    "45": "certificate_expired",
    "46": "certificate_unknown",
    "47": "illegal_parameter",
    "48": "unknown_ca",
    "49": "access_denied",
    "50": "decode_error",
    "51": "decrypt_error",
    "70": "protocol_version",
    "71": "insufficient_security",
    "80": "internal_error",
    "86": "inappropriate_fallback",
    "90": "user_canceled",
    "109": "missing_extension",
    "110": "unsupported_extension",
    "112": "unrecognized_name",
    "116": "certificate_required",
    "120": "no_application_protocol",
}

_ICMP_UNREACH_CODES: dict[str, str] = {
    "0": "Net Unreachable",
    "1": "Host Unreachable",
    "2": "Protocol Unreachable",
    "3": "Port Unreachable",
    "4": "Fragmentation Needed (PMTU)",
    "9": "Net Administratively Prohibited",
    "10": "Host Administratively Prohibited",
    "13": "Communication Administratively Prohibited",
}

_WINDOWS_TSHARK_CANDIDATES = (
    Path(r"C:\Program Files\Wireshark\tshark.exe"),
    Path(r"C:\Program Files (x86)\Wireshark\tshark.exe"),
)

# Fields extracted in a single streaming pass for summary & inspection.
_SUMMARY_FIELDS = (
    "frame.number",
    "frame.time_epoch",
    "frame.time_relative",
    "frame.len",
    "_ws.col.protocol",
    "ip.src",
    "ip.dst",
    "ipv6.src",
    "ipv6.dst",
    "ip.ttl",
    "ipv6.hlim",
    "ip.id",
    "tcp.stream",
    "tcp.srcport",
    "tcp.dstport",
    "tcp.flags",
    "tcp.seq",
    "tcp.ack",
    "tcp.window_size",
    "tcp.len",
    "tcp.analysis.retransmission",
    "tcp.analysis.fast_retransmission",
    "tcp.analysis.duplicate_ack",
    "tcp.analysis.out_of_order",
    "tcp.analysis.zero_window",
    "tcp.analysis.lost_segment",
    "tcp.analysis.ack_rtt",
    "udp.stream",
    "udp.srcport",
    "udp.dstport",
    "icmp.type",
    "icmp.code",
    "dns.id",
    "dns.qry.name",
    "dns.flags.response",
    "dns.flags.rcode",
    "dns.time",
    "tls.handshake.type",
    "tls.alert_message.desc",
    "tls.handshake.extensions_server_name",
    "http.request.method",
    "http.request.uri",
    "http.response.code",
    "http.time",
)

_INSPECT_FIELDS = (
    "frame.number",
    "frame.time_relative",
    "frame.len",
    "_ws.col.protocol",
    "ip.src",
    "ip.dst",
    "ipv6.src",
    "ipv6.dst",
    "ip.ttl",
    "ipv6.hlim",
    "tcp.stream",
    "tcp.srcport",
    "tcp.dstport",
    "tcp.flags.str",
    "tcp.flags",
    "tcp.seq",
    "tcp.ack",
    "tcp.window_size",
    "tcp.len",
    "tcp.analysis.ack_rtt",
    "udp.srcport",
    "udp.dstport",
    "_ws.expert.message",
    "_ws.col.info",
)

_COMPARE_FIELDS = (
    "frame.number",
    "frame.time_epoch",
    "frame.time_relative",
    "frame.len",
    "_ws.col.protocol",
    "ip.src",
    "ip.dst",
    "ipv6.src",
    "ipv6.dst",
    "ip.ttl",
    "ipv6.hlim",
    "ip.id",
    "tcp.srcport",
    "tcp.dstport",
    "tcp.flags",
    "tcp.seq",
    "tcp.len",
    "udp.srcport",
    "udp.dstport",
    "icmp.type",
    "icmp.code",
    "icmp.seq",
)


class PcapError(RuntimeError):
    """Structured PCAP analysis error surfaced cleanly to the assistant."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def validate_pcap_magic(data: bytes) -> str | None:
    """Verify libpcap or PCAPNG header magic bytes; returns 'pcap', 'pcapng', or None."""
    if not data or len(data) < 24:
        return None
    return _PCAP_MAGICS.get(data[:4])


def find_tshark() -> str | None:
    """Locate tshark binary via env var, PATH, or standard Windows install locations."""
    env_bin = os.environ.get("NETOPS_TSHARK_BIN", "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin
    found = shutil.which("tshark")
    if found:
        return found
    for candidate in _WINDOWS_TSHARK_CANDIDATES:
        if candidate.is_file():
            return str(candidate)
    return None


def redact_text(text: str, *, max_len: int = 240) -> str:
    """Mask potential tokens/passwords/cookies in protocol metadata strings."""
    if not text:
        return ""
    cleaned = _BEARER_RE.sub(r"\1 [redacted]", text)
    cleaned = _SENSITIVE_KV_RE.sub(r"\1\2[redacted]", cleaned)
    cleaned = " ".join(cleaned.split())
    if len(cleaned) > max_len:
        return cleaned[: max_len - 1] + "…"
    return cleaned


def _validate_ip(raw: str | None) -> str | None:
    if raw is None or not str(raw).strip():
        return None
    try:
        return str(ipaddress.ip_address(str(raw).strip()))
    except ValueError as exc:
        raise PcapError("invalid_filter", f"无效的 IP 地址：{raw}") from exc


def _validate_port(raw: int | None) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or not 1 <= raw <= 65535:
        raise PcapError("invalid_filter", f"端口必须在 1–65535 之间：{raw}")
    return raw


def validate_display_filter(expr: str | None) -> str | None:
    """Allow safe Wireshark display filter syntax only."""
    if expr is None:
        return None
    text = str(expr).strip()
    if not text:
        return None
    if len(text) > 240:
        raise PcapError("invalid_filter", "display_filter 长度不能超过 240 字符")
    if not _SAFE_FILTER_RE.fullmatch(text):
        raise PcapError("invalid_filter", "display_filter 包含不支持的控制字符或非法符号")
    return text


def _ip_filter_clause(ip_str: str) -> str:
    obj = ipaddress.ip_address(ip_str)
    return f"ipv6.addr == {ip_str}" if obj.version == 6 else f"ip.addr == {ip_str}"


def _build_filter(
    *,
    stream_id: int | None = None,
    protocol: str | None = None,
    ip: str | None = None,
    port: int | None = None,
    anomaly_only: bool = False,
    frame_start: int | None = None,
    frame_end: int | None = None,
    display_filter: str | None = None,
) -> str | None:
    clauses: list[str] = []
    if stream_id is not None:
        if isinstance(stream_id, bool) or not isinstance(stream_id, int) or stream_id < 0:
            raise PcapError("invalid_filter", "stream_id 必须为非负整数")
        if protocol == "udp":
            clauses.append(f"udp.stream == {stream_id}")
        else:
            clauses.append(f"tcp.stream == {stream_id}")
    if protocol:
        proto = str(protocol).strip().lower()
        if proto not in _ALLOWED_PROTOCOLS:
            raise PcapError(
                "invalid_filter",
                f"不支持的协议筛选：{protocol}（可选：{', '.join(sorted(_ALLOWED_PROTOCOLS))}）",
            )
        clauses.append(proto)
    valid_ip = _validate_ip(ip)
    if valid_ip:
        clauses.append(_ip_filter_clause(valid_ip))
    valid_port = _validate_port(port)
    if valid_port is not None:
        clauses.append(f"(tcp.port == {valid_port} || udp.port == {valid_port})")
    if anomaly_only:
        clauses.append(
            "(tcp.analysis.retransmission || tcp.analysis.fast_retransmission || "
            "tcp.analysis.duplicate_ack || tcp.analysis.out_of_order || "
            "tcp.analysis.zero_window || tcp.analysis.lost_segment || "
            "tcp.flags.reset == 1 || icmp.type == 3 || icmp.type == 11 || "
            "dns.flags.rcode > 0 || tls.alert_message.desc || http.response.code >= 400)"
        )
    if frame_start is not None:
        if isinstance(frame_start, bool) or not isinstance(frame_start, int) or frame_start < 1:
            raise PcapError("invalid_filter", "frame_start 必须 >= 1")
        clauses.append(f"frame.number >= {frame_start}")
    if frame_end is not None:
        if isinstance(frame_end, bool) or not isinstance(frame_end, int) or frame_end < 1:
            raise PcapError("invalid_filter", "frame_end 必须 >= 1")
        clauses.append(f"frame.number <= {frame_end}")
    extra = validate_display_filter(display_filter)
    if extra:
        clauses.append(f"({extra})")
    return " && ".join(clauses) if clauses else None


def _run_tshark_fields(
    file_path: Path,
    fields: tuple[str, ...],
    *,
    display_filter: str | None = None,
    max_frames: int = MAX_SCAN_FRAMES,
) -> tuple[list[list[str]], bool]:
    """Run tshark in read-only offline field-extraction mode with bounded scan cap."""
    tshark_bin = find_tshark()
    if not tshark_bin:
        raise PcapError(
            "tshark_unavailable",
            "当前服务端未检测到 tshark（Wireshark CLI），请安装 tshark 或设置环境变量 NETOPS_TSHARK_BIN",
        )
    cmd = [
        tshark_bin,
        "-n",
        "-r",
        str(file_path),
        "-o",
        "tcp.calculate_timestamps:TRUE",
    ]
    if display_filter:
        cmd.extend(["-Y", display_filter])
    cmd.extend(["-T", "fields", "-E", "separator=\t", "-E", "occurrence=f"])
    for fld in fields:
        cmd.extend(["-e", fld])

    try:
        proc = subprocess.run(
            cmd,
            shell=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=TSHARK_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise PcapError("tshark_timeout", f"抓包解析超过 {TSHARK_TIMEOUT_SECONDS}s 上限，请使用 IP/端口缩小过滤范围") from exc
    except OSError as exc:
        raise PcapError("tshark_error", f"无法启动 tshark：{exc}") from exc

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip().splitlines()
        detail = err[-1] if err else f"exit code {proc.returncode}"
        if "filter" in detail.lower() or "neither a field" in detail.lower():
            raise PcapError("invalid_filter", f"Wireshark 过滤表达式无效：{detail}")
        raise PcapError("tshark_error", f"tshark 解析失败：{detail}")

    rows: list[list[str]] = []
    truncated = False
    expected = len(fields)
    for line in proc.stdout.splitlines():
        if not line:
            continue
        if len(rows) >= max_frames:
            truncated = True
            break
        parts = line.split("\t")
        if len(parts) < expected:
            parts.extend([""] * (expected - len(parts)))
        rows.append(parts[:expected])
    return rows, truncated


def _float_or_none(value: str) -> float | None:
    if not value:
        return None
    try:
        return float(value)
    except ValueError:
        return None


def _int_or_none(value: str) -> int | None:
    if not value:
        return None
    try:
        return int(value, 0)
    except ValueError:
        return None


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, int(round((len(sorted_vals) - 1) * pct))))
    return round(sorted_vals[idx], 2)


def _latency_stats(values_ms: list[float]) -> dict[str, Any] | None:
    if not values_ms:
        return None
    ordered = sorted(v for v in values_ms if v >= 0)
    if not ordered:
        return None
    return {
        "samples": len(ordered),
        "min": round(ordered[0], 2),
        "p50": _percentile(ordered, 0.50),
        "p95": _percentile(ordered, 0.95),
        "max": round(ordered[-1], 2),
    }


def _iso_utc(epoch: float | None) -> str | None:
    if epoch is None:
        return None
    return datetime.fromtimestamp(epoch, tz=timezone.utc).isoformat()


def _format_endpoint(ip: str, port: str) -> str:
    if not ip:
        return "-"
    if not port:
        return ip
    return f"[{ip}]:{port}" if ":" in ip else f"{ip}:{port}"


def _flags_label(flags_int: int | None) -> str:
    if flags_int is None:
        return ""
    names = []
    if flags_int & 0x02:
        names.append("SYN")
    if flags_int & 0x10:
        names.append("ACK")
    if flags_int & 0x08:
        names.append("PSH")
    if flags_int & 0x01:
        names.append("FIN")
    if flags_int & 0x04:
        names.append("RST")
    return ",".join(names)


def _json_size(obj: Any) -> int:
    return len(json.dumps(obj, ensure_ascii=False, sort_keys=True, default=str, indent=2).encode("utf-8"))


def _bounded(payload: dict[str, Any]) -> dict[str, Any]:
    """Trim list fields gracefully so serialized evidence always fits under 24 KB."""
    for key, min_keep in (
        ("frames", 8),
        ("top_flows", 5),
        ("anomalies", 6),
        ("sample_dropped_frames", 5),
        ("sample_return_dropped_frames", 5),
        ("protocols", 5),
    ):
        items = payload.get(key)
        while isinstance(items, list) and len(items) > min_keep and _json_size(payload) > MAX_RESULT_BYTES:
            items = items[: max(min_keep, len(items) - 2)]
            payload[key] = items
            payload["evidence_trimmed"] = True
    return payload


@dataclass
class _TcpStreamState:
    stream_id: int
    client: str = ""
    server: str = ""
    client_ip: str = ""
    server_ip: str = ""
    packets: int = 0
    bytes: int = 0
    first_frame: int = 0
    last_frame: int = 0
    syn_count: int = 0
    syn_frames: list[int] = field(default_factory=list)
    syn_first_ts: float | None = None
    syn_ack_seen: bool = False
    established: bool = False
    fin_seen: bool = False
    rst_by: str | None = None
    rst_frames: list[int] = field(default_factory=list)
    retrans: int = 0
    fast_retrans: int = 0
    dup_ack: int = 0
    out_of_order: int = 0
    lost_segment: int = 0
    zero_win_by: set[str] = field(default_factory=set)
    zero_win_frames: list[int] = field(default_factory=list)
    retrans_frames: list[int] = field(default_factory=list)
    handshake_rtt_ms: float | None = None
    app_latencies_ms: list[float] = field(default_factory=list)
    pending_client_req_ts: float | None = None
    client_ttls: set[int] = field(default_factory=set)
    server_ttls: set[int] = field(default_factory=set)
    max_frame_len: int = 0
    tls_client_hello: bool = False
    tls_server_hello: bool = False
    tls_sni: str | None = None
    tls_alerts: list[tuple[int, str]] = field(default_factory=list)

    def anomaly_score(self) -> int:
        score = 0
        if self.syn_count > 0 and not self.syn_ack_seen:
            score += 100
        if self.rst_by:
            score += 80
        if self.tls_alerts:
            score += 75
        if self.zero_win_by:
            score += 60
        score += self.retrans * 5 + self.lost_segment * 4 + self.out_of_order * 2
        if self.app_latencies_ms and max(self.app_latencies_ms) >= 500:
            score += 40
        return score

    def state_label(self) -> str:
        if self.rst_by == "server":
            return "reset_by_server"
        if self.rst_by == "client":
            return "reset_by_client"
        if self.rst_by:
            return "reset"
        if self.syn_count > 0 and not self.syn_ack_seen and self.packets == self.syn_count:
            return "syn_no_response"
        if self.fin_seen:
            return "closed"
        if self.established or self.syn_ack_seen:
            return "established"
        return "midstream"


def summarize(
    file_path: Path,
    *,
    file_id: str,
    filename: str,
    size_bytes: int,
    focus_ip: str | None = None,
    focus_port: int | None = None,
) -> dict[str, Any]:
    """Single-pass streaming PCAP summary with deterministic anomaly & latency breakdown."""
    focus_filter = _build_filter(ip=focus_ip, port=focus_port)
    rows, truncated = _run_tshark_fields(
        file_path, _SUMMARY_FIELDS, display_filter=focus_filter, max_frames=MAX_SCAN_FRAMES
    )

    proto_packets: Counter[str] = Counter()
    proto_bytes: Counter[str] = Counter()
    tcp_streams: dict[int, _TcpStreamState] = {}
    udp_flows: dict[int, dict[str, Any]] = {}

    handshake_rtts: list[float] = []
    app_latencies: list[float] = []
    dns_rtts: list[float] = []

    icmp_pmtu_frames: list[int] = []
    icmp_unreach_events: list[tuple[int, str, str]] = []
    icmp_ttl_frames: list[int] = []

    dns_queries: dict[tuple[str, str, str, str], int] = {}
    dns_answered: set[tuple[str, str, str, str]] = set()
    dns_errors: list[tuple[int, str, str]] = []

    tls_alerts_all: list[tuple[int, int, str, str]] = []
    http_errors: list[tuple[int, int, str, str]] = []

    retrans_total = 0
    fast_retrans_total = 0
    dup_ack_total = 0
    ooo_total = 0
    lost_seg_total = 0
    retrans_sample_frames: list[int] = []
    dup_ack_sample_frames: list[int] = []
    ooo_sample_frames: list[int] = []
    lost_sample_frames: list[int] = []

    start_epoch: float | None = None
    end_epoch: float | None = None
    total_bytes = 0

    for r in rows:
        (
            f_num_s, f_epoch_s, _f_rel_s, f_len_s, proto_col,
            ip_src, ip_dst, ip6_src, ip6_dst, ip_ttl_s, ip6_hlim_s, _ip_id,
            tcp_stream_s, tcp_sp, tcp_dp, tcp_flags_s, _tcp_seq, _tcp_ack, _tcp_win, tcp_len_s,
            f_retrans, f_fast_retrans, f_dup_ack, f_ooo, f_zero_win, f_lost_seg, ack_rtt_s,
            udp_stream_s, udp_sp, udp_dp,
            icmp_type_s, icmp_code_s,
            dns_id, dns_qname, dns_resp_s, dns_rcode_s, dns_time_s,
            tls_hs_s, tls_alert_s, tls_sni,
            http_method, http_uri, http_code_s, http_time_s,
        ) = r

        f_num = _int_or_none(f_num_s) or 0
        f_epoch = _float_or_none(f_epoch_s)
        f_len = _int_or_none(f_len_s) or 0
        total_bytes += f_len
        if f_epoch is not None:
            if start_epoch is None or f_epoch < start_epoch:
                start_epoch = f_epoch
            if end_epoch is None or f_epoch > end_epoch:
                end_epoch = f_epoch

        proto = (proto_col or "UNKNOWN").upper()
        proto_packets[proto] += 1
        proto_bytes[proto] += f_len

        src_ip = ip_src or ip6_src
        dst_ip = ip_dst or ip6_dst
        ttl = _int_or_none(ip_ttl_s or ip6_hlim_s)

        # --- TCP flow state machine ---
        if tcp_stream_s:
            sid = _int_or_none(tcp_stream_s)
            if sid is not None:
                st = tcp_streams.get(sid)
                flags = _int_or_none(tcp_flags_s) or 0
                is_syn = bool(flags & 0x02) and not bool(flags & 0x10)
                is_syn_ack = bool(flags & 0x02) and bool(flags & 0x10)
                is_ack = bool(flags & 0x10)
                is_rst = bool(flags & 0x04)
                is_fin = bool(flags & 0x01)
                tcp_payload_len = _int_or_none(tcp_len_s) or 0

                if st is None:
                    st = _TcpStreamState(
                        stream_id=sid,
                        client=_format_endpoint(src_ip, tcp_sp),
                        server=_format_endpoint(dst_ip, tcp_dp),
                        client_ip=src_ip,
                        server_ip=dst_ip,
                        first_frame=f_num,
                        last_frame=f_num,
                    )
                    tcp_streams[sid] = st
                elif is_syn and st.syn_count == 0:
                    st.client = _format_endpoint(src_ip, tcp_sp)
                    st.server = _format_endpoint(dst_ip, tcp_dp)
                    st.client_ip = src_ip
                    st.server_ip = dst_ip

                st.packets += 1
                st.bytes += f_len
                st.last_frame = f_num
                if f_len > st.max_frame_len:
                    st.max_frame_len = f_len

                from_client = _format_endpoint(src_ip, tcp_sp) == st.client
                if ttl is not None:
                    (st.client_ttls if from_client else st.server_ttls).add(ttl)

                if is_syn:
                    st.syn_count += 1
                    if len(st.syn_frames) < 6:
                        st.syn_frames.append(f_num)
                    if st.syn_first_ts is None and f_epoch is not None:
                        st.syn_first_ts = f_epoch
                elif is_syn_ack:
                    st.syn_ack_seen = True
                    if st.handshake_rtt_ms is None and st.syn_first_ts is not None and f_epoch is not None:
                        rtt_ms = round((f_epoch - st.syn_first_ts) * 1000.0, 2)
                        if rtt_ms >= 0:
                            st.handshake_rtt_ms = rtt_ms
                            handshake_rtts.append(rtt_ms)
                elif is_ack and st.syn_ack_seen and not st.established:
                    st.established = True
                    if st.handshake_rtt_ms is None:
                        ack_rtt = _float_or_none(ack_rtt_s)
                        if ack_rtt is not None and ack_rtt >= 0:
                            rtt_ms = round(ack_rtt * 1000.0, 2)
                            st.handshake_rtt_ms = rtt_ms
                            handshake_rtts.append(rtt_ms)

                if is_fin:
                    st.fin_seen = True
                if is_rst:
                    side = "client" if from_client else "server"
                    if st.rst_by is None:
                        st.rst_by = side
                    if len(st.rst_frames) < 6:
                        st.rst_frames.append(f_num)

                # Generic TCP request -> first server response latency (works across HTTP/DB/RPC)
                if tcp_payload_len > 0 and f_epoch is not None and not f_retrans:
                    if from_client and st.pending_client_req_ts is None:
                        st.pending_client_req_ts = f_epoch
                    elif not from_client and st.pending_client_req_ts is not None:
                        delta_ms = round((f_epoch - st.pending_client_req_ts) * 1000.0, 2)
                        if delta_ms >= 0:
                            st.app_latencies_ms.append(delta_ms)
                            app_latencies.append(delta_ms)
                        st.pending_client_req_ts = None

                if f_retrans or f_fast_retrans:
                    st.retrans += 1
                    retrans_total += 1
                    if f_fast_retrans:
                        st.fast_retrans += 1
                        fast_retrans_total += 1
                    if len(st.retrans_frames) < 6:
                        st.retrans_frames.append(f_num)
                    if len(retrans_sample_frames) < 8:
                        retrans_sample_frames.append(f_num)
                if f_dup_ack:
                    st.dup_ack += 1
                    dup_ack_total += 1
                    if len(dup_ack_sample_frames) < 8:
                        dup_ack_sample_frames.append(f_num)
                if f_ooo:
                    st.out_of_order += 1
                    ooo_total += 1
                    if len(ooo_sample_frames) < 8:
                        ooo_sample_frames.append(f_num)
                if f_lost_seg:
                    st.lost_segment += 1
                    lost_seg_total += 1
                    if len(lost_sample_frames) < 8:
                        lost_sample_frames.append(f_num)
                if f_zero_win:
                    st.zero_win_by.add("client" if from_client else "server")
                    if len(st.zero_win_frames) < 6:
                        st.zero_win_frames.append(f_num)

                if tls_sni and not st.tls_sni:
                    st.tls_sni = redact_text(tls_sni, max_len=120)
                if tls_hs_s == "1":
                    st.tls_client_hello = True
                elif tls_hs_s == "2":
                    st.tls_server_hello = True
                if tls_alert_s and tls_alert_s != "0":
                    alert_name = _TLS_ALERTS.get(tls_alert_s, f"alert_{tls_alert_s}")
                    st.tls_alerts.append((f_num, alert_name))
                    tls_alerts_all.append((f_num, sid, alert_name, st.tls_sni or st.server))

                if http_code_s:
                    code_i = _int_or_none(http_code_s)
                    if code_i is not None and code_i >= 400:
                        http_errors.append((f_num, code_i, st.server, redact_text(http_uri, max_len=80)))
                if http_time_s:
                    ht = _float_or_none(http_time_s)
                    if ht is not None and ht >= 0:
                        ht_ms = round(ht * 1000.0, 2)
                        if not st.app_latencies_ms:
                            st.app_latencies_ms.append(ht_ms)
                            app_latencies.append(ht_ms)

        # --- UDP flow tracking ---
        elif udp_stream_s:
            usid = _int_or_none(udp_stream_s)
            if usid is not None:
                uf = udp_flows.get(usid)
                if uf is None:
                    uf = {
                        "stream_id": usid,
                        "proto": "UDP",
                        "client": _format_endpoint(src_ip, udp_sp),
                        "server": _format_endpoint(dst_ip, udp_dp),
                        "packets": 0,
                        "bytes": 0,
                        "first_frame": f_num,
                        "last_frame": f_num,
                    }
                    udp_flows[usid] = uf
                uf["packets"] += 1
                uf["bytes"] += f_len
                uf["last_frame"] = f_num

        # --- ICMP diagnostics ---
        if icmp_type_s:
            if icmp_type_s == "3":
                if icmp_code_s == "4":
                    icmp_pmtu_frames.append(f_num)
                else:
                    desc = _ICMP_UNREACH_CODES.get(icmp_code_s, f"code={icmp_code_s}")
                    icmp_unreach_events.append((f_num, desc, f"{src_ip}→{dst_ip}"))
            elif icmp_type_s == "11":
                icmp_ttl_frames.append(f_num)

        # --- DNS diagnostics ---
        if dns_qname or dns_rcode_s:
            qname = redact_text(dns_qname, max_len=100)
            if dns_resp_s == "0" and dns_id:
                dns_queries.setdefault((src_ip, dst_ip, dns_id, qname), f_num)
            elif dns_resp_s == "1":
                if dns_id:
                    dns_answered.add((dst_ip, src_ip, dns_id, qname))
                if dns_rcode_s and dns_rcode_s != "0":
                    rname = _DNS_RCODES.get(dns_rcode_s, f"RCODE_{dns_rcode_s}")
                    dns_errors.append((f_num, rname, qname))
                dt = _float_or_none(dns_time_s)
                if dt is not None and dt >= 0:
                    dns_rtts.append(round(dt * 1000.0, 2))

    # --- Build deterministic anomalies list ---
    anomalies: list[dict[str, Any]] = []
    verdict_facts: list[str] = []

    syn_only_streams = [
        s
        for s in tcp_streams.values()
        if s.syn_count > 0 and not s.syn_ack_seen and not s.rst_by and s.packets == s.syn_count
    ]
    if syn_only_streams:
        frames = [f for s in syn_only_streams for f in s.syn_frames][:8]
        sample_dst = syn_only_streams[0]
        detail = (
            f"共 {len(syn_only_streams)} 条 TCP 流仅发 SYN 未收到任何 SYN-ACK"
            f"（如 stream #{sample_dst.stream_id} {sample_dst.client} → {sample_dst.server}，"
            f"发 SYN {sample_dst.syn_count} 次）"
        )
        anomalies.append(
            {
                "kind": "tcp_syn_no_response",
                "severity": "critical",
                "title": "TCP SYN 无应答（建连黑洞）",
                "count": sum(s.syn_count for s in syn_only_streams),
                "affected_streams": [s.stream_id for s in syn_only_streams[:6]],
                "sample_frames": frames,
                "detail": detail,
            }
        )
        verdict_facts.append(f"{detail}，样本帧 #{', #'.join(str(x) for x in frames[:4])}。")

    srv_rst = [s for s in tcp_streams.values() if s.rst_by == "server"]
    if srv_rst:
        frames = [f for s in srv_rst for f in s.rst_frames][:8]
        top = srv_rst[0]
        detail = (
            f"共 {len(srv_rst)} 条 TCP 流被服务端发送 RST 重置"
            f"（如 stream #{top.stream_id} {top.server} 向 {top.client} 回 RST）"
        )
        anomalies.append(
            {
                "kind": "tcp_rst_by_server",
                "severity": "critical",
                "title": "服务端主动发送 TCP RST（拒连/强制断开）",
                "count": sum(len(s.rst_frames) for s in srv_rst),
                "affected_streams": [s.stream_id for s in srv_rst[:6]],
                "sample_frames": frames,
                "detail": detail,
            }
        )
        verdict_facts.append(f"{detail}，样本帧 #{', #'.join(str(x) for x in frames[:4])}。")

    cli_rst = [s for s in tcp_streams.values() if s.rst_by == "client"]
    if cli_rst:
        frames = [f for s in cli_rst for f in s.rst_frames][:8]
        anomalies.append(
            {
                "kind": "tcp_rst_by_client",
                "severity": "warning",
                "title": "客户端发送 TCP RST",
                "count": sum(len(s.rst_frames) for s in cli_rst),
                "affected_streams": [s.stream_id for s in cli_rst[:6]],
                "sample_frames": frames,
                "detail": f"共 {len(cli_rst)} 条 TCP 流由客户端侧发送 RST 终止",
            }
        )

    if icmp_pmtu_frames:
        detail = f"捕获 {len(icmp_pmtu_frames)} 个 ICMP Fragmentation Needed (Type 3 Code 4)，存在路径 MTU (PMTU) 瓶颈"
        anomalies.append(
            {
                "kind": "icmp_pmtu_needed",
                "severity": "critical",
                "title": "ICMP 需要分片（PMTU 黑洞信号）",
                "count": len(icmp_pmtu_frames),
                "affected_streams": [],
                "sample_frames": icmp_pmtu_frames[:8],
                "detail": detail,
            }
        )
        verdict_facts.append(f"{detail}，样本帧 #{', #'.join(str(x) for x in icmp_pmtu_frames[:4])}。")

    if icmp_unreach_events:
        frames = [x[0] for x in icmp_unreach_events[:8]]
        top_desc = Counter(x[1] for x in icmp_unreach_events).most_common(2)
        summary_txt = "、".join(f"{k}×{v}" for k, v in top_desc)
        anomalies.append(
            {
                "kind": "icmp_unreachable",
                "severity": "critical",
                "title": "ICMP 目的不可达",
                "count": len(icmp_unreach_events),
                "affected_streams": [],
                "sample_frames": frames,
                "detail": f"共 {len(icmp_unreach_events)} 条 ICMP 不可达（{summary_txt}）",
            }
        )
        verdict_facts.append(f"捕获 {len(icmp_unreach_events)} 条 ICMP 不可达（{summary_txt}）。")

    if icmp_ttl_frames:
        anomalies.append(
            {
                "kind": "icmp_ttl_exceeded",
                "severity": "warning",
                "title": "ICMP TTL 超时（疑似环路或跳数耗尽）",
                "count": len(icmp_ttl_frames),
                "affected_streams": [],
                "sample_frames": icmp_ttl_frames[:8],
                "detail": f"共 {len(icmp_ttl_frames)} 条 ICMP Time-to-live exceeded",
            }
        )

    if tls_alerts_all:
        frames = [x[0] for x in tls_alerts_all[:8]]
        streams = list(dict.fromkeys(x[1] for x in tls_alerts_all))[:6]
        alert_counts = Counter(x[2] for x in tls_alerts_all).most_common(3)
        summary_txt = "、".join(f"{k}×{v}" for k, v in alert_counts)
        anomalies.append(
            {
                "kind": "tls_alert",
                "severity": "critical",
                "title": "TLS 握手/传输告警（Alert）",
                "count": len(tls_alerts_all),
                "affected_streams": streams,
                "sample_frames": frames,
                "detail": f"共 {len(tls_alerts_all)} 次 TLS Alert（{summary_txt}）",
            }
        )
        verdict_facts.append(f"TLS 层出现告警：{summary_txt}（样本帧 #{frames[0]}）。")

    tls_incomplete = [s for s in tcp_streams.values() if s.tls_client_hello and not s.tls_server_hello]
    if tls_incomplete:
        anomalies.append(
            {
                "kind": "tls_handshake_incomplete",
                "severity": "warning",
                "title": "TLS ClientHello 无 ServerHello",
                "count": len(tls_incomplete),
                "affected_streams": [s.stream_id for s in tls_incomplete[:6]],
                "sample_frames": [s.first_frame for s in tls_incomplete[:8]],
                "detail": f"{len(tls_incomplete)} 条流发出 ClientHello 后未完成 TLS 握手",
            }
        )

    zw_streams = [s for s in tcp_streams.values() if s.zero_win_by]
    if zw_streams:
        frames = [f for s in zw_streams for f in s.zero_win_frames][:8]
        sides = sorted({side for s in zw_streams for side in s.zero_win_by})
        side_cn = "、".join("服务端" if x == "server" else "客户端" for x in sides)
        detail = f"{len(zw_streams)} 条 TCP 流出现 ZeroWindow（由{side_cn}通告接收窗口为 0，说明该侧主机/应用消费不过来）"
        anomalies.append(
            {
                "kind": "tcp_zero_window",
                "severity": "warning",
                "title": f"TCP 零窗口（{side_cn}接收缓冲区打满）",
                "count": sum(len(s.zero_win_frames) for s in zw_streams),
                "affected_streams": [s.stream_id for s in zw_streams[:6]],
                "sample_frames": frames,
                "detail": detail,
            }
        )
        verdict_facts.append(f"{detail}，样本帧 #{', #'.join(str(x) for x in frames[:4])}。")

    tcp_total_pkts = sum(s.packets for s in tcp_streams.values())
    if retrans_total > 0:
        rate_pct = round(retrans_total * 100.0 / max(tcp_total_pkts, 1), 2)
        retrans_streams = sorted(
            [s for s in tcp_streams.values() if s.retrans > 0],
            key=lambda s: -s.retrans,
        )
        sev = "critical" if rate_pct >= 2.0 or retrans_total >= 10 else "warning"
        detail = (
            f"TCP 重传 {retrans_total} 次（占 TCP 包 {rate_pct}%，含快速重传 {fast_retrans_total} 次），"
            f"涉及 {len(retrans_streams)} 条流"
        )
        anomalies.append(
            {
                "kind": "tcp_retransmission",
                "severity": sev,
                "title": f"TCP 重传（{rate_pct}%）",
                "count": retrans_total,
                "affected_streams": [s.stream_id for s in retrans_streams[:6]],
                "sample_frames": retrans_sample_frames,
                "detail": detail,
            }
        )
        verdict_facts.append(detail + "。")

    if dup_ack_total > 0 or ooo_total > 0 or lost_seg_total > 0:
        parts = []
        if dup_ack_total:
            parts.append(f"Dup ACK {dup_ack_total}")
        if ooo_total:
            parts.append(f"乱序 {ooo_total}")
        if lost_seg_total:
            parts.append(f"缺段/抓包丢段 {lost_seg_total}")
        anomalies.append(
            {
                "kind": "tcp_seq_anomaly",
                "severity": "warning",
                "title": "TCP 序列异常（" + " / ".join(parts) + "）",
                "count": dup_ack_total + ooo_total + lost_seg_total,
                "affected_streams": [],
                "sample_frames": (dup_ack_sample_frames + ooo_sample_frames + lost_sample_frames)[:8],
                "detail": "；".join(parts),
            }
        )

    unanswered_dns = [
        (frame, key[3]) for key, frame in dns_queries.items() if key not in dns_answered
    ]
    if dns_errors or unanswered_dns:
        err_parts = []
        sample_frames = []
        if dns_errors:
            top_rc = Counter(x[1] for x in dns_errors).most_common(3)
            err_parts.append("错误响应：" + "、".join(f"{k}×{v}" for k, v in top_rc))
            sample_frames.extend(x[0] for x in dns_errors[:4])
        if unanswered_dns:
            err_parts.append(f"无应答查询 {len(unanswered_dns)} 次")
            sample_frames.extend(x[0] for x in unanswered_dns[:4])
        anomalies.append(
            {
                "kind": "dns_error",
                "severity": "warning",
                "title": "DNS 解析失败/超时",
                "count": len(dns_errors) + len(unanswered_dns),
                "affected_streams": [],
                "sample_frames": sample_frames[:8],
                "detail": "；".join(err_parts),
            }
        )

    if http_errors:
        code_cnt = Counter(x[1] for x in http_errors).most_common(3)
        anomalies.append(
            {
                "kind": "http_error",
                "severity": "warning",
                "title": "HTTP 4xx/5xx 异常响应",
                "count": len(http_errors),
                "affected_streams": [],
                "sample_frames": [x[0] for x in http_errors[:8]],
                "detail": "状态码分布：" + "、".join(f"{k}×{v}" for k, v in code_cnt),
            }
        )

    # High app latency vs low network RTT (classic network-innocent / app-slow proof)
    hs_stats = _latency_stats(handshake_rtts)
    app_stats = _latency_stats(app_latencies)
    if app_stats and app_stats["max"] >= 500.0:
        slow_streams = sorted(
            [s for s in tcp_streams.values() if s.app_latencies_ms and max(s.app_latencies_ms) >= 500.0],
            key=lambda s: -max(s.app_latencies_ms),
        )
        net_note = (
            f"而网络三次握手 RTT 仅 {hs_stats['p50']} ms（中位）"
            if hs_stats and hs_stats["p50"] < 100.0
            else ""
        )
        detail = (
            f"应用响应延迟峰值达 {app_stats['max']} ms（中位 {app_stats['p50']} ms）"
            + (f"，{net_note}" if net_note else "")
            + (f"，期间 TCP 零重传" if retrans_total == 0 else "")
        )
        anomalies.append(
            {
                "kind": "high_app_latency",
                "severity": "warning",
                "title": "应用响应延迟显著偏高",
                "count": len(slow_streams),
                "affected_streams": [s.stream_id for s in slow_streams[:6]],
                "sample_frames": [s.first_frame for s in slow_streams[:6]],
                "detail": detail,
            }
        )
        verdict_facts.append(detail + "。")

    # Sort anomalies: critical first, then count descending
    sev_order = {"critical": 0, "warning": 1, "info": 2}
    anomalies.sort(key=lambda a: (sev_order.get(a["severity"], 2), -int(a["count"])))

    # Build top_flows (anomalous TCP streams first, then by packet count)
    ordered_tcp = sorted(
        tcp_streams.values(),
        key=lambda s: (-s.anomaly_score(), -s.packets, s.stream_id),
    )
    top_flows: list[dict[str, Any]] = []
    for s in ordered_tcp[:10]:
        entry: dict[str, Any] = {
            "stream_id": s.stream_id,
            "proto": "TCP",
            "client": s.client,
            "server": s.server,
            "packets": s.packets,
            "bytes": s.bytes,
            "state": s.state_label(),
            "retrans": s.retrans,
            "first_frame": s.first_frame,
            "last_frame": s.last_frame,
        }
        if s.rst_by:
            entry["rst_by"] = s.rst_by
        if s.zero_win_by:
            entry["zero_win_by"] = sorted(s.zero_win_by)
        if s.handshake_rtt_ms is not None:
            entry["handshake_rtt_ms"] = s.handshake_rtt_ms
        if s.app_latencies_ms:
            entry["app_latency_ms"] = round(max(s.app_latencies_ms), 2)
        if s.client_ttls:
            entry["client_ttl"] = min(s.client_ttls)
        if s.server_ttls:
            entry["server_ttl"] = min(s.server_ttls)
        if s.tls_sni:
            entry["tls_sni"] = s.tls_sni
        top_flows.append(entry)

    # Fill remaining slots with top UDP flows
    if len(top_flows) < 12 and udp_flows:
        for uf in sorted(udp_flows.values(), key=lambda x: -x["packets"])[: 12 - len(top_flows)]:
            top_flows.append(uf)

    analyzed = len(rows)
    protocols = [
        {
            "protocol": p,
            "packets": cnt,
            "bytes": proto_bytes[p],
            "pct": round(cnt * 100.0 / max(analyzed, 1), 1),
        }
        for p, cnt in proto_packets.most_common(10)
    ]

    duration = (
        round(end_epoch - start_epoch, 3)
        if start_epoch is not None and end_epoch is not None
        else 0.0
    )
    if not verdict_facts:
        if analyzed == 0:
            verdict_facts.append("抓包文件在当前过滤条件下未命中任何数据包。")
        else:
            verdict_facts.append(
                f"共分析 {analyzed} 个数据包（时长 {duration}s），未检测到 TCP 建连黑洞、RST、重传、零窗口、PMTU 或 TLS 异常。"
            )

    payload: dict[str, Any] = {
        "file": {
            "file_id": file_id,
            "name": filename,
            "size_bytes": size_bytes,
            "analyzed_packets": analyzed,
            "total_bytes": total_bytes,
            "truncated": truncated,
            "duration_seconds": duration,
            "start_time": _iso_utc(start_epoch),
            "end_time": _iso_utc(end_epoch),
            "focus_filter": focus_filter,
        },
        "protocols": protocols,
        "latency_profile": {
            "tcp_handshake_rtt_ms": hs_stats,
            "app_response_ms": app_stats,
            "dns_rtt_ms": _latency_stats(dns_rtts),
        },
        "anomalies": anomalies[:15],
        "top_flows": top_flows,
        "verdict_facts": verdict_facts[:6],
    }
    return _bounded(payload)


def inspect(
    file_path: Path,
    *,
    file_id: str,
    filename: str,
    stream_id: int | None = None,
    protocol: str | None = None,
    ip: str | None = None,
    port: int | None = None,
    anomaly_only: bool = False,
    frame_start: int | None = None,
    frame_end: int | None = None,
    display_filter: str | None = None,
    limit: int = DEFAULT_INSPECT_LIMIT,
) -> dict[str, Any]:
    """Filtered frame-level drill-down with transparent Wireshark display filter."""
    bounded_limit = max(1, min(int(limit or DEFAULT_INSPECT_LIMIT), MAX_INSPECT_LIMIT))
    effective_filter = _build_filter(
        stream_id=stream_id,
        protocol=protocol,
        ip=ip,
        port=port,
        anomaly_only=anomaly_only,
        frame_start=frame_start,
        frame_end=frame_end,
        display_filter=display_filter,
    )
    rows, scan_truncated = _run_tshark_fields(
        file_path, _INSPECT_FIELDS, display_filter=effective_filter, max_frames=5000
    )

    frames: list[dict[str, Any]] = []
    max_len_seen = 0
    for r in rows[:bounded_limit]:
        (
            f_num_s, f_rel_s, f_len_s, proto_col,
            ip_src, ip_dst, ip6_src, ip6_dst, ip_ttl_s, ip6_hlim_s,
            tcp_stream_s, tcp_sp, tcp_dp, _tcp_flags_str, tcp_flags_s,
            tcp_seq, tcp_ack, tcp_win, tcp_len, ack_rtt_s,
            udp_sp, udp_dp, expert_msg, col_info,
        ) = r
        f_len = _int_or_none(f_len_s) or 0
        if f_len > max_len_seen:
            max_len_seen = f_len
        src_ip = ip_src or ip6_src
        dst_ip = ip_dst or ip6_dst
        sp = tcp_sp or udp_sp
        dp = tcp_dp or udp_dp
        rel_s = _float_or_none(f_rel_s)
        item: dict[str, Any] = {
            "frame": _int_or_none(f_num_s) or 0,
            "rel_ms": round(rel_s * 1000.0, 2) if rel_s is not None else 0.0,
            "src": _format_endpoint(src_ip, sp),
            "dst": _format_endpoint(dst_ip, dp),
            "proto": (proto_col or "UNKNOWN").upper(),
            "len": f_len,
        }
        ttl = _int_or_none(ip_ttl_s or ip6_hlim_s)
        if ttl is not None:
            item["ttl"] = ttl
        if tcp_stream_s:
            item["stream"] = _int_or_none(tcp_stream_s)
        flags_txt = _flags_label(_int_or_none(tcp_flags_s))
        if flags_txt:
            item["flags"] = flags_txt
        if tcp_seq:
            item["seq"] = _int_or_none(tcp_seq)
        if tcp_ack:
            item["ack"] = _int_or_none(tcp_ack)
        if tcp_win:
            item["win"] = _int_or_none(tcp_win)
        if tcp_len:
            item["payload_len"] = _int_or_none(tcp_len)
        rtt = _float_or_none(ack_rtt_s)
        if rtt is not None and rtt >= 0:
            item["rtt_ms"] = round(rtt * 1000.0, 2)
        if expert_msg:
            item["expert"] = redact_text(expert_msg, max_len=120)
        if col_info:
            item["info"] = redact_text(col_info, max_len=140)
        frames.append(item)

    payload: dict[str, Any] = {
        "file": {"file_id": file_id, "name": filename},
        "filter_applied": effective_filter or "(all frames)",
        "matched_total": len(rows),
        "returned": len(frames),
        "truncated": scan_truncated or len(rows) > len(frames),
        "max_frame_len": max_len_seen,
        "frames": frames,
    }
    return _bounded(payload)


def _extract_compare_packets(
    file_path: Path,
    *,
    display_filter: str | None = None,
) -> list[dict[str, Any]]:
    rows, _ = _run_tshark_fields(
        file_path, _COMPARE_FIELDS, display_filter=display_filter, max_frames=20_000
    )
    packets: list[dict[str, Any]] = []
    for r in rows:
        (
            f_num_s, f_epoch_s, f_rel_s, f_len_s, proto_col,
            ip_src, ip_dst, ip6_src, ip6_dst, ip_ttl_s, ip6_hlim_s, ip_id,
            tcp_sp, tcp_dp, tcp_flags_s, tcp_seq, tcp_len,
            udp_sp, udp_dp, icmp_type, icmp_code, icmp_seq,
        ) = r
        src = ip_src or ip6_src
        dst = ip_dst or ip6_dst
        if not src or not dst:
            continue
        l4 = "TCP" if tcp_sp else ("UDP" if udp_sp else ("ICMP" if icmp_type else (proto_col or "IP").upper()))
        flags_i = _int_or_none(tcp_flags_s) or 0
        flags_core = flags_i & 0x17  # FIN|SYN|RST|ACK
        packets.append(
            {
                "frame": _int_or_none(f_num_s) or 0,
                "epoch": _float_or_none(f_epoch_s),
                "rel_ms": round((_float_or_none(f_rel_s) or 0.0) * 1000.0, 2),
                "len": _int_or_none(f_len_s) or 0,
                "proto": l4,
                "src": src,
                "dst": dst,
                "sp": tcp_sp or udp_sp or "",
                "dp": tcp_dp or udp_dp or "",
                "ttl": _int_or_none(ip_ttl_s or ip6_hlim_s),
                "ip_id": (ip_id or "").lower(),
                "tcp_seq": tcp_seq,
                "tcp_len": tcp_len,
                "flags": _flags_label(flags_i) if l4 == "TCP" else "",
                "flags_core": flags_core,
                "icmp_type": icmp_type,
                "icmp_seq": icmp_seq,
            }
        )
    return packets


def _exact_sig(pkt: dict[str, Any]) -> tuple[Any, ...]:
    if pkt["proto"] == "TCP":
        return ("TCP", pkt["src"], pkt["dst"], pkt["sp"], pkt["dp"], pkt["tcp_seq"], pkt["tcp_len"], pkt["flags_core"])
    if pkt["proto"] == "ICMP":
        return ("ICMP", pkt["src"], pkt["dst"], pkt["icmp_type"], pkt["icmp_seq"], pkt["ip_id"], pkt["len"])
    return (pkt["proto"], pkt["src"], pkt["dst"], pkt["sp"], pkt["dp"], pkt["ip_id"], pkt["len"])


def _nat_sig(pkt: dict[str, Any]) -> tuple[Any, ...]:
    """NAT-tolerant signature when source/dest IP or port was rewritten in transit."""
    if pkt["proto"] == "TCP":
        return ("TCP", pkt["dp"], pkt["tcp_seq"], pkt["tcp_len"], pkt["flags_core"], pkt["len"])
    if pkt["proto"] == "ICMP":
        return ("ICMP", pkt["icmp_type"], pkt["icmp_seq"], pkt["ip_id"], pkt["len"])
    return (pkt["proto"], pkt["dp"], pkt["ip_id"], pkt["len"])


def _align_packet_lists(
    src_pkts: list[dict[str, Any]],
    dst_pkts: list[dict[str, Any]],
    sig_fn,
) -> tuple[list[tuple[dict[str, Any], dict[str, Any]]], list[dict[str, Any]], list[dict[str, Any]]]:
    buckets: dict[tuple[Any, ...], list[dict[str, Any]]] = defaultdict(list)
    for p in dst_pkts:
        buckets[sig_fn(p)].append(p)
    matched: list[tuple[dict[str, Any], dict[str, Any]]] = []
    only_src: list[dict[str, Any]] = []
    for p in src_pkts:
        q = buckets.get(sig_fn(p))
        if q:
            matched.append((p, q.pop(0)))
        else:
            only_src.append(p)
    only_dst: list[dict[str, Any]] = []
    for leftover in buckets.values():
        only_dst.extend(leftover)
    only_dst.sort(key=lambda x: x["frame"])
    return matched, only_src, only_dst


def compare(
    source_path: Path,
    target_path: Path,
    *,
    source_file_id: str,
    source_name: str,
    target_file_id: str,
    target_name: str,
    ip: str | None = None,
    port: int | None = None,
    protocol: str | None = None,
) -> dict[str, Any]:
    """Align two captures (e.g. client-side vs server/firewall-side) to isolate mid-path loss."""
    flt = _build_filter(ip=ip, port=port, protocol=protocol)
    src_pkts = _extract_compare_packets(source_path, display_filter=flt)
    dst_pkts = _extract_compare_packets(target_path, display_filter=flt)

    nat_detected = False
    matched, only_src, only_dst = _align_packet_lists(src_pkts, dst_pkts, _exact_sig)
    if not matched and src_pkts and dst_pkts:
        # Retry with NAT-tolerant signature (when firewall rewrote src/dst IP)
        nat_matched, nat_only_src, nat_only_dst = _align_packet_lists(src_pkts, dst_pkts, _nat_sig)
        if nat_matched:
            matched, only_src, only_dst = nat_matched, nat_only_src, nat_only_dst
            nat_detected = True

    ttl_deltas = [
        b["ttl"] - a["ttl"]
        for a, b in matched
        if a["ttl"] is not None and b["ttl"] is not None
    ]
    ttl_delta_median: int | None = None
    if ttl_deltas:
        ttl_deltas.sort()
        ttl_delta_median = ttl_deltas[len(ttl_deltas) // 2]

    nat_translations: list[str] = []
    if nat_detected:
        seen_nat: set[tuple[str, str]] = set()
        for a, b in matched:
            pair = (f"{a['src']}→{a['dst']}", f"{b['src']}→{b['dst']}")
            if pair[0] != pair[1] and pair not in seen_nat:
                seen_nat.add(pair)
                nat_translations.append(f"{pair[0]}  ==>  {pair[1]}")
            if len(nat_translations) >= 6:
                break

    matched_lens = [a["len"] for a, _ in matched]
    dropped_lens = [p["len"] for p in only_src]
    size_profile = {
        "matched_avg_len": round(sum(matched_lens) / len(matched_lens), 1) if matched_lens else None,
        "matched_max_len": max(matched_lens) if matched_lens else None,
        "dropped_avg_len": round(sum(dropped_lens) / len(dropped_lens), 1) if dropped_lens else None,
        "dropped_max_len": max(dropped_lens) if dropped_lens else None,
        "large_packet_drop_suspected": bool(
            matched_lens
            and dropped_lens
            and min(dropped_lens) >= 1200
            and max(matched_lens) < min(dropped_lens)
        ),
    }

    total_src = len(src_pkts)
    loss_pct = round(len(only_src) * 100.0 / max(total_src, 1), 2) if total_src else 0.0

    verdict_facts: list[str] = []
    verdict_facts.append(
        f"源端（{source_name}）共 {total_src} 包，对端（{target_name}）共 {len(dst_pkts)} 包；"
        f"双端匹配 {len(matched)} 包，仅源端出现（正向丢失）{len(only_src)} 包（丢包率 {loss_pct}%），"
        f"仅对端出现 {len(only_dst)} 包。"
    )
    if ttl_delta_median is not None:
        if ttl_delta_median < 0:
            verdict_facts.append(f"匹配包 TTL 变化中位数为 {ttl_delta_median}（两端之间经过约 {abs(ttl_delta_median)} 跳三层转发）。")
        elif ttl_delta_median == 0:
            verdict_facts.append("匹配包 TTL 未递减（Δ=0，两端位于同一二层广播域或透传设备两侧）。")
    if size_profile["large_packet_drop_suspected"]:
        verdict_facts.append(
            f"丢失包全部为大包（最小 {min(dropped_lens)} B / 最大 {max(dropped_lens)} B），"
            f"而双端通过包最大仅 {max(matched_lens)} B，高度指向路径 MTU 黑洞。"
        )
    if nat_detected and nat_translations:
        verdict_facts.append(f"检测到 NAT 地址改写（{nat_translations[0]}），已按序列特征完成穿透对齐。")

    def _compact(p: dict[str, Any]) -> dict[str, Any]:
        return {
            "frame": p["frame"],
            "rel_ms": p["rel_ms"],
            "proto": p["proto"],
            "src": _format_endpoint(p["src"], p["sp"]),
            "dst": _format_endpoint(p["dst"], p["dp"]),
            "len": p["len"],
            "ttl": p["ttl"],
            "flags": p["flags"] or None,
        }

    payload: dict[str, Any] = {
        "source": {"file_id": source_file_id, "name": source_name, "packets": total_src},
        "target": {"file_id": target_file_id, "name": target_name, "packets": len(dst_pkts)},
        "filter_applied": flt or "(all IP packets)",
        "matched_count": len(matched),
        "only_in_source_count": len(only_src),
        "only_in_target_count": len(only_dst),
        "loss_rate_pct": loss_pct,
        "ttl_delta": ttl_delta_median,
        "nat_detected": nat_detected,
        "nat_translations": nat_translations,
        "size_profile": size_profile,
        "sample_dropped_frames": [_compact(p) for p in only_src[:12]],
        "sample_return_dropped_frames": [_compact(p) for p in only_dst[:10]],
        "verdict_facts": verdict_facts,
    }
    return _bounded(payload)
