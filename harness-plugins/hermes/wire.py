"""Operating an app without the `a2app` CLI (spec/v0_2/transports.md): over its
MCP server or over HTTP, in the order the app asks for.

A port of the TypeScript engine's `wire.ts`, standard library only. The plugin
is the agent's transport, so the plugin follows the order. An app that puts MCP
or HTTP first is operated that way; any other one through the CLI, and through
the first of the rest when the CLI is not installed. A refusal is the app's
answer on all of them, so nothing here tries the next transport because one
said no.

It holds what the CLI would hold, and no more: `A2APP_TOKEN` (for the app
`A2APP_APP` names), the credential `a2app <app> login` stored, else the app's
own `.agent-token`. A token is sent only after the app at that address has said,
without it, that it is the app expected.

It imports nothing from the engine, which loads it.
"""
from __future__ import annotations

import http.client
import json
import os
import re
import time
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import quote, urlencode, urlsplit

DEFAULT_ORDER = ("cli", "mcp", "http")
PROTOCOL = "2025-11-25"

# What a tool call comes to, as the CLI says it: exit code, stdout, stderr.
Result = tuple[int, str, str]
# How the app answered one request: its HTTP status, and its JSON.
Answer = tuple[int, Any]
# One request over the transport that was chosen, as both say it:
# send(method, path, tool, args, query=, body=, headers=). HTTP takes the path
# and the keywords, MCP takes the tool and its arguments.
Send = Callable[..., Answer]


class CliMissing(Exception):
    """The CLI is not installed: nothing ran. The message is what to do about it."""


class Unaddressable(Exception):
    """An id or a name that no path can carry."""


@dataclass(frozen=True)
class App:
    base_url: str
    app_id: str
    token: str | None = field(repr=False)
    mcp_url: str | None
    order: tuple[str, ...]


