# Blueprint reference — rust-react

A React (Vite) View + a Rust (tiny_http) server + a SQLite store, with a
native Rust A2App adapter compiled into the same binary.

Where the `creator`/`modify` skill says "per your stack", the answer is here. If
this file and the source disagree, the source wins.

## Read this first

The scaffold gives you a complete, runnable starter app — the A2App adapter, a
working data model, and a full React View — which you edit into your own:

- **entities** — the data model in `src/schema.rs` (see **Schema** below);
- **custom operations** — declared in `operations()` + `operations.json` and
  implemented behind `operation_runner` (see **Operations**);
- **the View** — the React app in `index.html` + `view/`, built on the shipped
  shared components and design tokens (see **The View**).

The starter models a to-do list; replace it with your own entities, operations,
and screens.

## File map — who owns what

Every file that ships on a fresh scaffold, in the order you meet them:

| Path | Owner | What it is |
|---|---|---|
| `src/schema.rs` | **YOURS** | the data model + operations: `entities()`, `operations()`, `events()`, `seed()` (declarative `json!` values), `operation_runner` (the implementations), and the optional hooks on `App` — `capabilities` and `permissions_of`. Edit this to evolve the app; `describe`/`schemaVersion` derive from it. |
| `operations.json` | **YOURS** | the operation declarations `describe` and approval read (name, module, typed params, entity, appliesWhen, flags). Byte-mirror of `operations()` in `src/schema.rs`. |
| `index.html` | **YOURS** | the Vite entry: links `tokens.css`/`ui.css`, mounts `#root`, loads `view/main.jsx`. |
| `view/main.jsx` | **YOURS** | React root: StrictMode + ToastProvider + App; imports `updater.js` to start the update watcher. |
| `view/App.jsx` | **YOURS** | the View logic: state machine (loading/ready/error), add/advance/delete actions, filters, the `a2app:datachange` listener, boot. |
| `view/api.js` | **YOURS** | the one fetch wrapper — 10 s timeout, GET retry-once, readable error messages. |
| `view/Icon.jsx` · `view/toast.jsx` · `view/ConfirmDialog.jsx` · `view/format.js` | **YOURS** | the shared pieces — icon set, `useToast`, `useConfirm` (in-app dialog, never `window.confirm`), day formatting. One impl each; compose, never re-implement. |
| `view/updater.js` | **YOURS** | the runtime bridge to the system-owned update watcher, which also follows a host's theme. Keep it when you rewrite the View. |
| `public/tokens.css` | **YOURS** | design tokens (the kit sheet): foundation `--agent-app-*` + semantic bridge, light + dark + style packs. Re-point values; keep the NAMES stable. |
| `public/ui.css` | **YOURS** | component styles (buttons, cards, list rows, dialog, toasts). Consumes semantic tokens only. |
| `vite.config.js` | **YOURS** | the View build: React plugin, `dist/` output, dev-server proxy to the running app. |
| `AGENT_APP.md` | **YOURS** | the app's manual, which every agent operating it reads first (`a2app <dir> manual`): what it is for, its modules, recipes and rules. Never a list of entities or operations: the screens show those. |
| `reference/requirements.md` | **YOURS** | the binding spec — Part A (SRS) + Part B (tech spec + Quality Conformance). |
| `reference/tasks.md` | **YOURS** | the build ledger — one task per feature/quality item, ticked as you complete it. |
| `reference/blueprint.md` | reference | this file — the stack map. |
| `.gitignore` | **YOURS** | ignores `data/`, `dist/`, `target/`, credentials, and framework state. Extend for your own artifacts. |
| `package.json` | build | the View's dependencies (react, vite) + scripts (`build` = vite build, `dev:ui` = vite dev server). Referenced by the pipeline. |
| `Cargo.toml` | build | the server's dependencies (tiny_http, serde_json, rusqlite, sha2, and getrandom/pbkdf2/subtle/base64 for accounts and credentials). Referenced by the pipeline. |
| `manifest.json` | **YOURS**: `name`, `authMode`, `modules`, `appVersion`, `transports`, `capabilities`; every other key hash-locked | app identity, `modules[]`, `authMode`, `pipeline` (install/build/start/health). |
| `src/main.rs` | SYSTEM (hash-locked) | the tiny_http server: arg dispatch (`--selftest`/`--check-ops`/`--promote-check`), HTTP ↔ the adapter's `dispatch()`, the built View (`dist/`) with cache validators, `/_a2app/update.js`, structured logs. Never edit. |
| `src/a2app_adapter.rs` | SYSTEM (hash-locked) | the served surface + pure rules (parity with `@a2app/rules`) + the SQLite store. Never edit. |
| `a2app-update.js` | SYSTEM (hash-locked) | the update watcher served at `/_a2app/update.js` — detects code vs. data staleness in an open tab, and applies the theme of a host that frames the app. Never edit. |
| `a2app-account.html` | SYSTEM (hash-locked) | the framework's account page at `/_a2app/account`: sign in, accept an invite, people (owner), the agents acting for you. The same file in every blueprint. Never edit. |
| `dist/` | build output | the compiled View (`npm run build`). Git-ignored; served by the Rust server. Never edit by hand. |
| `target/` | build output | cargo's build artifacts. Git-ignored. |
| `data/` | runtime | the live SQLite database (git-ignored, created on first boot). Never edit by hand; never commit. |

