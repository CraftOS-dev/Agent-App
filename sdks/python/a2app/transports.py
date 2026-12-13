"""Reading an app's transports (spec/v0_2/transports.md): the order it asks
agents to try, and where its MCP endpoint is. Mirrors ``transports.ts`` in
``@a2app/sdk``.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional
from urllib.parse import quote, urlsplit

TRANSPORTS = ("cli", "mcp", "http")


def transport_order(identity: Optional[Dict[str, Any]], declared: Any = None) -> List[str]:
    """The order to try an app's transports in.

    ``identity`` is what the running app publishes. ``declared`` is its
    manifest's ``transports``, for a caller that has the app's files: an app
    whose adapter predates transports publishes none, and its manifest still
    says what it asks for. MCP is left out when the app serves no endpoint for
    it, whatever the order says.
    """
    published = identity.get("transports") if identity else None
    order = _usable(published) or _usable(declared) or list(TRANSPORTS)
    reachable = [t for t in order if t != "mcp" or _mcp_path(identity) is not None]
    # A list of `mcp` alone, on an app that does not serve it, leaves nothing:
    # the CLI and the wire it speaks are always there.
    return reachable or ["cli", "http"]


def mcp_endpoint(base_url: str, identity: Optional[Dict[str, Any]]) -> Optional[str]:
    """The URL of an app's MCP endpoint, or None when it serves none.

    ``mcpUrl`` is the app's own text, and a credential follows it. So it is used
    only as a path on the origin the app was reached at: a full URL, or a
    scheme-relative ``//host``, would send the credential somewhere else.
    """
    path = _mcp_path(identity)
    if path is None:
        return None
    origin = _origin(base_url)
    # What a URL parser reads: no tab or newline anywhere, no trailing space. So
    # `/<tab>/host` is `//host`, which the check above could not see.
    path = re.sub(r"[\t\n\r]", "", re.sub(r"[\x00-\x20]+$", "", path))
    if _names_a_host(path):
        return None
    return origin + _normalized(path)


def _usable(value: Any) -> Optional[List[str]]:
    """The list, when it is a declaration of transports; a malformed one reads
    as none, so a reader that meets one still has an order to follow."""
    if not isinstance(value, (list, tuple)) or len(value) == 0:
        return None
    if any(not isinstance(t, str) or t not in TRANSPORTS for t in value):
        return None
    return list(value) if len(set(value)) == len(value) else None


def _mcp_path(identity: Optional[Dict[str, Any]]) -> Optional[str]:
    value = identity.get("mcpUrl") if identity else None
    if not isinstance(value, str) or len(value) < 2 or value[0] != "/" or _names_a_host(value):
        return None
    return value


def _names_a_host(path: str) -> bool:
    # A backslash is a slash to a URL parser, so `/\host` is `//host`.
    return path[1:2] in ("/", "\\")


def _origin(base_url: str) -> str:
    parts = urlsplit(base_url.strip())
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError(f"{base_url!r} is not an http(s) URL")
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    if parts.port in (None, 443 if parts.scheme == "https" else 80):
        return f"{parts.scheme}://{host}"
    return f"{parts.scheme}://{host}:{parts.port}"


def _normalized(path: str) -> str:
    """The path as a URL parser writes it, so what is sent is what was checked:
    dot segments folded, backslashes as slashes, the rest percent-encoded."""
    path = re.sub("[\ud800-\udfff]", "�", path)
    path, hash_mark, fragment = path.partition("#")
    path, question_mark, query = path.partition("?")
    out: List[str] = []
    segments = path.replace("\\", "/").split("/")[1:]
    for i, segment in enumerate(segments):
        plain = re.sub("%2e", ".", segment, flags=re.IGNORECASE)
        if plain not in (".", ".."):
            out.append(quote(segment, safe="!$%&'()*+,/:;=@[]_|~"))
            continue
        if plain == ".." and out:
            out.pop()
        if i == len(segments) - 1:
            out.append("")
    return (
        "/" + "/".join(out)
        + question_mark + quote(query, safe="!$%&()*+,/:;=?@[\\]^_`{|}~")
        + hash_mark + quote(fragment, safe="!#$%&'()*+,/:;=?@[\\]^_{|}~")
    )
