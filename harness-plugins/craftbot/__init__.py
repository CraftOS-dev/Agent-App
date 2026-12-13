"""Agent App Framework actions for CraftBot.

CraftBot is Agent-App-native and registers agent tools as **actions** via the
`@action` decorator (importing this module registers them in CraftBot's
ActionRegistry). These actions build, operate, install and import Agent Apps by
shelling the framework CLIs, so anything an agent does over the A2App protocol,
CraftBot can do as an action. An operate action calls the app itself where the
app puts MCP or HTTP first, or `a2app` is not installed. Loaded inside CraftBot, which provides `agent_core`
(the `@action` decorator). Set `A2APP_CLI` (operate, default `a2app`) and
`AGENT_APP_CLI` (build/evolve, default `agent-app`).

The marketplace and import actions keep CraftBot's own names and arguments
(`agent_app_marketplace_list`, `agent_app_marketplace_install`,
`agent_app_inspect`, `agent_app_import`), so CraftBot's skills and agents keep
working once CraftBot runs on this framework. Each runs the same `agent-app`
install pipeline as every other harness; nothing here re-implements it.
"""
import http.client
import json
import os
import re
import subprocess
import time
import urllib.request
from urllib.parse import quote, urlencode, urlsplit

from agent_core import action  # provided by CraftBot's runtime

CLI = os.environ.get("A2APP_CLI", "a2app")
# Build/evolve is a second binary; the operate client rejects build verbs by
# design (framework spec 5.1). Each action names the binary it runs: under the
# walk an operate argv's second element is a module the app chose, so a binary
# inferred from the argv would misroute an app with a module called `validate`.
FRAMEWORK_CLI = os.environ.get("AGENT_APP_CLI", "agent-app")

INSTALL_HINT = (
    "The person installs it with `npm i -g agent-app-framework`, or sets A2APP_CLI / AGENT_APP_CLI. "
    "A running app can be operated without them, over its MCP server or HTTP: the operator skill says how."
)

_OUT = {
    "status": {"type": "string", "example": "success", "description": "'success' or 'error' (mirrors the CLI exit code)."},
    "output": {"type": "string", "description": "The CLI output verbatim (a guard rejection message is returned here)."},
    "exit_code": {"type": "integer", "description": "0 success · 1 rejected · 2 usage · 3 unreachable."},
}
_DIR = {"type": "string", "example": "./my-app", "description": "Agent App project directory."}
_ENTITY = {"type": "string", "example": "contacts", "description": "Entity / collection name."}
_SOURCE = {
    "type": "string",
    "example": "https://github.com/someone/my-agent-app",
    "description": (
        "A .zip path, a local folder path, a GitHub repository (github:<owner>/<repo>[@<ref>][/<path>] or its "
        "https://github.com/... URL), or any git host as git+<url>[#<ref>]."
    ),
}


def _start(exe: str, argv: list) -> tuple:
    """Run one framework CLI with literal argv (no shell). Returns (exit code, stdout, stderr)."""
    cmd = ["node", exe, *argv] if exe.endswith((".js", ".mjs", ".cjs")) else [exe, *argv]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _missing(exe: str) -> str:
    return f"framework CLI not found (looked for {exe!r}). {INSTALL_HINT}"


def _exec(exe: str, argv: list) -> tuple:
    try:
        return _start(exe, argv)
    except FileNotFoundError:
        return 3, "", _missing(exe)


def _result(code: int, stdout: str, stderr: str) -> dict:
    output = (stdout + stderr).strip()
    return {"status": "success" if code == 0 else "error", "output": output or f"(exit {code})", "exit_code": code}


def _build(argv: list) -> dict:
    return _result(*_exec(FRAMEWORK_CLI, argv))


def _json(stdout: str):
    try:
        return json.loads(stdout)
    except ValueError:
        return None


def _why(doc, stdout: str, stderr: str, code: int) -> str:
    """What the CLI said went wrong: its result's `error`, else its diagnostics."""
    if isinstance(doc, dict) and isinstance(doc.get("error"), str):
        return doc["error"]
    return (stderr or stdout).strip() or f"(exit {code})"