SYSTEM files are hashed in `.a2app/system-hashes.json`; the gate fails the build
if one changes. Need a variant of a shared component? Wrap it in `view/`, never
edit the locked original.

## Mental model

- The **adapter is the only agent surface.** A human uses the View; an agent
  operates the same records through A2App. Both converge on the SQLite store.
- **`src/schema.rs` is the single source of truth for the model.** You never
  hand-write `describe` — the adapter derives it (and `schemaVersion`) from your
  schema. Change the schema, and every A2App screen updates.
- **The store is schema-derived and additive.** Records are JSON rows in one
  SQLite table keyed (entity, id); there are no migration files on this stack.
  Add a field to the schema and it is simply available; existing rows keep
  their stored values. This is the opposite of the pocketbase stack — do not go
  looking for a `migrations/` directory.
- **The View is served BUILT.** `vite build` compiles `index.html` + `view/`
  into `dist/`; the Rust server serves `dist/` with real cache validators. A
  source edit does nothing until the next build.
- **The React sources live in `view/`, not `src/`** — `src/` belongs to cargo
  (the Rust server and adapter). `index.html` loads `/view/main.jsx`, and Vite
  bundles from there.

## Schema — entities & fields

Edit `src/schema.rs`. It stays declarative: the model is `serde_json::Value`s
built with the `json!` macro.

```rust
pub fn entities() -> Value {
    json!({
        "<entity>": {
            "module": "<module-from-manifest>",   // REQUIRED — every entity names its module
            "summary": "one line shown beside it on the module screen",
            "fields": [
                { "name": "title", "type": "string", "required": true, "max": 200 },
                { "name": "status", "type": "enum", "values": ["todo", "doing", "done"] },
                { "name": "due", "type": "string", "max": 10, "dayKey": true },  // "YYYY-MM-DD"
                { "name": "created", "type": "datetime", "readOnly": true },     // server-set
            ],
        },
    })
}

pub fn seed() -> Value { json!({ "<entity>": [ { "id": "…", "title": "…" } ] }) }
```

**Field types** (the A2App protocol vocabulary): `string` · `number` ·
`boolean` · `datetime` · `enum` (+ `values`) · `ref` (+ `entity`) · `list<enum>`
· `list<ref>` · `json` · `binary`. Field flags: `required`, `readOnly`
(server-managed, agents may not write it), `max`, and `dayKey: true` for a
whole-day text field advertised as `YYYY-MM-DD`.

**Seeding:** `seed()` is applied when the store is built fresh (first boot,
`dev`, and after `promote`). Seeded data survives; test data you add at runtime
does not carry to a fresh DB.

## Operations — anything beyond plain CRUD

Plain create/read/update/delete needs no operation — the records API covers it.
A declared operation is required only for behavior beyond that. Declare it in
**two places that must agree**, then implement it:

1. `operations()` (in `src/schema.rs`) — and the identical row in
   `operations.json`.
2. `operation_runner` — the match arm resolving the name to its implementation.

