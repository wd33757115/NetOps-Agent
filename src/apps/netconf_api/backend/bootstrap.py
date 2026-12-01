"""Initial data: the shipped seed definitions and standard mappings, published as system versions."""

from . import service


def initialize():
    with service.sessions() as session:
        added = service.import_seeds(session)
        added_std = service.import_standard_seeds(session)
    print(f"[OK] netconf-api seed definitions: {', '.join(added) or 'unchanged'}", flush=True)
    print(
        f"[OK] netconf-api standard mappings: {', '.join(added_std) or 'unchanged'}",
        flush=True,
    )
