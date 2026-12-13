"""The Agent Apps dashboard tab: its backend.

`hermes dashboard` imports this file once at startup and mounts `router` at
`/api/plugins/agent-app/`. The dashboard's own auth covers every route (the
page calls them through the SDK's `fetchJSON`, which attaches the session
token), and the dashboard serves the plugin only while it is enabled.

Endpoints, all JSON:

  GET  /meta                  blueprints, install steps, build stamp, where new apps go
  GET  /apps                  registered apps merged with builds in flight
  POST /build                 start a build: the creator kickoff, in the app's session
  GET  /session?app=<path>    an app's transcript, whether a turn is running, the last error
  POST /session/send          a message into an app's session
  POST /app/serve|stop|remove lifecycle, shelling `agent-app`

The Marketplace and Import panels, over the same CLI the tools use:

  GET  /catalogue?search=&source=   the marketplace, each app marked compatible or not
  POST /inspect   {id | from, source?}            the inspect report
  POST /install   {id | from, source?, name?, set?}  starts an install job: {job}
  GET  /install?job=<id>            the job: each step's state, then the CLI's result
  POST /upload    <zip bytes>       a zip kept privately for --from: {file}
  POST /import/agent {action: import|adopt, id | from, source?, name}
                                    a source that is not a package, handed to the
                                    importer skill in a new app's session

A build from the form stops for the person in its app's tab, twice: the
builder's questions, then Part A of the requirements to edit and approve.
The engine's `CheckpointApi` records the reply, which is then posted into the
app's session as the person's message, and the build carries on:

  GET  /checkpoint?app=<path>       what is waiting: the questions, or Part A as text
  POST /checkpoint/answer  {app, name, id, answers | changes, partA?}
  POST /checkpoint/approve {app, name, id, partA?}

Each app has its own Hermes session, with a deterministic id. A turn is one
`hermes --cli chat -Q --resume <id> --query-file -` subprocess run in the
app's directory, the same way Hermes runs its own background workers (the
kanban dispatcher), so nothing here depends on agent internals and a turn
uses the user's configured model, tools and approval policy. Turns on one
session run one at a time, in order. The transcript is read back from the
session database.
"""
from __future__ import annotations

import collections
import functools
import hashlib
import importlib.util
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

from urllib.parse import parse_qs

try:
    from fastapi import APIRouter, Body, Request
    from fastapi.responses import JSONResponse
except ImportError:  # loaded by the hermes-webui backend (../webui_backend.py), which needs only dispatch()
    APIRouter = None


def _load_engine():
    # Hermes loads this file as a standalone module, not as part of the plugin
    # package, so the shared engine one directory up is loaded by path.
    name = "hermes_agent_app_engine"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parent.parent / "engine.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


engine = _load_engine()

# Sessions started here are integrations, not chats the user opened, so they
# stay out of Hermes's session lists; they live in this tab.
SESSION_SOURCE = "tool"

# How long a build may run before the manager stops showing it as building.
BUILD_WAIT_S = 2 * 60 * 60

# Environment a turn must not inherit from the host process (the dashboard, or
# a web UI that hosts the tab): the gateway-session switches a desktop or
# Chat-tab session sets process-wide (they would route the turn's approvals to
# a gateway nobody watches), a session-less `/yolo` (it would auto-approve the
# turn's dangerous commands, which only the user's own config may do), the
# delegated-child and plugin-host markers, and a TUI preference. The
# per-session routing variables are scrubbed by prefix: every name in Hermes's
# own map of them (gateway.session_context, private) starts with one of these.
_SCRUBBED_ENV = frozenset({
    "HERMES_TUI", "HERMES_GATEWAY_SESSION", "HERMES_EXEC_ASK", "HERMES_INTERACTIVE",
    "HERMES_YOLO_MODE", "HERMES_DELEGATED_CHILD_CONTEXT", "HERMES_PLUGIN_HOST_PROCESS",
})
_SCRUBBED_PREFIXES = ("HERMES_SESSION_", "HERMES_UI_SESSION_", "HERMES_CRON_", "HERMES_BROWSER_CONTROL_")

# How long a cancelled turn gets to exit on SIGTERM before it is killed.
CANCEL_GRACE_S = 5.0


def turn_env(environ: dict[str, str] | None = None) -> dict[str, str]:
    """The environment a session turn runs with: the host's, minus anything
    that belongs to the host's own sessions or approval state."""
    source = os.environ if environ is None else environ
    return {k: v for k, v in source.items() if k not in _SCRUBBED_ENV and not k.startswith(_SCRUBBED_PREFIXES)}