```rust
pub fn operation_runner(name: &str) -> Option<Runner> {
    match name {
        "clear-done" => Some(run_clear_done),
        "list-done" => Some(run_list_done),
        "complete-task" => Some(run_complete_task),
        _ => None,
    }
}

// clear-done's preview ("preview": "list-done" in its declaration): shown to
// the person who approves the call. If it changes before they decide, nothing
// runs. Only what decides the call, in a stable order.
fn run_list_done(_args: &Value, _ctx: &Value, store: &mut Store) -> Result<Value, String> {
    let listed = store.list_records("tasks", &json!({ "sort": "id" })).map_err(|e| e.to_string())?;
    let items = listed["items"].as_array().cloned().unwrap_or_default();
    let done = items.iter().filter(|rec| rec["status"] == "done");
    Ok(json!({ "tasks": done.map(|rec| json!({ "id": rec["id"], "title": rec["title"] })).collect::<Vec<_>>() }))
}

fn run_complete_task(args: &Value, _ctx: &Value, store: &mut Store) -> Result<Value, String> {
    let id = args.get("task").and_then(Value::as_str).unwrap_or("");
    let mut task = match store.get_record("tasks", id) {
        Some(t) => t,
        None => return Ok(json!({ "ok": false, "reason": "no such task" })),
    };
    task["status"] = json!("done");
    store.put_record("tasks", task); // a fetched record is a copy — put it back
    Ok(json!({ "ok": true }))
}
```

- **Runner signature:** `fn(&Value, &Value, &mut Store) -> Result<Value, String>`
  — (args, ctx, store) to a JSON-able result; an `Err` (or a panic) surfaces
  as a 500 `operation_failed` envelope, and the app carries on. `store` is the
  SQLite-backed record store — `list_records(entity, query)` ·
  `get_record(entity, id)` · `put_record(entity, record)` ·
  `delete_record(entity, id)`. Writes are durable when the call returns; there
  is no separate persist() step.
- **To refuse a call with a code of your own**, return
  `Result<Value, OperationError>` and declare `operation_runner` as
  `-> Option<Runner<OperationError>>` (every runner then uses it; `?` on a
  `String` error still works and is still a 500).
  `Err(OperationError::new("over_budget", "That would go over budget.").status(402).with("limit", json!(3)))`
  answers 402 with that `code`, `message` and `limit` — 400 when no status is
  set.
- **Arguments are guarded before your runner sees them**, by the same rules as
  a record write: an undeclared, ill-typed or missing `required` parameter is
  a 400 (`unknown_field`, `invalid_*`, `missing_required`), and nothing runs —
  not even the approval prompt of a destructive operation. A caller's
  `Idempotency-Key` makes a repeat a `409 duplicate_request`.
- **A fetched record is a COPY** — mutate it, then `put_record` it back, or
  the change never happened.
- **`params` is REQUIRED and typed** (same vocabulary as fields); use `{}` for
  none. The record screen renders it as the signature — args described only in
  prose can neither be shown nor checked.
- **`entity`** attaches the op to a record screen; **`appliesWhen`** decides
  availability on a given record and the adapter derives the blocked reason from
  it. Comparisons only — `eq`, `ne`, `in`, `notIn`, `isBlank`, composed with
  `all`/`any`/`not`. Never a natural-language rule.
- **Flags:** `destructive: true` (a person approves it: an agent's call
  answers `428 approval_required` with `approval.url`, the link where the
  person approves or declines it on the account page; once they approve, it
  runs, and the agent's same call again returns its result. A person's own
  call, and the app's admin credential, run it at once), `readOnly: true` (no
  side effects), `idempotent: true` (safe to repeat).
- **`preview`** on a destructive operation names the read-only operation that
  says what it would do; its parameters are a subset of the destructive one's.
- The gate step **"operations resolve"** fails the build if any declared
  operation has no runner behind `operation_runner`.

## The View — `index.html` + `view/`

A React SPA over the same records API the agent uses. Same-origin writes are
trusted by the adapter, so the browser needs no token.

**Records API** the View calls (PocketBase-compatible REST, served by the adapter):

