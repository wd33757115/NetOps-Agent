"""P1-3 command matrix (policy tests, not device-version interoperability claims).

One dialect-agnostic table: the command text alone decides. The known CLI grammars
of the probe commands remain as variants, and a command bounded under any variant
passes, normalized in that variant's flag names.

Command                              Level
dis version / sh version             L1 (canonical display / show)
display/show ... | include/begin/count L1 (filter argument case preserved)
ping <host>                          L2 (bare probes go as typed — every CLI's
                                     own defaults are bounded; typed options are
                                     normalized in their grammar's flag names with
                                     the remaining budgets injected;
                                     each dialect's grammar parses, first bounded
                                     variant wins and fixes the normalization)
tracert <host>                       L2 (per-hop probes, timeout and hop cap)
traceroute <host>                    L3 (no verified portable bounded syntax)
display diagnostic-information       L3
show tech-support / debug            L3
terminal monitor / unknown command   L3
conf t / sys / reset / wr / delete   L4
redirection / shell / multiline      L4
out-of-range or duplicate probe args L4
wrong/missing required VRF           L4

No SSH is performed.
"""

import socket
from copy import deepcopy
from dataclasses import FrozenInstanceError
from pathlib import Path

import pytest
import yaml

from src.platform.device_access import command_policy as policy

# The read-only heads and probe grammars apply to every device alike.
QUERIES = ["display", "show"]


@pytest.mark.parametrize("head", QUERIES)
@pytest.mark.parametrize(
    "suffix",
    [
        "version",
        "interface",
        "interface Ethernet1/1",
        "arp",
        "lldp neighbors",
        "ip route",
        "vlan",
        "clock",
        "logging",
        "running-config",
        "version | include VERSION",
        "version | begin Uptime",
        "interface | count",
        "interface | include DOWN | count",
        "version | include reboot",
    ],
)
def test_read_queries(head, suffix):
    assert policy.classify(f"{head} {suffix}").level == "L1"


@pytest.mark.parametrize(
    "command",
    [
        "system-view",
        "sys",
        "configure terminal",
        "conf t",
        "config t",
        "reset counters",
        "reboot",
        "reb",
        "reload",
        "rel",
        "save",
        "sa",
        "write memory",
        "wr",
        "delete flash:config",
        "del file",
        "format flash:",
        "copy running-config startup-config",
        "rename old new",
        "mkdir test",
        "undo shutdown",
        "shutdown",
        "clear counters",
        "erase startup-config",
        "no shutdown",
        "do reload",
        "bash",
        "run bash",
        "python",
        "tclsh",
        "guestshell run bash",
    ],
)
def test_mutations_and_abbreviations_never_reach_approval(command):
    assert policy.classify(command).level == "L4"


@pytest.mark.parametrize(
    "tail",
    [
        "; reboot",
        "\nreboot",
        "\rreload",
        "\r\nreset",
        "\x00",
        "\x1b[A",
        "\x08",
        "\u200b",
        "\u2028reboot",
        "\u2029reload",
        "\x85save",
        "\vsave",
        "\fsave",
        " > file",
        " >> file",
        " < input",
        " && reload",
        " & reload",
        " `reload`",
        " $(reload)",
        " | redirect file",
        " | red file",
        " | tee file",
        " | append file",
        " || reload",
        " | bash",
        " |",
        " | count extra",
        " | include",
        " | begin",
    ],
)
def test_injection_redirection_and_invalid_filters(tail):
    for head in QUERIES:
        assert policy.classify(f"{head} version{tail}").level == "L4"


def test_normalization_keeps_argument_case_and_is_idempotent():
    for alias, head in (("DIS", "display"), ("SH", "show")):
        decision = policy.classify(
            f"  {alias}\tinterface\u00a0Eth1/1\u202f | INCLUDE\tCaseSensitive "
        )
        assert decision == policy.Decision(
            "L1", "read_only_query", f"{head} interface Eth1/1 | include CaseSensitive"
        )
        assert policy.classify(decision.normalized) == decision


