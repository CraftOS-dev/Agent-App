"""A2AppClient — a dependency-free HTTP client for the A2App protocol.

Every method returns the app's response verbatim (status + parsed JSON) so the
caller branches on the machine ``code``, never on prose.
"""
from __future__ import annotations

import http.client
import json
import socket
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Dict, Optional, Sequence, Union

PROTOCOL_VERSION = "0.2"
# 0.2 added accounts and delegated credentials (spec/v0_2/auth.md) without
# changing what a 0.1 app serves, so a 0.1 app is still operated. Some adapters
# still report "1.0"; it is an alias of "0.1" during the transition window.
ACCEPTED_PROTOCOLS = ("0.1", "0.2", "1.0")

# Long enough for a slow-but-alive local backend, short enough that a dead port
# fails fast instead of hanging the agent.
DEFAULT_TIMEOUT = 15.0


class A2AppUnreachableError(Exception):
    """The app is unreachable (spec: CLI exit 3). Network failure, not a
    protocol rejection."""


@dataclass
class A2AppResponse:
    status: int
    body: str
    json: Any
    ok: bool


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """A redirect is the app's answer, never followed: urllib would send the
    credential on to whatever host it names, and turn a write into a GET."""

    def http_error_302(self, req: Any, fp: Any, code: int, msg: str, headers: Any) -> None:
        return None

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