| Call | Meaning |
|---|---|
| `GET /api/collections/<entity>/records?sort=-created&page=1&perPage=100&filter=status = "todo"` | list; returns `{ items, totalItems }` |
| `POST /api/collections/<entity>/records` (JSON body) | create; returns the stored record |
| `PATCH /api/collections/<entity>/records/<id>` | update |
| `DELETE /api/collections/<entity>/records/<id>` | delete |
| `GET /api/_a2app` | identity (app name, versions) |
| `POST /api/ops/<name>` (JSON body: the operation's params) | run a declared operation; returns its runner's result. The View's only way to queue agent work: a runner's `trigger` (see App→agent triggers) |
| `GET /api/_a2app/whoami` | who is using the app: `principalName` and `role` of the signed-in person on a multi-user app; the owner on `authMode: none` |

Call both through `api()`, like the records: `api("/api/ops/request-triage", { method: "POST", body: JSON.stringify({ task: id }) })`. A same-origin call needs no credential; on a multi-user app the person's session makes it.

Always render back what the server **stored**, not what you sent. Never render an
unbounded collection — page with `perPage`.

**Shared pieces — `view/`** (one implementation each; import, don't rebuild):
`<Icon name size>` · `useToast()` → `toast(kind, message)` ·
`useConfirm()` → `[confirm, confirmElement]` (in-app dialog — never
`window.confirm`) · `api(path, init)` · `fmtDay(dayKey)` · `isPastDay(dayKey)`.
Component styles are plain CSS classes in `public/ui.css`.

**Tokens — `public/tokens.css`:** the kit sheet — `--agent-app-*` foundation →
semantic bridge. Components consume ONLY semantic tokens (`--bg-surface`,
`--text-primary`, `--accent-solid`, `--danger-solid`, `--focus-ring`, `--sp-*`,
`--r-*`, `--fs-*`, `--dur-*`, …). Theme by re-pointing the foundation or picking
a `[data-style]` pack; keep the names stable. Light and dark both resolve every
token and hold WCAG AA. Never hardcode a value where a token exists. Framed by
a host (an agent harness that embeds the app), the update watcher sets
`data-theme` and `data-style` on `<html>` from the host's theme as the person
switches it; standalone, the OS scheme applies.

**Realtime / staleness — `view/updater.js`** bridges to the system-owned
watcher (`/_a2app/update.js`, a RUNTIME import the bundler must leave alone).
It reloads the tab on a CODE change when nothing is unsaved, and on a DATA
change (an agent wrote through A2App) dispatches `a2app:datachange` on `window`
so the View re-reads without discarding a half-typed form. Keep the bridge and
the listener when you rewrite the View. Do not add your own polling or reload
logic.

**Building:** `npm run build` (part of the pipeline build step) compiles the
View into `dist/`. For tight iteration `npm run dev:ui` runs Vite's dev server
with `/api` and `/_a2app` proxied to the running app — start the app first
(`agent-app <dir> serve` or `dev`).

## External data (third-party APIs)

Call the internet from the **backend only** — never the frontend (CORS breaks,
keys leak). On this stack the backend seam you own is the **operation runner**:
runners execute in-process in the Rust server. The starter deliberately ships
no HTTP client crate — add one (e.g. `ureq`) to `Cargo.toml` when a feature
needs it, and put third-party calls (and any secret-bearing request) in a
runner, exposing the result as records or an operation return. `src/main.rs` is
system-owned, so boot-time fetches are not your seam — model an initial sync as
a runner (e.g. a `refresh` operation) that fills the store when it is empty.

## App→agent (tasks/events)

**This blueprint supports them.** An operation runner reaches the queue through
the `store` it is handed, and the event types it may fire are declared in
`src/schema.rs`:

```rust
pub fn events() -> Value {
    json!([{ "type": "invoice.needs_review" }]) // every type a runner fires
}

fn run_request_review(args: &Value, _ctx: &Value, store: &mut Store) -> Result<Value, String> {
    let id = args.get("invoice").and_then(Value::as_str).unwrap_or("");
    let fired = store.trigger("invoice.needs_review", &json!({ "invoice": id }), Some("review"))?;
    Ok(json!({ "ok": true, "queued": fired["taskId"] }))
}
```

`store.trigger(etype, payload, capability)` emits the event and, when a
capability is given, puts a task on the app's queue; it returns
`{"eventId", "taskId"}`. With `None` it only announces something — nothing is
queued and no agent is handed it. An undeclared type is an `Err`. The starter's
`request-triage` operation is the worked example.

- **Declare the type in `events()` first.** A type that is not declared is
  refused at the moment of firing — inside the operation, in front of a user.
- **Firing the same occurrence twice makes one task.** The same type,
  capability and payload, asked by the same person, return the task already
  queued rather than a second — while that task is open. Once it is completed,
  failed or canceled, firing it again queues a new one, so asking again needs
  nothing special.
- **Send ids, not prose or copies.** The agent re-reads the record itself, so a
  copy is stale by the time it is read, and prose in a payload is an instruction
  the app does not get to give: on the agent's side it is fenced and labelled as
  data.
- **The agent acts as whoever asked.** The task records the runner's caller
  (the adapter passes it to `store.trigger` for you), and the bridge runs the
  agent with a credential for that person: it sees and changes only what they
  could, and dies when the task ends. Say what the work needs in
  `App::capabilities` in `src/schema.rs` — `json!({ "triage": { "scopes":
  ["data:tasks:read", "data:tasks:write"] } })` — and the credential holds no
  more; a capability left out gets `*`, still within that person's reach.
- There is **no declarative trigger manifest**, and none is coming — what the
  agent does is the agent's decision, which is what keeps a compromised app from
  steering it. Do not invent a manifest format.
- Prefer plain code for plain events. A task is for work a person would
  otherwise have to think about, and it must be idempotent: a task can be
  redelivered if an agent dies holding it.

The queue only moves when something is listening: `agent-app <dir> bridge start`,
or a harness polling `a2app <dir> tasks next --wait`.

**Show the queued work in the View.** Keep the returned `taskId` on the record
and follow it from the UI with a same-origin `GET /api/_a2app/tasks/{id}`, polled
only while it is unfinished. The View needs no credential for this read: on a
single-user app it is trusted, and on a multi-user app the person's session
makes it — a person reaches the tasks they asked for, and an owner every task.
A 404 means the task has been pruned (or was never theirs), so drop the
indicator. Don't retry it. Render queued → working (`progress.step`) → done or
failed (`reason`, plus a way to ask again). The creator skill lists the states.
A button that goes quiet after it queues work looks broken.

## Accounts and whose records (`authMode: multi-user`)

Scaffold with `--auth-mode multi-user` for an app with accounts. The adapter
then holds the accounts and sessions itself — they are never records — and the
View needs no auth code of its own:

- **Signing in** happens on the framework's account page, `/_a2app/account`. A
  request from the View with no session answers `401 sign_in_required`, and
  `view/api.js` sends the person there; it sends them back afterwards.
- **The first owner** comes from `agent-app <dir> owner`, which prints a
  one-time setup link. Owners invite everyone else from the account page (or
  `agent-app <dir> invite`). Nobody's password passes through the CLI or an
  agent.
- **Whose records.** `"ownedBy": "<field>"` on an entity names a `readOnly`
  string field the adapter fills with the creator's principal. A member then
  lists, reads, changes and deletes only its own records (anyone else's answer
  404); an owner sees all. The starter's `tasks` is owned by `owner`.
- **Runners** get the caller as `ctx` (`ctx["principal"]`, `ctx["role"]`, …)
  and must hold themselves to the same rule for records they touch — the
  starter's `mine` helper in `src/schema.rs` is the pattern.
- **What each person may do.** Add `pub fn permissions_of(&self, principal:
  &Value) -> Vec<String>` to the `impl App` block in `src/schema.rs` to return
  the scopes a person may use (`data:<entity>:read|write`, `op:<name>`, `*`);
  every agent acting for them is limited to the same, on every request. The
  starter leaves it out, so everyone may use everything (their records stay
  their own).
- **Hooks are optional.** `capabilities` and `permissions_of` are methods on
  `App`; one you leave out takes the adapter's default (`{}` and `*`), so an app
  written before accounts existed builds unchanged.

On `authMode: none` the same code runs with one principal, `owner`: every
record is the owner's and nothing is filtered.

## Reaching the app from another machine

The app listens on loopback and answers only to its own names. To let people and
agents reach it from elsewhere, tell it the address they will use, with
`A2APP_PUBLIC_URL`:

- **Behind a TLS proxy (recommended).** Keep the default bind (`A2APP_HOST`
  unset: loopback), put a proxy that terminates TLS in front, and serve with the
  public address. With Caddy, which keeps the original `Host`:

      crm.example.com {
          reverse_proxy 127.0.0.1:<port>
      }

      A2APP_PUBLIC_URL=https://crm.example.com agent-app <dir> serve

  An agent elsewhere then operates it as `a2app https://crm.example.com`, with
  a credential the owner gives it.
- **Through an SSH tunnel.** Nothing to configure: `ssh -L 9000:127.0.0.1:<port>
  <host>`, then `a2app http://localhost:9000`. The tunnel ends on loopback, and
  carries the token encrypted.
- **Listening on the network directly** (`A2APP_HOST=0.0.0.0`) needs an `https`
  `A2APP_PUBLIC_URL`; otherwise the app refuses to start, because the agent
  token would cross the network in clear. A plain-`http` public URL is refused
  for the same reason unless it names this machine (a tunnel).

A request under any other host name is refused `403 forbidden_host`: the app
answers only to loopback and the host of `A2APP_PUBLIC_URL`. That refusal is
also what stops a page whose DNS re-resolves to 127.0.0.1 from reading the app.

Behind an https `A2APP_PUBLIC_URL` the session cookie is `SameSite=None; Secure;
Partitioned`, so a person stays signed in to the app inside a harness page that
embeds it (on loopback http it is `SameSite=Lax`). Who may embed the app's pages
is `A2APP_FRAME_ANCESTORS`, sent as `Content-Security-Policy: frame-ancestors`
on every page of the View: unset, the app itself and harness pages on the
viewer's machine (`http://127.0.0.1:*`, `http://localhost:*`); `none`, the app
alone; otherwise space- or comma-separated origins such as
`https://portal.example.com` or `https://*.corp.example.com:8443`. An entry that
is not an origin is refused at start.

## Build, run, gate

`manifest.json`'s `pipeline` drives everything (`install` → `build` → `start`,
health at `/api/_a2app`). Never start a server by hand.

```bash
agent-app <dir> dev        # boot the candidate on a hidden port: fresh seeded store, prints the dev URL
agent-app <dir> validate   # framework files → build → adapter self-test → operations resolve → ownership canon → describe budget (on dev)
agent-app <dir> serve      # launch LIVE as a managed, health-polled background process; prints the URL
agent-app <dir> promote    # requires the gate pass; backup, cargo run -- --promote-check, destroys the dev instance
```

Toolkit gate steps (from `a2app.toolkit.json`): **"cargo build + adapter
self-test"** (`cargo run --quiet -- --selftest` — building the binary IS the
compile check, and the selftest proves rules parity) and **"operations
resolve"** (`cargo run --quiet -- --check-ops`). `lifecycle.dataDir` is `data/`.