@pytest.mark.parametrize(
    "command",
    [
        "debug all",
        "debugging all",
        "terminal monitor",
        "enable",
        "some-unknown-command",
        "ping",
        "show",
        "display",
        "show version ?",
    ],
)
def test_unknown_interactive_and_approval_commands(command):
    assert policy.classify(command).level == "L3"


@pytest.mark.parametrize(
    "command",
    [
        "dis diagnostic-information",
        "dis diag",
        "display diag",
        "display diagnostic-information",
        "sh tech-support",
        "sh te",
        "SHOW TECH-SUPPORT",
        "sh tech",
    ],
)
def test_expensive_queries_and_abbreviations_need_approval(command):
    assert policy.classify(command).level == "L3"


@pytest.mark.parametrize(
    "command",
    [
        "dis diag diagnostic.txt",
        "display diagnostic-information flash:/out",
        "sh tech-support file output",
        "sh te bootflash:output",
    ],
)
def test_diagnostic_file_output_cannot_be_approved(command):
    assert policy.classify(command).level == "L4"


# The probe grammars the unified table ships, one per known CLI dialect.
PING = [
    ("-c", "-s", "-t", "before", 2000),
    ("repeat", "size", "timeout", "after", 2),
    ("count", "packet-size", "timeout", "after", 2),
]


def probe_command(layout, options):
    return f"ping {options} 10.0.0.1" if layout == "before" else f"ping 10.0.0.1 {options}"


def test_bare_probe_is_sent_as_typed():
    # A bare probe names no option of any grammar, so no dialect owns its
    # normalization: it goes to the device as typed and runs with that CLI's own
    # bounded defaults. Injecting the first variant's flags would execute another
    # CLI's syntax.
    decision = policy.classify("ping 10.0.0.1")
    assert decision == policy.Decision("L2", "bounded_probe", "ping 10.0.0.1")
    assert policy.classify("ping 10.0.0.1") == decision
    assert policy.classify("tracert 10.0.0.1") == policy.Decision(
        "L2", "bounded_probe", "tracert 10.0.0.1"
    )


@pytest.mark.parametrize("count,size,timeout,layout,limit", PING)
@pytest.mark.parametrize(
    "case",
    [
        "max",
        "count-high",
        "count-zero",
        "size-high",
        "timeout-high",
        "negative",
        "float",
        "infinite",
        "duplicate",
        "missing",
        "unknown",
    ],
)
def test_probe_parameter_limits(count, size, timeout, layout, limit, case):
    opts, level = {
        "max": (f"{count} 5 {size} 1500 {timeout} {limit}", "L2"),
        "count-high": (f"{count} 6", "L4"),
        "count-zero": (f"{count} 0", "L4"),
        "size-high": (f"{size} 1501", "L4"),
        "timeout-high": (f"{timeout} {limit + 1}", "L4"),
        "negative": (f"{count} -1", "L4"),
        "float": (f"{count} 1.0", "L4"),
        "infinite": (f"{count} unlimited", "L4"),
        "duplicate": (f"{count} 1 {count} 5", "L4"),
        "missing": (f"{count}", "L4"),
        "unknown": ("unknown-option 5", "L3"),
    }[case]
    assert policy.classify(probe_command(layout, opts)).level == level