def session_id_for(path: str) -> str:
    """The app's session id: stable for the app's life, unique per directory,
    and within the `[A-Za-z0-9_-]` set Hermes uses in file names."""
    base = re.sub(r"[^A-Za-z0-9_-]+", "-", os.path.basename(os.path.normpath(path))).strip("-")[:40] or "app"
    digest = hashlib.sha1(os.path.normcase(os.path.abspath(path)).encode("utf-8")).hexdigest()[:8]
    return f"agent-app-{base}-{digest}"


def session_preamble(name: str, path: str) -> str:
    """Prepended to the first message of an app's session; later messages are
    the user's text alone. A connected app (`path` is its URL) is another
    machine's: operated, never modified."""
    if engine.app_origin(path) == path:
        return (
            f'You are working with the Agent App "{name}" at {path}, on another machine; this agent is signed in to it '
            "and acts for the person who approved that. Load the **connect** skill, then the **operator** skill: "
            f"address it as `a2app {path}`, never drive its UI. It cannot be modified from here."
        )
    return (
        f'You are working on the Agent App "{name}" at `{path}`. For a code or feature change load '
        "the **modify** skill; for using the app (data, tasks, reports) load the **operator** skill, "
        "which says when the app is operated over its MCP server or HTTP instead of `a2app`. Work through "
        "the `agent-app` and `a2app` CLIs otherwise, respect the ownership boundary, and never drive the app UI."
    )


def _is_batch(path: str) -> bool:
    return os.name == "nt" and path.lower().endswith((".cmd", ".bat"))


def _hermes_launchers() -> list[str]:
    """Where Hermes's installers put the `hermes` launcher, for a host whose
    PATH does not include it (a web UI started by a supervisor, say)."""
    out = [os.path.join(os.path.expanduser("~"), ".local", "bin", "hermes")]
    try:
        from hermes_constants import get_hermes_home

        home = Path(get_hermes_home())
        out += [str(home / "bin" / "hermes.exe"), str(home / "bin" / "hermes")]
    except Exception:
        pass
    return out


def hermes_argv() -> list[str]:
    """How to start Hermes. HERMES_BIN overrides, as it does for the kanban
    dispatcher. Otherwise, inside `hermes dashboard` this process IS Hermes,
    running in its own venv, so its interpreter runs the same install (and
    inherits the active profile's HERMES_HOME), and the module form never goes
    through a Windows batch shim. A host that imports Hermes into a bare
    interpreter (hermes-webui does) cannot start a child that way, so it uses
    the `hermes` launcher instead."""
    override = os.environ.get("HERMES_BIN", "").strip()
    if override:
        if override.lower().endswith(".py"):
            return [sys.executable, override]
        found = shutil.which(override) or override
        if not _is_batch(found):
            return [found]
    if sys.prefix != sys.base_prefix:
        return [sys.executable, "-m", "hermes_cli.main"]
    found = shutil.which("hermes") or next((p for p in _hermes_launchers() if os.path.isfile(p) and os.access(p, os.X_OK)), None)
    if found is not None and not _is_batch(found):
        return [found]
    return [sys.executable, "-m", "hermes_cli.main"]


def view_message(row: dict) -> dict:
    """Flatten a stored message to role, text, and tool names, so the page can
    render prose and tool activity separately."""
    role = row.get("role") if isinstance(row.get("role"), str) else ""
    content = row.get("content")
    texts: list[str] = []
    if isinstance(content, str):
        texts.append(content)
    elif isinstance(content, list):
        texts += [p["text"] for p in content if isinstance(p, dict) and isinstance(p.get("text"), str)]
    tools: list[str] = []
    for call in row.get("tool_calls") or []:
        if isinstance(call, dict):
            fn = call.get("function") if isinstance(call.get("function"), dict) else {}
            name = fn.get("name") or call.get("name")
            if isinstance(name, str) and name:
                tools.append(name)
    if role == "tool" and isinstance(row.get("tool_name"), str) and row["tool_name"]:
        tools = [row["tool_name"]]
    return {"role": role, "text": "".join(texts), "tools": tools}


class HermesSessions:
    """App sessions in Hermes's session database (`hermes_state.SessionDB`,
    the active profile's state.db), opened per call as the dashboard does."""

    @staticmethod
    def _db():
        from hermes_state import SessionDB

        return SessionDB()

    def ensure(self, sid: str, title: str) -> None:
        db = self._db()
        try:
            if db.get_session(sid) is None:
                db.create_session(sid, source=SESSION_SOURCE)
                try:
                    db.set_session_title(sid, title)
                except Exception:  # a title clash must not stop the build
                    pass
        finally:
            db.close()

    def messages(self, sid: str) -> list[dict]:
        db = self._db()
        try:
            if db.get_session(sid) is None:
                return []
            # Compacted rows are display history; dropping them would make
            # earlier turns vanish once a long build compacts its context.
            return db.get_messages(sid, include_compacted=True)
        finally:
            db.close()

    def delete(self, sid: str) -> None:
        db = self._db()
        try:
            if db.get_session(sid) is not None:
                db.delete_session(sid)
        finally:
            db.close()