def _installed(code: int, stdout: str, stderr: str) -> dict:
    """An install's outcome in CraftBot's shape: the project, and what is still owed."""
    doc = _json(stdout)
    out = {"status": "success" if code == 0 else "error", "exit_code": code, "result": doc}
    if not isinstance(doc, dict):
        out["message"] = _why(doc, stdout, stderr, code)
        return out
    if doc.get("dir"):
        out.update({"project_id": doc.get("id"), "project_path": doc.get("dir"), "url": doc.get("url"), "trust": doc.get("trust")})
    nexts = [str(n) for n in doc.get("next") or []]
    if code == 0:
        where = f" at {doc['url']}" if doc.get("url") else ""
        out["message"] = f"Installed \"{doc.get('name')}\"{where}." + ("" if not nexts else " Still to do: " + "; ".join(nexts))
    elif doc.get("dir"):
        out["message"] = f"Installed at {doc['dir']}, but it does not pass its gate; it stays registered to be fixed. " + "; ".join(nexts)
    elif doc.get("routes"):
        # Not a package: say where it goes instead of forcing it.
        out["message"] = (
            f"{doc.get('reason') or _why(doc, stdout, stderr, code)} It is a {doc.get('kind')} source: "
            f"load the importer skill to {' or '.join(doc['routes'])} it."
        )
    else:
        out["message"] = f"{doc.get('step') or 'install'}: {_why(doc, stdout, stderr, code)}"
    return out


# ── Operating an app without the CLI (spec/v0_2/transports.md) ──
#
# The Hermes plugin's wire.py, small: CraftBot loads this one file. An app that
# puts MCP or HTTP first is operated that way; any other one through the CLI,
# and through the first of the rest when the CLI is not installed. A refusal is
# the app's answer on all of them, so nothing here tries the next transport
# because one said no. A token (`A2APP_TOKEN`, for the app `A2APP_APP` names;
# the one `a2app <app> login` stored; the app's own `.agent-token`) is sent only
# after the app at that address has said, without it, that it is the app expected.

_ORDER = ("cli", "mcp", "http")
# Every way a request can fail to get an answer. ValueError is an address or a
# header that cannot be sent.
_LOST = (OSError, http.client.HTTPException, ValueError)
# These two handlers and no others: urllib's own opener also follows redirects,
# taking the credential with it, and reads the environment's proxies.
_opener = urllib.request.OpenerDirector()
_opener.add_handler(urllib.request.HTTPHandler())
_opener.add_handler(urllib.request.HTTPSHandler())


class _Unaddressable(Exception):
    """An id or a name that no path can carry."""


def _segment(value) -> str:
    """One path segment: ids and names are the app's text."""
    if str(value) in ("", ".", ".."):
        raise _Unaddressable(f'"{value}" cannot be addressed over HTTP')
    return quote(str(value), safe="!*'()")


def _records(entity, *record) -> str:
    """An entity's records, or one of them."""
    return "/".join(["/api/collections", _segment(entity), "records", *map(_segment, record)])