@pytest.mark.parametrize(
    "command,normalized",
    [
        (
            "ping -vpn-instance Blue -a 10.0.0.2 10.0.0.1",
            "ping -c 3 -s 56 -t 2000 -a 10.0.0.2 -vpn-instance Blue 10.0.0.1",
        ),
        ("ping -vpn-instance Blue 10.0.0.1", "ping -c 3 -s 56 -t 2000 -vpn-instance Blue 10.0.0.1"),
        # The vrf prefix and ip marker are not options: with none typed, the probe
        # goes as typed.
        ("ping vrf Blue ip 10.0.0.1", "ping vrf Blue 10.0.0.1"),
        ("ping 10.0.0.1 vrf Blue", "ping 10.0.0.1 count 3 packet-size 56 timeout 2 vrf Blue"),
    ],
)
def test_required_vrf_is_explicit_case_sensitive_and_never_inferred(command, normalized):
    assert policy.classify(command, required_vrf="Blue") == policy.Decision(
        "L2", "bounded_probe", normalized
    )
    assert policy.classify(command, required_vrf="blue").level == "L4"
    assert policy.classify("ping 10.0.0.1", required_vrf="Blue").level == "L4"
    assert policy.classify(normalized, required_vrf="Blue").normalized == normalized


@pytest.mark.parametrize(
    "target",
    [
        "ipv6",
        "224.0.0.1",
        "255.255.255.255",
        "0.0.0.0",
        "999.1.1.1",
        "https://example.com",
        "-f",
        "2001:db8::1",
    ],
)
def test_unverified_target_forms_do_not_auto_execute(target):
    assert policy.classify("ping " + target).level not in {"L0", "L1", "L2"}


def test_trace_caps_and_millisecond_units():
    # An optioned tracert keeps its grammar's budget defaults in the output.
    decision = policy.classify("tracert -q 1 10.0.0.1")
    assert decision.level == "L2" and "-q 1 -w 2000 -m 30" in decision.normalized
    for option in ["-q 6", "-w 2001", "-m 31", "-m 0", "-q 2 -q 3"]:
        assert policy.classify(f"tracert {option} 10.0.0.1").level == "L4"
    assert policy.classify("tracert -q 5 -w 1 -m 1 10.0.0.1").level == "L2"
    # The VRP grammar adds a bounded packet size.
    assert policy.classify("tracert -s 1500 10.0.0.1").level == "L2"
    assert policy.classify("tracert -s 1501 10.0.0.1").level == "L4"


def test_trace_without_verified_budget_grammar_requires_review():
    assert policy.classify("traceroute 10.0.0.1").level == "L3"


@pytest.mark.parametrize("command", [None, "", "  ", "a" * 4097, "| count", "ｒｅｌｏａｄ"])
def test_invalid_command_fails_closed(command):
    assert policy.classify(command).level == "L4"


def test_no_io_after_startup(monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("classify must not perform I/O")

    monkeypatch.setattr(Path, "read_text", forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(yaml, "load", forbidden)
    assert policy.classify("sh version").level == "L1"
    assert policy.classify("dis version").level == "L1"
    assert policy.classify("ping router.example.test").level == "L2"


def test_decisions_and_compiled_configuration_are_immutable():
    decision = policy.classify("show version")
    with pytest.raises(FrozenInstanceError):
        decision.level = "L0"
    with pytest.raises(TypeError):
        policy._RULES.probes["ping"][0].options["-c"] = policy.Option("count")
    with pytest.raises(TypeError):
        policy._RULES.aliases["reload"] = "show"


def test_yaml_duplicate_keys_and_invalid_limits_fail_at_load():
    with pytest.raises(ValueError, match="Duplicate"):
        yaml.load("aliases:\n  sh: show\n  sh: show", Loader=policy._UniqueLoader)
    raw = yaml.safe_load(Path("src/platform/device_access/policy_rules/commands.yaml").read_text())
    for mutate in [
        lambda d: d["probes"]["ping"][0]["options"]["-t"].update(max=3000),
        lambda d: d["aliases"].update(ping="show"),
        lambda d: d["probes"]["ping"][0]["options"].pop("-c"),
        lambda d: d.update(readonly=["show", "dir", "configure"]),
        lambda d: d.update(unknown_field=True),
        lambda d: d["probes"].update(ping=[]),
    ]:
        data = deepcopy(raw)
        mutate(data)
        with pytest.raises(ValueError):
            policy._compile(data)