def _read_json(*path: str) -> dict | None:
    try:
        with open(os.path.join(*path), encoding="utf-8", errors="replace") as fh:
            value = json.load(fh)
    except (OSError, ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def _home() -> str:
    override = os.environ.get("A2APP_HOME", "")
    return os.path.abspath(override) if override.strip() else os.path.join(os.path.expanduser("~"), ".a2app")


def segment(value: str) -> str:
    """One path segment: ids and names are the app's text."""
    if value in ("", ".", ".."):
        raise Unaddressable(f'"{value}" cannot be addressed over HTTP')
    return quote(value, safe="!*'()")


def _is_address(directory: str) -> bool:
    return re.match(r"https?://", directory, re.IGNORECASE) is not None


def _order_of(declared: Any) -> tuple[str, ...]:
    listed = tuple(t for t in declared if t in DEFAULT_ORDER) if isinstance(declared, list) else ()
    return listed or DEFAULT_ORDER


def _directory_of(directory: str, cwd: str | None) -> str | None:
    """The app's directory, when `directory` names one on this machine. A
    relative one is the calling session's, as it is for the CLI."""
    if _is_address(directory):
        return None
    path = os.path.join(cwd or os.getcwd(), directory)
    if directory and os.path.isfile(os.path.join(path, "manifest.json")):
        return os.path.abspath(path)
    apps = (_read_json(_home(), "registry.json") or {}).get("apps")
    apps = [app for app in apps if isinstance(app, dict)] if isinstance(apps, list) else []
    # A name two apps have names neither.
    hits = [app for app in apps if app.get("id") == directory] or [app for app in apps if app.get("name") == directory]
    return hits[0]["path"] if len(hits) == 1 and isinstance(hits[0].get("path"), str) else None


def _origin(url: str) -> str:
    """Scheme, host and port, as credentials are stored under. ValueError for
    what is not an http(s) address."""
    parts = urlsplit(url)
    host = parts.hostname
    if parts.scheme not in ("http", "https") or not host:
        raise ValueError("not an http(s) address")
    host = f"[{host}]" if ":" in host else host
    default = 443 if parts.scheme == "https" else 80
    return f"{parts.scheme}://{host}" + (f":{parts.port}" if parts.port not in (None, default) else "")


def _stored_token(origin: str, app_id: str) -> str | None:
    stored = (_read_json(_home(), "credentials.json") or {}).get("credentials")
    here = [c for c in stored if isinstance(c, dict) and c.get("origin") == origin] if isinstance(stored, list) else []
    hits = [c for c in here if c.get("appId") == app_id] or [c for c in here if "appId" not in c]
    token = hits[0].get("token") if hits else None
    return token if isinstance(token, str) else None


def _pinned_app(origin: str) -> str | None:
    """The app an address is held to, once the CLI has been there."""
    apps = (_read_json(_home(), "known-apps.json") or {}).get("apps")
    known = next((a for a in apps if isinstance(a, dict) and a.get("origin") == origin), {}) if isinstance(apps, list) else {}
    return known["appId"] if isinstance(known.get("appId"), str) else None


# ── One request ──────────────────────────────────────────────────────────────

# Every way a request can fail to get an answer. ValueError is an address or a
# header that cannot be sent.
_LOST = (OSError, http.client.HTTPException, ValueError)

# These two handlers and no others. urllib's own opener also follows redirects,
# taking the credential with it, and reads the environment's proxies, which
# cannot reach this machine's loopback. Without them every status, a redirect
# included, comes back as the answer.
_opener = urllib.request.OpenerDirector()
_opener.add_handler(urllib.request.HTTPHandler())
_opener.add_handler(urllib.request.HTTPSHandler())

_REDIRECTS = (301, 302, 303, 307, 308)


def _fetch(url: str, timeout: float, method: str = "GET", headers: dict | None = None, body: Any = None) -> Answer:
    until = time.monotonic() + timeout
    data = None if body is None else json.dumps(body).encode("ascii")
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    with _opener.open(request, timeout=timeout) as response:
        if response.status in _REDIRECTS:
            raise OSError("it answered with a redirect, which is not followed")
        return response.status, _body(response, until)


def _body(response: Any, until: float) -> Any:
    """The answer's JSON: None when it is not JSON, or was lost on the way."""
    raw = bytearray()
    try:
        # The socket's own timeout starts again with every read.
        while chunk := response.read1(65536):
            raw += chunk
            if time.monotonic() > until:
                return None
        return json.loads(raw.decode("utf-8-sig", "replace"))
    except (*_LOST, RecursionError):
        return None


def _identity_of(base_url: str) -> dict | None:
    for path in ("/.well-known/a2app.json", "/api/_a2app"):
        try:
            status, doc = _fetch(base_url + path, 5)
        except _LOST:
            continue  # not answering there
        if 200 <= status < 300 and isinstance(doc, dict) and doc.get("a2app") is True:
            return doc
    return None


def _find(directory: str, cwd: str | None) -> App | str:
    """The app as it answers now, or why it cannot be reached."""
    local = _directory_of(directory, cwd)
    expected = own = None
    if local is not None:
        manifest = _read_json(local, "manifest.json") or {}
        expected = manifest["id"] if isinstance(manifest.get("id"), str) else None
        # A candidate takes all operate traffic while it is up, as it does for
        # the CLI: test data never reaches the live app.
        dev = _read_json(local, ".a2app", "dev.json")
        port = (manifest if dev is None else dev).get("port")
        url = None if dev is None else dev.get("url")
        if not isinstance(url, str) and (not isinstance(port, int) or isinstance(port, bool)):
            return f"{directory} has no port: serve it first"
        base_url = url if isinstance(url, str) else f"http://127.0.0.1:{port}"
        try:
            with open(os.path.join(local, ".agent-token"), encoding="utf-8", errors="replace") as fh:
                own = fh.read().strip() or None
        except OSError:
            pass  # an app that was never served has none
    elif _is_address(directory):
        base_url = directory.rstrip("/")
    else:
        return f"{directory} is not an Agent App's folder, a registered app or an address"

    try:
        origin = _origin(base_url)
    except ValueError:
        return f"{base_url} is not an address"
    if local is None:
        expected = _pinned_app(origin)
    identity = _identity_of(base_url)
    app = identity.get("app") if identity is not None else None
    app_id = app.get("id") if isinstance(app, dict) else None
    if identity is None or not isinstance(app_id, str):
        return f"nothing answers as an Agent App at {base_url}"
    if expected is not None and app_id != expected:
        return f"{base_url} answers as app {app_id}, not {expected}: nothing was sent to it"

    only = os.environ.get("A2APP_APP", "").strip()
    handed = os.environ.get("A2APP_TOKEN", "").strip() or None
    if handed is not None and only and only != app_id:
        return f"A2APP_TOKEN is for the app {only} (A2APP_APP), and this is {app_id}: nothing was sent"
    path = identity.get("mcpUrl")
    mcp_url = origin + path if isinstance(path, str) and re.match(r"/[^/\\]", path) else None
    return App(base_url, app_id, handed or _stored_token(origin, app_id) or own, mcp_url, _order_of(identity.get("transports")))


def _over_http(app: App, method: str, path: str, _tool: str, _args: dict, *,
               query: dict | None = None, body: Any = None, headers: dict | None = None) -> Answer:
    return _fetch(f"{app.base_url}{path}" + (f"?{urlencode(query)}" if query else ""), 60, method, {
        "Content-Type": "application/json",
        "X-A2App-App": app.app_id,
        "X-A2App-Agent": os.environ.get("A2APP_AGENT", "plugin"),
        **({"X-A2App-Token": app.token} if app.token is not None else {}),
        **(headers or {}),
    }, body)


def _over_mcp(app: App, _method: str, _path: str, tool: str, args: dict, **_http: Any) -> Answer:
    status, reply = _fetch(app.mcp_url or "", 60, "POST", {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL,
        **({"Authorization": f"Bearer {app.token}"} if app.token is not None else {}),
    }, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})
    reply_doc = reply if isinstance(reply, dict) else {}
    result = reply_doc.get("result")
    if not isinstance(result, dict):
        error = reply_doc.get("error")
        data = error.get("data") if isinstance(error, dict) else None
        return 400 if status < 300 else status, next((doc for doc in (data, error) if doc is not None), reply)
    content = result.get("content")
    first = content[0] if isinstance(content, list) and content else None
    text = first.get("text") if isinstance(first, dict) else None
    text = text if isinstance(text, str) else "null"
    try:
        doc = json.loads(text)
    except (ValueError, RecursionError):
        doc = {"message": text}
    return 400 if result.get("isError") is True else 200, doc


