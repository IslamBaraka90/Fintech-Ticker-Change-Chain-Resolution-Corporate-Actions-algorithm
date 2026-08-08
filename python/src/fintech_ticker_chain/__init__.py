"""Ticker-change chain resolution — a symbol is an attribute of a listing over an interval.

>>> from fintech_ticker_chain import calculate
>>> calculate(request)["symbol"]      # doctest: +SKIP
'NXT'

Article: https://thefintechbuilder.com/corporate-actions-and-security-master-data/identity-continuity/ticker-change-chain-resolution/
"""

from .core import (
    CHANGE_KINDS,
    DIRECTIONS,
    STATUSES,
    ResolutionError,
    build_chain,
    calculate,
    format_instant,
    normalize_assignments,
    normalize_entities,
    parse_instant,
    prepare,
    resolve_ticker_chain,
    visible_assignments,
)
from .views import (
    join_audit,
    symbol_reuse_scan,
    symbol_timeline,
    verify_master,
)

__all__ = [
    "CHANGE_KINDS",
    "DIRECTIONS",
    "STATUSES",
    "ResolutionError",
    "build_chain",
    "calculate",
    "format_instant",
    "join_audit",
    "normalize_assignments",
    "normalize_entities",
    "parse_instant",
    "prepare",
    "resolve_ticker_chain",
    "symbol_reuse_scan",
    "symbol_timeline",
    "verify_master",
    "visible_assignments",
]

__version__ = "1.0.0"