class A2AppClient:
    """A client for one app.

    ``app_id`` is the app this client is for. It is sent with every call
    (``X-A2App-App``), so an app that now answers at this address refuses the
    call instead of acting on it. Set it later with :meth:`pin_to`, once identity
    has said which app it is.

    ``timeout`` is how many seconds to wait on a silent app before
    :class:`A2AppUnreachableError`; 0 or None waits forever.
    """

    def __init__(
        self,
        base_url: str,
        token: Optional[str] = None,
        agent_name: str = "a2app-python",
        app_id: Optional[str] = None,
        timeout: Optional[float] = DEFAULT_TIMEOUT,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._token = token
        self._agent_name = agent_name
        self._app_id = app_id
        self._timeout = timeout or None
        self._opener = urllib.request.build_opener(_NoRedirects)

    def pin_to(self, app_id: str) -> None:
        """Hold every later call to this app (``X-A2App-App``)."""
        self._app_id = app_id

    # ----------------------------------------------------------- low level

    def request(
        self,
        method: str,
        path: str,
        body: Any = None,
        extra_headers: Optional[Dict[str, str]] = None,
        anonymous: bool = False,
    ) -> A2AppResponse:
        headers: Dict[str, str] = {
            "Content-Type": "application/json",
            "X-A2App-Agent": self._agent_name,
        }
        if self._token is not None and not anonymous:
            headers["X-A2App-Token"] = self._token
        if self._app_id is not None:
            headers["X-A2App-App"] = self._app_id
        if extra_headers:
            headers.update(extra_headers)

        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            try:
                resp: Any = self._opener.open(req, timeout=self._timeout)  # noqa: S310 (loopback by design)
            except urllib.error.HTTPError as e:  # a rejection is a normal outcome
                resp = e
            with resp:
                text = resp.read().decode("utf-8", "replace")
                status = resp.status
        except http.client.InvalidURL:  # the caller's path, not the network
            raise
        except (OSError, http.client.HTTPException) as e:
            reason = e.reason if isinstance(e, urllib.error.URLError) else e
            if isinstance(reason, (socket.timeout, TimeoutError)):
                raise A2AppUnreachableError(
                    f"{reason}: {self.base_url} did not answer in time. It may be down, or stuck."
                ) from e
            raise A2AppUnreachableError(
                f"{reason}. The app may not be running (a refused connection is a dead "
                f"local server, not a network problem). Launch it, then retry."
            ) from e

        try:
            parsed = json.loads(text) if text else None
        except ValueError:
            parsed = None
        return A2AppResponse(status=status, body=text, json=parsed, ok=status < 300)

    # ----------------------------------------------------------- discovery

    def identity(self) -> Optional[Dict[str, Any]]:
        """Probe an app's identity, or None when no identity document was served.

        The success check is `res.ok` AND the marker, not the marker alone. Every
        adapter error envelope also carries `a2app: true` -- it is how a client
        knows a refusal came from the app rather than from something in front of
        it -- so a marker-only test accepts a 403 forbidden_host or a 401 as an
        identity document. What comes back then has no `protocol` and no
        `app.id`, and the caller reports whichever of those it touches first
        instead of the refusal that actually occurred.

        Sent without the credential: the document is public, and it is what a
        caller reads to decide whether this is the app its credential is for.
        """
        for path in ("/.well-known/a2app.json", "/api/_a2app"):
            res = self.request("GET", path, anonymous=True)
            if not res.ok:
                continue
            if isinstance(res.json, dict) and res.json.get("a2app") is True:
                return res.json
        return None

    @staticmethod
    def protocol_supported(protocol: str) -> bool:
        return protocol in ACCEPTED_PROTOCOLS

    def describe(self, path: Union[str, Sequence[str]] = "", all: bool = False) -> Optional[Dict[str, Any]]:
        """Fetch ONE level of describe (A2APP-SPEC 3).

        ``path`` is the location to describe — ``""`` for the root (the app's
        modules), ``"sales"`` for a module, ``"sales/invoices"`` for an entity,
        ``"sales/invoices/INV-1"`` for a record and the operations its current
        state allows, plus one more segment for a sub-resource. Segments are
        encoded here because entity names and record ids are the app's own. A name
        or id may hold a slash: pass the segments themselves, as a list, then.

        There is no call that returns the whole model: a task touching two
        entities pays for two, not for the app.
        """
        segments = [s for s in path.split("/") if s] if isinstance(path, str) else path
        suffix = "".join("/" + _segment(s) for s in segments)
        query = "?all=true" if all else ""
        res = self.request("GET", f"/api/_a2app/describe{suffix}{query}")
        return res.json if res.ok else None

    def describe_root(self) -> Optional[Dict[str, Any]]:
        """The app's root screen: its modules, their sizes, and this caller's access."""
        level = self.describe("")
        return level if level and level.get("level") == "root" else None

    def describe_entity(self, module: str, entity: str) -> Optional[Dict[str, Any]]:
        """One entity's fields and the operations that act on it."""
        level = self.describe([module, entity])
        return level if level and level.get("level") == "entity" else None

    def describe_record(self, module: str, entity: str, record_id: str) -> Optional[Dict[str, Any]]:
        """One record, and which operations its current state allows."""
        level = self.describe([module, entity, record_id])
        return level if level and level.get("level") == "record" else None

    def find(self, term: str) -> Optional[Dict[str, Any]]:
        """Search entity, operation and module names; returns locations.

        Without this the walk is a linked list: an agent that picks the wrong
        branch pays a full backtrack to correct itself.
        """
        res = self.request("GET", f"/api/_a2app/describe?find={urllib.parse.quote(term, safe='')}")
        level = res.json if res.ok else None
        return level if level and level.get("level") == "find" else None

    def whoami(self) -> Optional[Dict[str, Any]]:
        res = self.request("GET", "/api/_a2app/whoami")
        return res.json if res.ok else None

    def context(self) -> Optional[Dict[str, Any]]:
        res = self.request("GET", "/api/_a2app/context")
        return res.json if res.ok else None

    # ---------------------------------------------------------------- data

    def _records(self, entity: str) -> str:
        return f"/api/collections/{_segment(entity)}/records"

    def list_records(
        self, entity: str, filter: Optional[str] = None, sort: Optional[str] = None, per_page: Optional[int] = None
    ) -> A2AppResponse:
        qs: Dict[str, str] = {}
        if filter:
            qs["filter"] = filter
        if sort:
            qs["sort"] = sort
        if per_page:
            qs["perPage"] = str(per_page)
        suffix = f"?{urllib.parse.urlencode(qs)}" if qs else ""
        return self.request("GET", self._records(entity) + suffix)

    def get_record(self, entity: str, record_id: str) -> A2AppResponse:
        return self.request("GET", f"{self._records(entity)}/{_segment(record_id)}")

    def create_record(self, entity: str, body: Dict[str, Any], idempotency_key: Optional[str] = None) -> A2AppResponse:
        return self.request("POST", self._records(entity), body, _idem(idempotency_key))

    def update_record(
        self, entity: str, record_id: str, body: Dict[str, Any], idempotency_key: Optional[str] = None
    ) -> A2AppResponse:
        return self.request("PATCH", f"{self._records(entity)}/{_segment(record_id)}", body, _idem(idempotency_key))

    def delete_record(self, entity: str, record_id: str) -> A2AppResponse:
        return self.request("DELETE", f"{self._records(entity)}/{_segment(record_id)}")

    # ---------------------------------------------------------- operations

    def call_operation(self, name: str, args: Optional[Dict[str, Any]] = None) -> A2AppResponse:
        """Invoke a declared operation. ``args["items"]`` (a list of argument
        objects) runs it once per item. A destructive one, called by an agent,
        answers ``approval_required`` with ``approval.url`` for a person; once
        they approve, the same call again returns its result."""
        return self.request("POST", f"/api/ops/{_segment(name)}", args or {})

    def list_approvals(self, status: Optional[str] = None) -> A2AppResponse:
        """Approval requests: a person's, every one; an agent's, its own."""
        suffix = f"?status={urllib.parse.quote(status, safe=_URI_COMPONENT_SAFE)}" if status else ""
        return self.request("GET", f"/api/_a2app/approvals{suffix}")

    def get_approval(self, approval_id: str) -> A2AppResponse:
        return self.request("GET", f"/api/_a2app/approvals/{_segment(approval_id)}")

    def decide_approval(self, approval_id: str, approve: bool) -> A2AppResponse:
        """A person's decision. An agent's credential is refused."""
        return self.request("POST", f"/api/_a2app/approvals/{_segment(approval_id)}", {"approve": approve})

    # ------------------------------------------------------------ app->agent

    def poll_events(self, since: Optional[str] = None) -> A2AppResponse:
        suffix = f"?since={urllib.parse.quote(since)}" if since else ""
        return self.request("GET", f"/api/_a2app/events{suffix}")

    def poll_tasks(self, status: str = "submitted") -> A2AppResponse:
        return self.request("GET", f"/api/_a2app/tasks?status={urllib.parse.quote(status)}")

    def get_task(self, task_id: str) -> A2AppResponse:
        return self.request("GET", f"/api/_a2app/tasks/{_segment(task_id)}")

    def claim_task(self, task_id: str, credential_id: Optional[str] = None) -> A2AppResponse:
        """Claim a task.

        `credential_id` is optional because it can only ever name the caller's
        own credential — the app refuses a claim naming any other one
        (`principal_mismatch`) and records the true caller either way. Omitting
        it means "claim as me", which is the only thing it could have meant.
        """
        body: Dict[str, Any] = {} if credential_id is None else {"agent": credential_id}
        return self.request("POST", f"/api/_a2app/tasks/{_segment(task_id)}/claim", body)

    def progress_task(
        self, task_id: str, step: Optional[str] = None, percent: Optional[int] = None, ask: Any = None
    ) -> A2AppResponse:
        body: Dict[str, Any] = {}
        if step is not None:
            body["step"] = step
        if percent is not None:
            body["percent"] = percent
        if ask is not None:
            body["ask"] = ask
        return self.request("POST", f"/api/_a2app/tasks/{_segment(task_id)}/progress", body)

    def complete_task(self, task_id: str, status: str = "completed", result: Any = None, reason: Optional[str] = None) -> A2AppResponse:
        body: Dict[str, Any] = {"status": status}
        if result is not None:
            body["result"] = result
        if reason is not None:
            body["reason"] = reason
        return self.request("POST", f"/api/_a2app/tasks/{_segment(task_id)}/complete", body)

    def cancel_task(self, task_id: str) -> A2AppResponse:
        return self.request("POST", f"/api/_a2app/tasks/{_segment(task_id)}/cancel", {})


def _idem(key: Optional[str]) -> Optional[Dict[str, str]]:
    return {"Idempotency-Key": key} if key else None


# What encodeURIComponent leaves as it is.
_URI_COMPONENT_SAFE = "!~*'()"


def _segment(value: Any) -> str:
    """One path segment: an entity, an id or an operation is the app's text, and
    ``?``, ``#`` or ``/`` in it would make the URL name something else. ``.`` and
    ``..`` cannot be written as a segment (every URL parser folds them, encoded or
    not), and an empty one would address the whole collection, so those are refused.
    """
    text = str(value)
    if text in ("", ".", ".."):
        raise ValueError(f'"{text}" cannot be addressed over HTTP')
    return urllib.parse.quote(text, safe=_URI_COMPONENT_SAFE)