# ── One tool call ────────────────────────────────────────────────────────────


def _plain(text: str) -> str:
    # An app's JSON may hold a lone surrogate, which the host could not encode.
    return text.encode("utf-8", "replace").decode("utf-8")


def _answer(status: int, doc: Any) -> Result:
    ok = status < 300
    said = doc if isinstance(doc, dict) else {}
    why = next((said[key] for key in ("message", "code") if said.get(key) is not None), f"HTTP {status}")
    stdout = json.dumps(doc, separators=(",", ":"), ensure_ascii=False)
    return 0 if ok else 1, _plain(stdout), "" if ok else _plain(str(why))


def _unreachable(why: str) -> Result:
    return 3, "", why


def _over(transport: str, app: App, call: Callable[[Send], Answer]) -> Result | None:
    """The call over one transport, or None when that one cannot be reached and
    another may be tried."""
    wrote = False

    def send(method: str, path: str, tool: str, args: dict, **http_only: Any) -> Answer:
        nonlocal wrote
        wrote = wrote or method != "GET"
        over = _over_mcp if transport == "mcp" else _over_http
        return over(app, method, path, tool, args, **http_only)

    try:
        return _answer(*call(send))
    except Unaddressable as exc:
        return 2, "", str(exc)
    except _LOST as exc:
        if not wrote:
            return None
        # Reached and then lost: a write may have happened, so it is not
        # repeated by another route. Only reading moves on. Only an OSError
        # says why: the others quote the request, and it holds the token.
        why = getattr(exc, "reason", exc) if isinstance(exc, OSError) else type(exc).__name__
        return _unreachable(f"{app.base_url} stopped answering: {why}")