def _read_json(*path) -> dict:
    try:
        with open(os.path.join(*path), encoding="utf-8", errors="replace") as fh:
            value = json.load(fh)
    except (OSError, ValueError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def _home() -> str:
    override = os.environ.get("A2APP_HOME", "")
    return os.path.abspath(override) if override.strip() else os.path.join(os.path.expanduser("~"), ".a2app")


def _order_of(declared) -> tuple:
    return (tuple(t for t in declared if t in _ORDER) if isinstance(declared, list) else ()) or _ORDER


def _is_address(app: str) -> bool:
    return re.match(r"https?://", app, re.IGNORECASE) is not None


def _directory_of(app: str):
    """The app's directory, when `app` names one on this machine."""
    if _is_address(app):
        return None
    if app and os.path.isfile(os.path.join(app, "manifest.json")):
        return os.path.abspath(app)
    known = _read_json(_home(), "registry.json").get("apps")
    known = [row for row in known if isinstance(row, dict)] if isinstance(known, list) else []
    # A name two apps have names neither.
    hits = [row for row in known if row.get("id") == app] or [row for row in known if row.get("name") == app]
    return hits[0]["path"] if len(hits) == 1 and isinstance(hits[0].get("path"), str) else None


def _origin(url: str) -> str:
    """Scheme, host and port, as credentials are stored under. ValueError for what is not an http(s) address."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("not an http(s) address")
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    default = 443 if parts.scheme == "https" else 80
    return f"{parts.scheme}://{host}" + (f":{parts.port}" if parts.port not in (None, default) else "")


def _stored_token(origin: str, app_id: str):
    stored = _read_json(_home(), "credentials.json").get("credentials")
    here = [c for c in stored if isinstance(c, dict) and c.get("origin") == origin] if isinstance(stored, list) else []
    hits = [c for c in here if c.get("appId") == app_id] or [c for c in here if "appId" not in c]
    return hits[0]["token"] if hits and isinstance(hits[0].get("token"), str) else None


def _pinned_app(origin: str):
    """The app an address is held to, once the CLI has been there."""
    apps = _read_json(_home(), "known-apps.json").get("apps")
    known = next((a for a in apps if isinstance(a, dict) and a.get("origin") == origin), {}) if isinstance(apps, list) else {}
    return known["appId"] if isinstance(known.get("appId"), str) else None


def _fetch(url: str, timeout: float, method: str = "GET", headers=None, body=None) -> tuple:
    """One request: (HTTP status, its JSON, or None when it has none)."""
    until = time.monotonic() + timeout
    data = None if body is None else json.dumps(body).encode("ascii")
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    with _opener.open(request, timeout=timeout) as response:
        if response.status in (301, 302, 303, 307, 308):
            raise OSError("it answered with a redirect, which is not followed")
        raw = bytearray()
        try:
            # The socket's own timeout starts again with every read.
            while chunk := response.read1(65536):
                raw += chunk
                if time.monotonic() > until:
                    return response.status, None
            return response.status, json.loads(raw.decode("utf-8-sig", "replace"))
        except (*_LOST, RecursionError):
            return response.status, None


def _find(app: str):
    """The app as it answers now (a dict), or why it cannot be reached (a string)."""
    local, expected, own = _directory_of(app), None, None
    if local is not None:
        manifest = _read_json(local, "manifest.json")
        expected = manifest["id"] if isinstance(manifest.get("id"), str) else None
        # A candidate takes all operate traffic while it is up, as it does for the CLI.
        dev = _read_json(local, ".a2app", "dev.json")
        url, port = dev.get("url"), (dev or manifest).get("port")
        if not isinstance(url, str) and (not isinstance(port, int) or isinstance(port, bool)):
            return f"{app} has no port: serve it first"
        base_url = url if isinstance(url, str) else f"http://127.0.0.1:{port}"
        try:
            with open(os.path.join(local, ".agent-token"), encoding="utf-8", errors="replace") as fh:
                own = fh.read().strip() or None
        except OSError:
            pass  # an app that was never served has none
    elif _is_address(app):
        base_url = app.rstrip("/")
    else:
        return f"{app} is not an Agent App's folder, a registered app or an address"
    try:
        origin = _origin(base_url)
    except ValueError:
        return f"{base_url} is not an address"
    if local is None:
        expected = _pinned_app(origin)
    identity = {}
    for path in ("/.well-known/a2app.json", "/api/_a2app"):
        try:
            status, doc = _fetch(base_url + path, 5)
        except _LOST:
            continue  # not answering there
        if 200 <= status < 300 and isinstance(doc, dict) and doc.get("a2app") is True:
            identity = doc
            break
    app_id = identity["app"].get("id") if isinstance(identity.get("app"), dict) else None
    if not isinstance(app_id, str):
        return f"nothing answers as an Agent App at {base_url}"
    if expected is not None and app_id != expected:
        return f"{base_url} answers as app {app_id}, not {expected}: nothing was sent to it"
    only, handed = os.environ.get("A2APP_APP", "").strip(), os.environ.get("A2APP_TOKEN", "").strip()
    if handed and only and only != app_id:
        return f"A2APP_TOKEN is for the app {only} (A2APP_APP), and this is {app_id}: nothing was sent"
    path = identity.get("mcpUrl")
    return {
        "url": base_url, "id": app_id, "token": handed or _stored_token(origin, app_id) or own,
        "mcp": origin + path if isinstance(path, str) and re.match(r"/[^/\\]", path) else None,
        "order": _order_of(identity.get("transports")),
    }


def _over_http(app: dict, method: str, path: str, _tool: str, _args: dict, query=None, body=None, headers=None) -> tuple:
    return _fetch(app["url"] + path + (f"?{urlencode(query)}" if query else ""), 60, method, {
        "Content-Type": "application/json",
        "X-A2App-App": app["id"],
        "X-A2App-Agent": os.environ.get("A2APP_AGENT", "plugin"),
        **({"X-A2App-Token": app["token"]} if app["token"] else {}),
        **(headers or {}),
    }, body)


def _over_mcp(app: dict, _method: str, _path: str, tool: str, args: dict, **_http) -> tuple:
    status, reply = _fetch(app["mcp"], 60, "POST", {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        **({"Authorization": f"Bearer {app['token']}"} if app["token"] else {}),
    }, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})
    doc = reply if isinstance(reply, dict) else {}
    result = doc.get("result")
    if not isinstance(result, dict):
        error = doc.get("error")
        data = error.get("data") if isinstance(error, dict) else None
        return 400 if status < 300 else status, next((d for d in (data, error) if d is not None), reply)
    content = result.get("content")
    first = content[0] if isinstance(content, list) and content else None
    text = first.get("text") if isinstance(first, dict) else None
    text = text if isinstance(text, str) else "null"
    try:
        said = json.loads(text)
    except (ValueError, RecursionError):
        said = {"message": text}
    return 400 if result.get("isError") is True else 200, said


def _answer(status: int, doc) -> tuple:
    """What the app answered, as the CLI says it: (exit code, stdout, stderr)."""
    said = doc if isinstance(doc, dict) else {}
    why = next((said[key] for key in ("message", "code") if said.get(key) is not None), f"HTTP {status}")
    # An app's JSON may hold a lone surrogate, which the host could not encode.
    out, err = (text.encode("utf-8", "replace").decode("utf-8") for text in (json.dumps(doc, ensure_ascii=False), str(why)))
    return (0, out, "") if status < 300 else (1, f"{out}\n", err)


def _over(transport: str, app: dict, call):
    """The call over one transport, or None when that one cannot be reached and another may be tried."""
    wrote = False

    def send(method, path, tool, args, **http_only):
        nonlocal wrote
        wrote = wrote or method != "GET"
        return (_over_mcp if transport == "mcp" else _over_http)(app, method, path, tool, args, **http_only)

    try:
        return _answer(*call(send))
    except _Unaddressable as exc:
        return 2, "", str(exc)
    except _LOST as exc:
        if not wrote:
            return None
        # Reached and then lost: a write may have happened, so it is not repeated by another route. Only
        # reading moves on. Only an OSError says why: the others quote the request, and it holds the token.
        why = getattr(exc, "reason", exc) if isinstance(exc, OSError) else type(exc).__name__
        return 3, "", f"{app['url']} stopped answering: {why}"


def _operate(argv: list, call) -> dict:
    """Run one operate call by the first transport of the app's order that can be reached. An app on this
    machine whose manifest puts the CLI first, or says nothing, goes straight to it. One that is not here is
    asked for its order first. `call(send)` is the same call without it, where `send(method, path, tool, args, query=, body=, headers=)` is one request: HTTP
    takes the path and the keywords, MCP takes the tool and its arguments."""

    def cli():
        try:
            return _start(CLI, argv)
        except FileNotFoundError:
            return None

    local = _directory_of(argv[0])
    declared = None if local is None else _read_json(local, "manifest.json").get("transports")
    order = _order_of(declared)
    if local is not None and order[0] == "cli":
        result = cli()
        if result is not None:
            return _result(*result)
    app = _find(argv[0])
    if isinstance(app, str):
        # The CLI says it better, where there is one.
        return _result(*(cli() or (3, "", f"{_missing(CLI)}\n{app}")))
    if not isinstance(declared, list):
        order = app["order"]
    for transport in (*order, *(t for t in _ORDER if t not in order)):
        if transport == "mcp" and app["mcp"] is None:
            continue
        result = cli() if transport == "cli" else _over(transport, app, call)
        if result is not None:
            return _result(*result)
    return _result(3, "", _missing(CLI))


def _entities(send) -> tuple:
    """Every entity's name, by module: what the CLI's `data schema` prints."""
    status, root = send("GET", "/api/_a2app/describe", "describe", {})
    if status >= 300:
        return status, root
    listed = root.get("modules") if isinstance(root, dict) else None
    out = {}
    for module in listed if isinstance(listed, list) else []:
        if not isinstance(module, dict) or module.get("access") == "none" or module.get("entities") == 0:
            continue
        name = str(module.get("name"))
        status, screen = send("GET", f"/api/_a2app/describe/{_segment(name)}", "describe", {"path": name, "all": True}, query={"all": "true"})
        if status >= 300:
            return status, screen
        found = screen.get("entities") if isinstance(screen, dict) else None
        out[name] = [e["name"] for e in found if isinstance(e, dict) and "name" in e] if isinstance(found, list) else []
    return 200, {"modules": out}


# The first words `a2app` reads as a command. Kept in lockstep with
# `RESERVED_PATH_SEGMENTS` in `@a2app/rules`.
_COMMAND_WORDS = frozenset({"data", "identity", "whoami", "context", "tasks", "events", "login", "logout"})


def _path_segments(path) -> list:
    """A path split into its segments. A leading `./` is the CLI's way of writing a module with a command's name."""
    text = str(path or "")
    return [p for p in (text[2:] if text.startswith("./") else text).split("/") if p]


def _positionals(path: list) -> list:
    """A path as CLI positionals: a module with a command's name is written `./tasks`, so the CLI reads the
    place, not the command."""
    return [f"./{path[0]}", *path[1:]] if path and path[0] in _COMMAND_WORDS else list(path)


def _run_operation(send, path: list, operation: str, fields: dict) -> tuple:
    """Invoke an operation found at `path`. At a record's place the CLI fills in the parameter that takes the
    record, so this does too: the record's own screen names it (`targetParam`). A destructive one called by an
    agent answers `approval_required` with `approval.url`, the link a person approves it at, and a message that
    says to send it and make the same call again; that call collects the result. No key is sent: there is none."""
    if len(path) == 3:
        # Encoded over MCP too, where a path may also carry a query.
        at = "/".join(map(_segment, path))
        status, screen = send("GET", f"/api/_a2app/describe/{at}", "describe", {"path": at})
        if status >= 300:
            return status, screen
        listed = screen.get("operations") if isinstance(screen, dict) else None
        found = [o for o in listed if isinstance(o, dict) and o.get("name") == operation] if isinstance(listed, list) else []
        target = found[0].get("targetParam") if found else None
        if isinstance(target, str) and target not in fields:
            fields = {**fields, target: path[2]}
    return send("POST", f"/api/ops/{_segment(operation)}", "run_operation", {"operation": operation, "args": fields}, body=fields)


@action(
    name="agent_app_describe",
    description="Read an Agent App's entities, fields, and declared operations.",
    mode="CLI", action_sets=["agent_app"],
    input_schema={"dir": _DIR}, output_schema=_OUT,
)
def agent_app_describe(input_data: dict) -> dict:
    return _operate([str(input_data["dir"]), "data", "schema"], _entities)


@action(
    name="agent_app_list",
    description="List records of an entity (optional filter/sort/limit).",
    mode="CLI", action_sets=["agent_app"],
    input_schema={
        "dir": _DIR, "entity": _ENTITY,
        "filter": {"type": "string", "description": "Filter expression (backend grammar)."},
        "sort": {"type": "string", "description": "Sort field, prefix '-' for descending."},
        "limit": {"type": "integer", "description": "Max rows."},
    },
    output_schema=_OUT,
)
def agent_app_list(input_data: dict) -> dict:
    a = [str(input_data["dir"]), "data", str(input_data["entity"]), "list"]
    if input_data.get("filter"):
        a += ["--filter", str(input_data["filter"])]
    if input_data.get("sort"):
        a += ["--sort", str(input_data["sort"])]
    if input_data.get("limit") is not None:
        a += ["--limit", str(input_data["limit"])]
    asked = {key: str(input_data[key]) for key in ("filter", "sort") if input_data.get(key)}
    limit = {"perPage": input_data["limit"]} if input_data.get("limit") is not None else {}
    return _operate(a, lambda send: send(
        "GET", _records(input_data["entity"]), "list_records", {"entity": str(input_data["entity"]), **asked, **limit}, query={**asked, **limit},
    ))


@action(
    name="agent_app_get",
    description="Fetch one record by id.",
    mode="CLI", action_sets=["agent_app"],
    input_schema={"dir": _DIR, "entity": _ENTITY, "id": {"type": "string", "description": "Record id."}},
    output_schema=_OUT,
)
def agent_app_get(input_data: dict) -> dict:
    entity, record = str(input_data["entity"]), str(input_data["id"])
    return _operate([str(input_data["dir"]), "data", entity, "get", record], lambda send: send(
        "GET", _records(entity, record), "get_record", {"entity": entity, "id": record},
    ))


@action(
    name="agent_app_create",
    description="Create a record; the app's guard validates it and rejections are returned verbatim.",
    mode="CLI", action_sets=["agent_app"], parallelizable=False,
    input_schema={"dir": _DIR, "entity": _ENTITY, "fields": {"type": "object", "description": "field → value map."}},
    output_schema=_OUT,
)
def agent_app_create(input_data: dict) -> dict:
    entity, fields = str(input_data["entity"]), input_data.get("fields") or {}
    return _operate([str(input_data["dir"]), "data", entity, "create", "--json", json.dumps(fields)], lambda send: send(
        "POST", _records(entity), "create_record", {"entity": entity, "fields": fields}, body=fields,
    ))


@action(
    name="agent_app_update",
    description="Update a record by id.",
    mode="CLI", action_sets=["agent_app"], parallelizable=False,
    input_schema={"dir": _DIR, "entity": _ENTITY, "id": {"type": "string", "description": "Record id."}, "fields": {"type": "object", "description": "field → value map."}},
    output_schema=_OUT,
)
def agent_app_update(input_data: dict) -> dict:
    entity, record, fields = str(input_data["entity"]), str(input_data["id"]), input_data.get("fields") or {}
    return _operate([str(input_data["dir"]), "data", entity, "update", record, "--json", json.dumps(fields)], lambda send: send(
        "PATCH", _records(entity, record), "update_record", {"entity": entity, "id": record, "fields": fields}, body=fields,
    ))


@action(
    name="agent_app_delete",
    description="Delete a record by id.",
    mode="CLI", action_sets=["agent_app"], parallelizable=False,
    input_schema={"dir": _DIR, "entity": _ENTITY, "id": {"type": "string", "description": "Record id."}},
    output_schema=_OUT,
)
def agent_app_delete(input_data: dict) -> dict:
    entity, record = str(input_data["entity"]), str(input_data["id"])
    return _operate([str(input_data["dir"]), "data", entity, "delete", record], lambda send: send(
        "DELETE", _records(entity, record), "delete_record", {"entity": entity, "id": record},
    ))


@action(
    name="agent_app_find",
    description="Search entity, operation and module names across the app and return their locations.",
    mode="CLI", action_sets=["agent_app"],
    input_schema={"dir": _DIR, "term": {"type": "string", "example": "invoice", "description": "The name, or part of one, to search for."}},
    output_schema=_OUT,
)
def agent_app_find(input_data: dict) -> dict:
    term = str(input_data["term"])
    return _operate([str(input_data["dir"]), "--find", term], lambda send: send(
        "GET", "/api/_a2app/describe", "describe", {"find": term}, query={"find": term},
    ))


@action(
    name="agent_app_run_operation",
    description=(
        "Invoke a declared operation at the path that identifies it. 'fields.items', a list of argument "
        "objects, runs it once per item in one call. A destructive one waits for a person: it answers "
        "approval_required with 'approval.url'; send the person that link, and once they approve, the same "
        "call again returns its result."
    ),
    mode="CLI", action_sets=["agent_app"], parallelizable=False,
    input_schema={
        "dir": _DIR,
        "path": {
            "type": "string", "example": "sales/invoices/INV-1",
            "description": "The module, entity and record the operation was found under, or just the module for a module-level operation.",
        },
        "operation": {"type": "string", "description": "Operation name."},
        "fields": {"type": "object", "description": "Operation arguments; 'items' for many."},
    },
    output_schema=_OUT,
)
def agent_app_run_operation(input_data: dict) -> dict:
    path, operation = _path_segments(input_data.get("path")), str(input_data["operation"])
    fields = input_data.get("fields") or {}
    a = [str(input_data["dir"]), *_positionals(path), operation]
    for key, value in fields.items():
        # Text as typed; anything else (a list, an object, `items`) as JSON, which the CLI reads by the
        # operation's declared types.
        a += [f"--{key}", value if isinstance(value, str) else json.dumps(value, separators=(",", ":"), ensure_ascii=False)]
    return _operate(a, lambda send: _run_operation(send, path, operation, fields))


@action(
    name="agent_app_poll_tasks",
    description="Poll the app-to-agent task queue (default status: submitted).",
    mode="CLI", action_sets=["agent_app"],
    input_schema={"dir": _DIR, "status": {"type": "string", "description": "Status filter, e.g. submitted."}},
    output_schema=_OUT,
)
def agent_app_poll_tasks(input_data: dict) -> dict:
    status = {"status": str(input_data["status"])} if input_data.get("status") else {}
    a = [str(input_data["dir"]), "tasks"] + (["--status", status["status"]] if status else [])
    return _operate(a, lambda send: send(
        "GET", "/api/_a2app/tasks", "tasks", {"action": "list", **status}, query=status or {"status": "submitted"},
    ))


@action(
    name="agent_app_build",
    description="Scaffold a new Agent App on a blueprint (framework files + ownership canon). The blueprint is required.",
    mode="CLI", action_sets=["agent_app"], parallelizable=False,
    input_schema={
        "dir": _DIR,
        "blueprint": {"type": "string", "description": "Blueprint id, e.g. blueprint-react-node (`agent-app blueprints` lists them)."},
        "name": {"type": "string", "description": "App name."},
        "authMode": {"type": "string", "enum": ["none", "multi-user"], "description": "multi-user when more than one person will use the app."},
    },
    output_schema=_OUT,
)
def agent_app_build(input_data: dict) -> dict:
    a = [str(input_data["dir"]), "scaffold"]
    if input_data.get("blueprint"):
        a += ["--blueprint", str(input_data["blueprint"])]
    if input_data.get("name"):
        a += ["--name", str(input_data["name"])]
    if input_data.get("authMode"):
        a += ["--auth-mode", str(input_data["authMode"])]
    return _build(a)


@action(
    name="agent_app_validate",
    description="Run the validation + security gate on an Agent App.",
    mode="CLI", action_sets=["agent_app"],
    input_schema={"dir": _DIR, "no_build": {"type": "string", "description": "Set to 'true' to skip the build step."}},
    output_schema=_OUT,
)
def agent_app_validate(input_data: dict) -> dict:
    no_build = str(input_data.get("no_build", "")).lower() in ("true", "1", "yes")
    return _build([str(input_data["dir"]), "validate", "--no-build"] if no_build else [str(input_data["dir"]), "validate"])


# ── The marketplace and import, under CraftBot's own action names ──


@action(
    name="agent_app_marketplace_list",
    description=(
        "List the Agent App marketplace catalogue: pre-built apps the user can install by id, each marked "
        "`compatible` (true, false with a `reason`, or null when it lists no requirement). Use when the user asks "
        "what apps are available or wants to install something by name: list first to resolve the id, never guess one."
    ),
    mode="CLI", action_sets=["agent_app"],
    input_schema={},
    output_schema={
        "status": {"type": "string", "example": "success", "description": "'success' or 'error'."},
        "apps": {
            "type": "array",
            "example": [{"id": "kanban-board", "name": "Kanban Board", "description": "Tasks in columns", "compatible": True}],
            "description": "Catalogue entries (id, name, description, tags, version, customizable, compatible, reason).",
        },
        "message": {"type": "string", "description": "Summary line, or why the marketplace could not be read."},
        "exit_code": _OUT["exit_code"],
    },
)
def agent_app_marketplace_list(input_data: dict) -> dict:
    code, stdout, stderr = _exec(FRAMEWORK_CLI, ["catalogue"])
    doc = _json(stdout)
    if code != 0 or not isinstance(doc, dict):
        return {"status": "error", "apps": [], "message": f"Could not read the marketplace: {_why(doc, stdout, stderr, code)}", "exit_code": code}
    apps = doc.get("apps") or []
    where = (doc.get("source") or {}).get("location", "the marketplace")
    return {
        "status": "success",
        "apps": apps,
        "message": f'{len(apps)} marketplace app(s) in {where}. Install with agent_app_marketplace_install(app_id="<id>").',
        "exit_code": 0,
    }


@action(
    name="agent_app_marketplace_install",
    description=(
        "Install a pre-built app from the marketplace by id (resolve ids with agent_app_marketplace_list): "
        "downloads it, re-vendors it from the toolkit installed here, registers it, installs its dependencies, "
        "gates and serves it. A marketplace app is catalogued, so no walk-verify is needed; still ask the person "
        "before granting any trigger or bridge it asks for."
    ),
    mode="CLI", action_sets=["agent_app"], parallelizable=False, irreversible=True,
    input_schema={
        "app_id": {"type": "string", "example": "kanban-board", "description": "The app id from the marketplace catalogue."},
        "name": {"type": "string", "example": "My Kanban", "description": "Optional display name (defaults to the catalogue name)."},
        "description": {
            "type": "string", "example": "Team task board",
            "description": "Accepted for compatibility; the app's description comes from its catalogue entry.",
        },
        "custom_fields": {
            "type": "object", "example": {"APP_TITLE": "My Board"},
            "description": "The entry's customizable fields, KEY → value (agent_app_marketplace_list shows them).",
        },
    },
    output_schema={
        "status": {"type": "string", "example": "success", "description": "'success' or 'error'."},
        "message": {"type": "string", "description": "Outcome with the app URL on success, and anything still to do."},
        "project_id": {"type": "string", "description": "The new app's id on success."},
        "project_path": {"type": "string", "description": "The new app's folder."},
        "url": {"type": "string", "description": "Where it serves."},
        "exit_code": _OUT["exit_code"],
    },
)
def agent_app_marketplace_install(input_data: dict) -> dict:
    app_id = str(input_data.get("app_id") or "").strip()
    if not app_id:
        return {"status": "error", "message": "app_id is required (see agent_app_marketplace_list).", "exit_code": 2}
    argv = ["install", app_id]
    if input_data.get("name"):
        argv += ["--name", str(input_data["name"])]
    for key, value in (input_data.get("custom_fields") or {}).items():
        argv += ["--set", f"{key}={value}"]
    return _installed(*_exec(FRAMEWORK_CLI, argv))


@action(
    name="agent_app_inspect",
    description=(
        "Find out what a source is and what installing it would do, installing nothing: whether it is an Agent App "
        "package (installable, and why not), a CraftBot Living UI app or foreign code (then `routes` says convert or "
        "adopt: the importer skill's), the commands its toolkit will run, and what install removes. Show the person "
        "what it will run and remove before agent_app_import."
    ),
    mode="CLI", action_sets=["agent_app"],
    input_schema={"source": _SOURCE},
    output_schema={
        "status": {"type": "string", "example": "success", "description": "'success' or 'error'."},
        "report": {"type": "object", "description": "The inspect report: kind, installable, reason, routes, pipeline, strips, warnings."},
        "message": {"type": "string", "description": "One line: what it is, and whether it installs."},
        "exit_code": _OUT["exit_code"],
    },
)
def agent_app_inspect(input_data: dict) -> dict:
    source = str(input_data.get("source") or "").strip()
    if not source:
        return {"status": "error", "message": "source is required", "exit_code": 2}
    code, stdout, stderr = _exec(FRAMEWORK_CLI, ["inspect", "--from", source])
    doc = _json(stdout)
    if code != 0 or not isinstance(doc, dict):
        return {"status": "error", "report": None, "message": _why(doc, stdout, stderr, code), "exit_code": code}
    if doc.get("installable"):
        message = f"An Agent App package ({doc.get('kind')}): installable with agent_app_import."
    else:
        message = f"Not installable: {doc.get('reason')}" + (f" Routes: {', '.join(doc['routes'])}." if doc.get("routes") else "")
    return {"status": "success", "report": doc, "message": message, "exit_code": 0}


@action(
    name="agent_app_import",
    description=(
        "Import an Agent App package from a .zip, a local folder, GitHub or any git host, through the install "
        "pipeline: shipped credentials, data and runtime state are dropped, system files are re-vendored from the "
        "toolkit installed here, and it gets a fresh identity and port. It is untrusted, so a separate agent "
        "walk-verifies it before it is used for real work. A source that is not a package (a Living UI app, a "
        "foreign repo) is refused with the routes to take instead: convert or adopt, with the importer skill."
    ),
    mode="CLI", action_sets=["agent_app"], parallelizable=False, irreversible=True,
    input_schema={
        "source": _SOURCE,
        "name": {"type": "string", "example": "My Imported App", "description": "Optional display name (defaults to the app's name)."},
    },
    output_schema={
        "status": {"type": "string", "example": "success", "description": "'success' or 'error'."},
        "project_id": {"type": "string", "description": "The new app's id."},
        "project_path": {"type": "string", "description": "The new app's folder."},
        "message": {"type": "string", "description": "Outcome and what happens next (the walk-verify still owed)."},
        "exit_code": _OUT["exit_code"],
    },
)
def agent_app_import(input_data: dict) -> dict:
    source = str(input_data.get("source") or "").strip()
    if not source:
        return {"status": "error", "message": "source is required", "exit_code": 2}
    argv = ["install", "--from", source]
    if input_data.get("name"):
        argv += ["--name", str(input_data["name"])]
    return _installed(*_exec(FRAMEWORK_CLI, argv))