**Environments (one tree, redirected inputs).** `src/main.rs` reads `PORT`,
`A2APP_DATA_DIR` and `A2APP_ENV` from the framework. The dev instance runs
against a disposable per-boot SQLite store and serves `dist/` directly — a
View edit needs a rebuild to show; a server/schema edit needs `cargo build`
and `dev` again. The LIVE instance serves a boot-time snapshot of `dist/`
(`.a2app/public`), so edits never reach users until promote + serve.

## Footguns for this stack

- **Two files, one truth.** Every operation lives in BOTH `operations()` (in
  `src/schema.rs`) and `operations.json`, byte-agreeing on
  name/module/params/flags. The gate fails a mismatch.
- **The View is served built.** Editing `view/` changes nothing a browser sees
  until `npm run build` runs. If the app looks stale, check `dist/` before
  debugging the server.
- **No migrations here.** Schema is declarative and additive; do not look for or
  create a `migrations/` directory.
- **Empty-DB first paint.** A fresh app has no records — the View must render its
  loading/empty/error states without erroring. The verifier fails any first-paint
  error.
- **Keep the update-watcher bridge.** Rewriting the View without `view/updater.js`
  (the runtime import of `/_a2app/update.js`) leaves already-open tabs stale
  forever.
- **A fetched record is a copy — put it back.** `store.get_record` returns an
  owned value; mutating it changes nothing until `store.put_record` writes it.
- **The first `cargo build` is slow.** rusqlite's `bundled` feature compiles
  SQLite itself into the binary; that one-time cost is why the app needs no
  system SQLite. Subsequent builds are incremental and fast.