def run_operate(cli: Callable[[], Result], directory: str, call: Callable[[Send], Answer], cwd: str | None = None) -> Result:
    """Run one operate call by the first transport of the app's order that can
    be reached. The common case costs nothing: an app on this machine whose
    manifest puts the CLI first, or says nothing, goes straight to it. One that
    is not here is asked for its order first.

    `cli()` runs it over the CLI, or raises CliMissing; `call(send)` makes it
    without: one request, or what takes several. `directory` is the app's
    folder, its registered id or name, or its address."""
    missing = ""

    def over_cli() -> Result | None:
        nonlocal missing
        try:
            return cli()
        except CliMissing as exc:
            missing = str(exc)
            return None

    local = _directory_of(directory, cwd)
    declared = None if local is None else (_read_json(local, "manifest.json") or {}).get("transports")
    order = _order_of(declared)
    if local is not None and order[0] == "cli":
        result = over_cli()
        if result is not None:
            return result
    app = _find(directory, cwd)
    if isinstance(app, str):
        # The CLI says it better, where there is one: it also starts from a dev
        # record, a pin, or a login that this does not know of.
        return over_cli() or _unreachable(f"{missing}\n{app}")
    if not isinstance(declared, list):
        order = app.order
    for transport in (*order, *(t for t in DEFAULT_ORDER if t not in order)):
        if transport == "mcp" and app.mcp_url is None:
            continue
        result = over_cli() if transport == "cli" else _over(transport, app, call)
        if result is not None:
            return result
    return _unreachable(missing)


def run_operation(send: Send, path: list[str], operation: str, fields: dict) -> Answer:
    """Invoke an operation found at `path`. At a record's place the CLI fills in
    the parameter that takes the record, so this does too: the record's own
    screen names it (`targetParam`). `fields.items`, a list of argument
    objects, runs it once per item. A destructive one called by an agent
    answers `approval_required` with `approval.url`, the link a person approves
    it at, and a message that says to send it and make the same call again;
    that call collects the result. No key is sent: there is none."""
    args = fields
    if len(path) == 3:
        # Encoded over MCP too, where a path may also carry a query.
        at = "/".join(map(segment, path))
        status, screen = send("GET", f"/api/_a2app/describe/{at}", "describe", {"path": at})
        if status >= 300:
            return status, screen
        listed = screen.get("operations") if isinstance(screen, dict) else None
        found = [o for o in listed if isinstance(o, dict) and o.get("name") == operation] if isinstance(listed, list) else []
        target = found[0].get("targetParam") if found else None
        if isinstance(target, str) and target not in args:
            args = {**args, target: path[2]}
    return send("POST", f"/api/ops/{segment(operation)}", "run_operation", {"operation": operation, "args": args}, body=args)


def next_task(send: Send, wait_ms: float, capability: str | None) -> Answer:
    """Take the next task the app queued, waiting up to `wait_ms` (`tasks next`)."""
    until = time.monotonic() + wait_ms / 1000
    while True:
        status, listed = send("GET", "/api/_a2app/tasks", "tasks", {"action": "list"}, query={"status": "submitted"})
        if status >= 300:
            return status, listed
        tasks = listed.get("tasks") if isinstance(listed, dict) else None
        for task in tasks if isinstance(tasks, list) else []:
            task_id = task.get("id") if isinstance(task, dict) else None
            if not isinstance(task_id, str):
                continue
            request = task.get("request")
            if capability is not None and (not isinstance(request, dict) or request.get("capability") != capability):
                continue
            status, claimed = send("POST", f"/api/_a2app/tasks/{segment(task_id)}/claim", "tasks", {"action": "claim", "id": task_id}, body={})
            if status < 300:
                return 200, {"ok": True, "task": claimed}
            # Somebody else's by now: the next one.
            if not (isinstance(claimed, dict) and claimed.get("code") == "task_not_claimable"):
                return status, claimed
        left = until - time.monotonic()
        if left <= 0:
            return 200, {"ok": True, "task": None}
        time.sleep(min(2, left))