def _stop_tree(proc: subprocess.Popen, grace: float = CANCEL_GRACE_S) -> None:
    """Stop a turn and everything it started. On POSIX the turn leads its own
    process group: SIGTERM, then SIGKILL if the group outlives `grace`. Windows
    has no graceful stop for a windowless tree, so it is killed outright."""
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            capture_output=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        proc.terminate()
        return

    def escalate() -> None:
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()

    threading.Thread(target=escalate, name=f"agent-app:kill:{proc.pid}", daemon=True).start()


class _Session:
    def __init__(self) -> None:
        self.queue: collections.deque = collections.deque()
        self.proc: subprocess.Popen | None = None
        self.working = False
        self.error: str | None = None


class TurnRunner:
    """Runs Hermes turns as subprocesses, one at a time per session, in the
    order they were sent. Each run's output is appended to
    `<data_dir>/logs/<session>.log`; a failed run's tail is kept as the
    session's last error, so the page can say why nothing happened (no model
    configured, no credentials, ...)."""

    def __init__(self, data_dir: Path, argv: Callable[[], list[str]] = hermes_argv) -> None:
        self._logs = data_dir / "logs"
        self._argv = argv
        self._lock = threading.Lock()
        self._sessions: dict[str, _Session] = {}

    def _state(self, sid: str) -> _Session:
        state = self._sessions.get(sid)
        if state is None:
            state = self._sessions[sid] = _Session()
        return state

    def submit(self, sid: str, message: str, cwd: str, on_done: Callable[[bool], None] | None = None) -> None:
        with self._lock:
            state = self._state(sid)
            state.queue.append((message, cwd, on_done))
            if state.working:
                return
            state.working = True
        threading.Thread(target=self._drain, args=(sid, state), name=f"agent-app:{sid}", daemon=True).start()

    def busy(self, sid: str) -> bool:
        with self._lock:
            state = self._sessions.get(sid)
            return state is not None and state.working

    def error(self, sid: str) -> str | None:
        with self._lock:
            state = self._sessions.get(sid)
            return state.error if state is not None else None

    def cancel(self, sid: str, wait: float = 0.0) -> None:
        """Drop queued turns and stop the running one (with its children).
        With `wait`, block up to that many seconds for it to exit, so the
        caller can safely remove what the turn was working on."""
        with self._lock:
            state = self._sessions.pop(sid, None)
            if state is None:
                return
            state.queue.clear()
            proc = state.proc
        if proc is None or proc.poll() is not None:
            return
        _stop_tree(proc)
        if wait > 0:
            try:
                proc.wait(timeout=wait)
            except subprocess.TimeoutExpired:
                pass

    def _owns(self, sid: str, state: _Session) -> bool:
        # A cancel pops the state, and a later submit may install a new one:
        # a drain thread works only for the state it was started for, or two
        # threads would run turns on one session at once.
        return self._sessions.get(sid) is state

    def _drain(self, sid: str, state: _Session) -> None:
        while True:
            with self._lock:
                if not self._owns(sid, state):
                    return  # cancelled
                if not state.queue:
                    state.working = False
                    state.proc = None
                    return
                message, cwd, on_done = state.queue.popleft()
            ok = self._turn(sid, state, message, cwd)
            if on_done is not None:
                try:
                    on_done(ok)
                except Exception:
                    pass

    def _turn(self, sid: str, state: _Session, message: str, cwd: str) -> bool:
        self._logs.mkdir(parents=True, exist_ok=True)
        log_path = self._logs / f"{sid}.log"
        cmd = [
            *self._argv(),
            "--cli",
            "chat",
            "-Q",
            "--resume", sid,
            "--source", SESSION_SOURCE,
            "--in", cwd,
            # The message goes in on stdin: arbitrary text, never re-parsed.
            "--query-file", "-",
        ]
        env = turn_env()
        windows = os.name == "nt"
        with open(log_path, "ab") as log:
            start = log.tell()
            log.write(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')}  cwd={cwd}\n".encode("utf-8"))
            log.flush()
            try:
                proc = subprocess.Popen(
                    cmd,
                    cwd=cwd,
                    env=env,
                    stdin=subprocess.PIPE,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    start_new_session=not windows,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if windows else 0,
                )
            except OSError as exc:
                with self._lock:
                    state.error = f"could not start Hermes ({' '.join(cmd[:3])}): {exc}"
                return False
            with self._lock:
                state.proc = proc
                cancelled = not self._owns(sid, state)
            if cancelled:  # cancelled while it was starting, before it could be found
                _stop_tree(proc)
            try:
                proc.communicate(input=message.encode("utf-8"))
            except OSError:
                proc.wait()
            code = proc.returncode
        if code == 0:
            with self._lock:
                state.error = None
            return True
        with open(log_path, "rb") as log:
            log.seek(start)
            tail = log.read().decode("utf-8", errors="replace").strip().splitlines()
        detail = "\n".join(line for line in tail[-12:] if not line.startswith("=== "))
        with self._lock:
            state.error = f"the turn exited with code {code}" + (f":\n{detail}" if detail else "")
        return False


class Manager:
    """The tab's state: builds in flight plus each app's session."""

    def __init__(self, runner: TurnRunner, sessions: Any) -> None:
        self.runner = runner
        self.sessions = sessions
        self.builds: dict[str, dict] = {}
        # Sessions this process has seeded with the preamble, so a send right
        # after a build (before its first turn is stored) does not prepend it.
        self.seeded: set[str] = set()
        self.jobs = engine.InstallJobs()
        self.connects = engine.ConnectJobs()
        self.checkpoints = engine.CheckpointApi("Hermes")
        # Whether this page may embed a connected app's origin: None when it may,
        # else what to change so it can. The dashboard frames anything; the
        # hermes-webui backend installs its own CSP's answer (webui_backend).
        self.frame_policy: Callable[[str], str | None] = lambda _origin: None
        self._lock = threading.Lock()

    @classmethod
    def default(cls) -> "Manager":
        try:
            from hermes_constants import get_hermes_home

            data_dir = Path(get_hermes_home()) / "plugin-data" / "agent-app"
        except Exception:
            data_dir = engine.apps_dir().parent / "hermes-plugin"
        return cls(TurnRunner(data_dir), HermesSessions())

    def meta(self) -> dict:
        return {
            "ok": True, "blueprints": list(engine.FRAMEWORK_BLUEPRINTS), "steps": list(engine.INSTALL_STEPS),
            "build": engine.build_stamp(), "appsDir": str(engine.apps_dir()),
        }

    def rows(self) -> list[dict]:
        """Registered apps merged with builds not yet in the registry (a build
        retires once its app is seen running), then the apps on other machines
        Hermes is connected to. A connected app's `path` is its origin: that is
        how the CLI addresses it, and what keys its session."""
        apps, connected = engine.list_apps()
        now = time.time()
        with self._lock:
            for app in apps:
                if app.get("status") == "running":
                    self.builds.pop(app["path"], None)
            for build in self.builds.values():
                if not build["ended"] and now - build["started"] > BUILD_WAIT_S:
                    build["ended"] = True
            builds = {path: dict(b) for path, b in self.builds.items()}
        out = []
        for app in apps:
            build = builds.get(app["path"])
            out.append({**app, "building": build is not None and not build["ended"], "buildEnded": bool(build and build["ended"])})
        known = {app["path"] for app in apps}
        for path, build in builds.items():
            if path in known:
                continue
            out.append({
                "id": os.path.basename(path), "name": build["name"], "path": path, "url": None,
                "status": "stopped", "building": not build["ended"], "buildEnded": build["ended"],
            })
        for app in connected:
            hint = self.frame_policy(app["origin"])
            out.append({
                "id": app["appId"] or app["origin"], "name": app["name"], "path": app["origin"], "url": app["origin"],
                "remote": True, "status": app["status"], "principalName": app["principalName"], "expiresAt": app["expiresAt"],
                "embeddable": hint is None, "embedHint": hint, "building": False, "buildEnded": False,
            })
        return out

    def _start_agent_run(self, name: str, kick: dict) -> tuple[int, dict]:
        """Start an agent run that creates a new app under the apps folder, in
        that app's session: a build from the form, or a source the importer
        skill converts or adopts. It shows as a building tab until the app is up."""
        name = name.strip()
        slug = engine.slugify(name)
        if not slug:
            return 400, {"ok": False, "message": "Give the app a name."}
        directory = str(engine.apps_dir() / slug)
        if kick["kind"] == "error":
            return 400, {"ok": False, "message": kick["message"]}
        sid = session_id_for(directory)
        entry = {"name": name, "dir": directory, "ended": False, "started": time.time(), "turn": 0}
        # Checked and claimed in one step: two quick submits of one name must
        # not both start a build of the same directory.
        with self._lock:
            if directory in self.builds:
                return 400, {"ok": False, "message": f'"{name}" is already being built.'}
            if os.path.exists(directory):
                return 400, {"ok": False, "message": f'An app directory named "{slug}" already exists.'}
            self.builds[directory] = entry
            self.seeded.add(sid)
        try:
            engine.apps_dir().mkdir(parents=True, exist_ok=True)
            self.sessions.ensure(sid, f"Agent App: {name}")
        except Exception:
            with self._lock:
                self.builds.pop(directory, None)
                self.seeded.discard(sid)
            raise
        prompt = f"{kick['prompt']}\n\nCreate the app at `{directory}`: pass that directory to every agent-app command."
        self.runner.submit(sid, prompt, str(engine.apps_dir()), on_done=self._track(directory, name))
        return 200, {"ok": True, "path": directory}

    def _track(self, path: str, name: str) -> Callable[[bool], None]:
        """Show a build as building until the turn about to be submitted ends,
        and return that turn's `on_done`. A build stops at each checkpoint (its
        turn ends there), so the person's reply arms it again, and an earlier
        turn ending does not end it."""
        with self._lock:
            entry = self.builds.get(path)
            if entry is None:
                entry = self.builds[path] = {"name": name, "dir": path, "turn": 0}
            entry["turn"] = turn = entry["turn"] + 1
            entry.update({"ended": False, "started": time.time()})

        def done(_ok: bool) -> None:
            with self._lock:
                if entry["turn"] == turn:
                    entry["ended"] = True

        return done

    def start_build(self, body: dict) -> tuple[int, dict]:
        kick = engine.build_kickoff_prompt({
            "action": "build", "name": body.get("name"), "requirement": body.get("requirement"),
            "blueprint": body.get("blueprint"), "port": body.get("port"),
        }, checkpoints="ui")
        return self._start_agent_run(str(body.get("name") or ""), kick)

    def start_import(self, body: dict) -> tuple[int, dict]:
        """A source that is not a package, handed to the importer skill:
        `import` converts it, `adopt` runs it as it is."""
        action = "adopt" if body.get("action") == "adopt" else "import"
        kick = engine.build_kickoff_prompt({
            "action": action, "id": body.get("id"), "from": body.get("from"),
            "source": body.get("source"), "requirement": body.get("requirement"),
        })
        return self._start_agent_run(str(body.get("name") or ""), kick)

    # ── The marketplace and import panels ──

    @staticmethod
    def _failed(result: "engine.CliResult") -> tuple[int, dict]:
        # By the exit code: 2 usage, 3 unreachable, anything else rejected.
        status = 400 if result.code == 2 else 502 if result.code == 3 else 500
        return status, {"ok": False, "message": engine.failure_of(result, result.json if isinstance(result.json, dict) else None), "code": result.code}

    def catalogue(self, search: str = "", source: str = "") -> tuple[int, dict]:
        result = engine.run_framework(engine.catalogue_argv({"search": search, "source": source}))
        if not result.ok or not isinstance(result.json, dict):
            return self._failed(result)
        return 200, result.json

    def inspect(self, body: dict) -> tuple[int, dict]:
        result = engine.run_framework(engine.inspect_argv(_package_request(body)))
        if not result.ok or not isinstance(result.json, dict):
            return self._failed(result)
        return 200, {"ok": True, "report": result.json}

    def install(self, body: dict) -> tuple[int, dict]:
        """Start an install job and answer at once. The page's own installs
        serve the app (no `noStart`), so it is up when the job ends and the
        page shows it in its tab."""
        request = _package_request(body)
        if "id" not in request and "from" not in request:
            return 400, {"ok": False, "message": "Name a marketplace app or a source to install from."}

        def ended(job: dict) -> None:
            # An upload is the manager's own file: once installed, it is no longer needed.
            source = request.get("from")
            if job["ok"] and source and engine.is_upload(source):
                Path(source).unlink(missing_ok=True)

        return 200, {"ok": True, "job": self.jobs.start(request, on_end=ended)}

    def install_job(self, job_id: str) -> tuple[int, dict]:
        job = self.jobs.get(job_id)
        if job is None:
            return 404, {"ok": False, "message": "no such install: it may have ended over an hour ago"}
        return 200, {"ok": True, "job": job}

    def upload(self, chunks, declared: int | None) -> tuple[int, dict]:
        """Save a zip arriving as `chunks` (bytes) for `inspect --from` and `install --from`."""
        try:
            upload = engine.Upload(declared)
        except engine.UploadTooLarge as exc:
            return 413, {"ok": False, "message": str(exc)}
        try:
            for chunk in chunks:
                upload.write(chunk)
        except engine.UploadTooLarge as exc:
            return 413, {"ok": False, "message": str(exc)}
        except BaseException:
            upload.abort()
            raise
        return 200, {"ok": True, "file": upload.finish()}

    def connect(self, body: dict) -> tuple[int, dict]:
        """Start signing Hermes's agent in to an app on another machine: a job
        the page polls. Where this page may embed the app, it shows the approval
        page in a tab of its own, which hands the code back to finish with (the
        CLI waits for it: `--no-browser`). Otherwise the approval opens in the
        browser; `here` says that browser is on this machine, so it comes back
        to the CLI by itself (`--print-only`)."""
        origin = engine.app_origin(body.get("url"))
        if origin is None:
            return 400, {"ok": False, "message": "Type the app's address, like https://crm.example.com."}
        hint = self.frame_policy(origin)
        return 200, {"ok": True, "job": self.connects.start(origin, hint is not None and body.get("here") is True, hint)}

    def connect_job(self, job_id: str) -> tuple[int, dict]:
        job = self.connects.get(job_id)
        if job is None:
            return 404, {"ok": False, "message": "no such sign-in: it may have ended over an hour ago"}
        return 200, {"ok": True, "job": job}

    def connect_confirm(self, body: dict) -> tuple[int, dict]:
        """Finish a sign-in started from a browser on another machine, with the
        confirmation code the approval page showed the person."""
        origin = engine.app_origin(body.get("url"))
        code = str(body.get("code") or "").strip()
        if origin is None or not code:
            return 400, {"ok": False, "message": "Give the app's address and the confirmation code the approval page showed."}
        result, doc = engine.confirm_login(origin, code)
        if result.ok and isinstance(doc, dict) and doc.get("ok") is True:
            return 200, {"ok": True, "result": doc}
        return 400 if result.code in (1, 2) else 500, {"ok": False, "message": engine.failure_of(result, doc)}

    def disconnect(self, origin: str) -> tuple[int, dict]:
        """Revoke Hermes's credential for a connected app, and forget the app."""
        if not any(app["origin"] == origin for app in engine.list_apps()[1]):
            return 404, {"ok": False, "message": "not a connected app"}
        result = engine.disconnect(origin)
        sid = session_id_for(origin)
        self.runner.cancel(sid, wait=2 * CANCEL_GRACE_S)
        with self._lock:
            self.seeded.discard(sid)
        return (200 if result.ok else 500), {"ok": result.ok, "message": "" if result.ok else engine.failure_of(result, None)}

    def send(self, body: dict) -> tuple[int, dict]:
        path = str(body.get("path") or "")
        text = str(body.get("text") or "").strip()
        if not path:
            return 400, {"ok": False, "message": "no app selected"}
        if not text:
            return 400, {"ok": False, "message": "empty message"}
        name = str(body.get("name") or os.path.basename(path))
        with self._lock:
            building = path in self.builds
        # A reply to a build that stopped for the person carries it on.
        self._deliver(path, name, text, self._track(path, name) if building else None)
        return 200, {"ok": True}

    def checkpoint_reply(self, step: str, body: dict) -> tuple[int, dict]:
        """Record the person's reply to a build's checkpoint (`answer` or
        `approve`), then post the CLI's text for it into the app's session as
        their message, which carries the build on."""
        status, payload = self.checkpoints.answer(body) if step == "answer" else self.checkpoints.approve(body)
        if status == 200 and isinstance(payload.get("message"), str):
            path = str(body.get("app"))
            name = str(body.get("name") or os.path.basename(path))
            self._deliver(path, name, payload["message"], self._track(path, name))
        return status, payload

    def _deliver(self, path: str, name: str, text: str, on_done: Callable[[bool], None] | None = None) -> None:
        """Post the person's message into an app's session, which runs the agent on it."""
        sid = session_id_for(path)
        with self._lock:
            seeded = sid in self.seeded
        if not seeded and not self.sessions.messages(sid):
            text = f"{session_preamble(name, path)}\n\n{text}"
        self.sessions.ensure(sid, f"Agent App: {name}")
        with self._lock:
            self.seeded.add(sid)
        # Before a build's scaffold step the app directory may not exist yet.
        self.runner.submit(sid, text, path if os.path.isdir(path) else str(engine.apps_dir()), on_done=on_done)

    def transcript(self, path: str) -> dict:
        sid = session_id_for(path)
        messages = [m for m in map(view_message, self.sessions.messages(sid)) if m["text"] or m["tools"]]
        return {"ok": True, "messages": messages[-200:], "busy": self.runner.busy(sid), "error": self.runner.error(sid)}

    def lifecycle(self, verb: str, path: str) -> tuple[int, dict]:
        registered = any(app["path"] == path for app in engine.list_known_apps())
        if verb in ("serve", "stop"):
            if not registered:
                return 404, {"ok": False, "message": "unknown app"}
            result = engine.run_framework([path, verb])
            return (200 if result.ok else 500), {"ok": result.ok, "message": "" if result.ok else (result.stderr or result.stdout).strip()}
        with self._lock:
            building = path in self.builds
        if not registered and not building:
            return 404, {"ok": False, "message": "unknown app"}
        sid = session_id_for(path)
        # The agent stops first: a turn still running would go on writing to,
        # serving, or re-registering the app while it is being removed.
        self.runner.cancel(sid, wait=2 * CANCEL_GRACE_S)
        if registered:
            engine.run_framework([path, "stop"])
            # `remove --yes` backs the app's data up outside the app before deleting it.
            result = engine.run_framework([path, "remove", "--yes"])
            if not result.ok:
                return 500, {"ok": False, "message": (result.stderr or result.stdout).strip()}
        elif os.path.isdir(path) and Path(path).resolve().parent == engine.apps_dir().resolve():
            # A build stopped before it registered the app. What it left is a
            # partial scaffold in the directory this manager chose for it, and
            # leaving it would refuse a rebuild under the same name.
            shutil.rmtree(path, ignore_errors=True)
        with self._lock:
            self.builds.pop(path, None)
            self.seeded.discard(sid)
        try:
            self.sessions.delete(sid)
        except Exception:
            pass  # no session to delete
        return 200, {"ok": True}


def _package_request(body: dict) -> dict:
    """The fields of a page's request passed on to the CLI: strings only, and
    `set` as KEY -> text. `noStart` is honoured for a caller that wants the
    files only (the page itself never sends it)."""
    request: dict = {}
    for key in ("id", "from", "source", "name"):
        value = body.get(key)
        if isinstance(value, str) and value.strip():
            request[key] = value.strip()
    fields = body.get("set")
    if isinstance(fields, dict):
        request["set"] = {k: v for k, v in fields.items() if isinstance(k, str) and isinstance(v, str)}
    if body.get("noStart") is True:
        request["noStart"] = True
    return request


def _declared_length(value: Any) -> int | None:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _reply(status: int, payload: dict) -> JSONResponse:
    return JSONResponse(status_code=status, content=payload)


def _guarded(fn: Callable[..., Any]) -> Callable[..., Any]:
    """Report a failure as the page's JSON shape, never as a bare 500 page."""

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            return _reply(500, {"ok": False, "message": str(exc) or exc.__class__.__name__})

    return wrapper


def build_router(manager: Manager) -> APIRouter:
    # Plain `def` routes: FastAPI runs them on its thread pool, so the CLI
    # calls they make never block the dashboard's event loop.
    r = APIRouter()

    @r.get("/meta")
    @_guarded
    def meta() -> Any:
        return manager.meta()

    @r.get("/apps")
    @_guarded
    def apps() -> Any:
        return {"ok": True, "rows": manager.rows()}

    @r.get("/session")
    @_guarded
    def session(app: str = "") -> Any:
        return manager.transcript(app)

    @r.post("/build")
    @_guarded
    def build(body: dict | None = Body(default=None)) -> Any:
        return _reply(*manager.start_build(body or {}))

    @r.post("/session/send")
    @_guarded
    def send(body: dict | None = Body(default=None)) -> Any:
        return _reply(*manager.send(body or {}))

    @r.get("/checkpoint")
    @_guarded
    def checkpoint(app: str = "") -> Any:
        return _reply(*manager.checkpoints.show(app))

    @r.post("/checkpoint/{step}")
    @_guarded
    def checkpoint_reply(step: str, body: dict | None = Body(default=None)) -> Any:
        if step not in ("answer", "approve"):
            return _reply(404, {"ok": False, "message": "unknown endpoint"})
        return _reply(*manager.checkpoint_reply(step, body or {}))

    @r.post("/app/{verb}")
    @_guarded
    def app_action(verb: str, body: dict | None = Body(default=None)) -> Any:
        path = str((body or {}).get("path") or "")
        if verb == "disconnect":
            return _reply(*manager.disconnect(path))
        if verb not in ("serve", "stop", "remove"):
            return _reply(404, {"ok": False, "message": "unknown endpoint"})
        return _reply(*manager.lifecycle(verb, path))

    @r.post("/connect")
    @_guarded
    def connect(body: dict | None = Body(default=None)) -> Any:
        return _reply(*manager.connect(body or {}))

    @r.get("/connect")
    @_guarded
    def connect_job(job: str = "") -> Any:
        return _reply(*manager.connect_job(job))

    @r.post("/connect/confirm")
    @_guarded
    def connect_confirm(body: dict | None = Body(default=None)) -> Any:
        return _reply(*manager.connect_confirm(body or {}))

    @r.get("/catalogue")
    @_guarded
    def catalogue(search: str = "", source: str = "") -> Any:
        return _reply(*manager.catalogue(search, source))

    @r.post("/inspect")
    @_guarded
    def inspect(body: dict | None = Body(default=None)) -> Any:
        return _reply(*manager.inspect(body or {}))

    @r.post("/install")
    @_guarded
    def install(body: dict | None = Body(default=None)) -> Any:
        return _reply(*manager.install(body or {}))

    @r.get("/install")
    @_guarded
    def install_job(job: str = "") -> Any:
        return _reply(*manager.install_job(job))

    @r.post("/import/agent")
    @_guarded
    def import_agent(body: dict | None = Body(default=None)) -> Any:
        return _reply(*manager.start_import(body or {}))

    # The zip itself, not JSON, read as it arrives: async, so the body streams
    # through this route rather than being buffered whole first.
    @r.post("/upload")
    async def upload(request: Request) -> Any:
        try:
            saving = engine.Upload(_declared_length(request.headers.get("content-length")))
        except engine.UploadTooLarge as exc:
            return _reply(413, {"ok": False, "message": str(exc)})
        try:
            async for chunk in request.stream():
                saving.write(chunk)
        except engine.UploadTooLarge as exc:
            return _reply(413, {"ok": False, "message": str(exc)})
        except Exception as exc:
            saving.abort()
            return _reply(500, {"ok": False, "message": str(exc) or exc.__class__.__name__})
        return _reply(200, {"ok": True, "file": saving.finish()})

    return r


def dispatch(manager: Manager, method: str, path: str, query: str = "", body: Any = None, *,
             stream: Any = None, length: int | None = None) -> tuple[int, dict]:
    """The same routes as `build_router`, for a host with no FastAPI app to
    mount a router on (the hermes-webui backend). `path` is relative to
    `/api/plugins/agent-app`. `/upload` reads `stream` (chunks of bytes, of
    the declared `length`) instead of a JSON body."""
    body = body if isinstance(body, dict) else {}
    params = parse_qs(query)
    try:
        if method == "GET" and path == "/meta":
            return 200, manager.meta()
        if method == "GET" and path == "/apps":
            return 200, {"ok": True, "rows": manager.rows()}
        if method == "GET" and path == "/session":
            app = (params.get("app") or [""])[0]
            return 200, manager.transcript(app)
        if method == "GET" and path == "/catalogue":
            return manager.catalogue((params.get("search") or [""])[0], (params.get("source") or [""])[0])
        if method == "GET" and path == "/install":
            return manager.install_job((params.get("job") or [""])[0])
        if method == "GET" and path == "/connect":
            return manager.connect_job((params.get("job") or [""])[0])
        if method == "GET" and path == "/checkpoint":
            return manager.checkpoints.show((params.get("app") or [""])[0])
        if method == "POST" and path == "/connect":
            return manager.connect(body)
        if method == "POST" and path == "/connect/confirm":
            return manager.connect_confirm(body)
        if method == "POST" and path == "/upload":
            return manager.upload(stream if stream is not None else (), length)
        if method == "POST" and path == "/inspect":
            return manager.inspect(body)
        if method == "POST" and path == "/install":
            return manager.install(body)
        if method == "POST" and path == "/import/agent":
            return manager.start_import(body)
        if method == "POST" and path == "/build":
            return manager.start_build(body)
        if method == "POST" and path == "/session/send":
            return manager.send(body)
        if method == "POST" and path in ("/checkpoint/answer", "/checkpoint/approve"):
            return manager.checkpoint_reply(path[len("/checkpoint/"):], body)
        if method == "POST" and path.startswith("/app/"):
            verb = path[len("/app/"):]
            if verb == "disconnect":
                return manager.disconnect(str(body.get("path") or ""))
            if verb not in ("serve", "stop", "remove"):
                return 404, {"ok": False, "message": "unknown endpoint"}
            return manager.lifecycle(verb, str(body.get("path") or ""))
        return 404, {"ok": False, "message": "unknown endpoint"}
    except Exception as exc:
        return 500, {"ok": False, "message": str(exc) or exc.__class__.__name__}


# One manager per process: the dashboard mounts `router`, and the hermes-webui
# backend dispatches to the same MANAGER.
MANAGER = Manager.default()
router = build_router(MANAGER) if APIRouter is not None else None
