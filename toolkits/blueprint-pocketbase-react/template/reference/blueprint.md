# Blueprint reference — pocketbase-react

A PocketBase backend + a React frontend, with the A2App adapter running as
in-process PocketBase JS hooks (`pb/pb_hooks/_a2app*.js`). PocketBase serves
records natively; the adapter adds identity + describe, a guard that validates
the raw request body before PocketBase coerces it, declared operations
(`POST /api/ops/{name}`), the app→agent task queue and event log, who may do
what (agent credentials, and accounts on a multi-user app), and the app's MCP
endpoint.

Where the `creator`/`modify` skill says "per your stack", the answer is here. If
this file and the source disagree, the source wins.

## Read this first

The scaffold gives you the A2App adapter and the framework files. You build what
the app actually does:

- **entities** — PocketBase collections, defined by JavaScript migration files
  under `pb/pb_migrations/` (a migration is a `.js` file PocketBase runs at boot
  to create or alter collections — see **Schema** below);
- **operations** — declared in `operations.json`, run by a function of the same
  name in `pb/pb_hooks/operations.js` (see **Operations**);
- **the View** — the React (Vite) starter app in `ui/`, compiled by the pipeline
  build into `pb/pb_public/`, which PocketBase serves (see **The View**).

A freshly scaffolded app is the starter to-do list: one migration creates the
`tasks` collection (with a welcome row), `operations.js` runs five operations
including `request-triage`, which queues work for an agent, and the View shows
that work until it is done. Replace all three with your own.

## File map — who owns what

**Ships on a fresh scaffold:**

| Path | Owner | What it is |
|---|---|---|
| `operations.json` | **YOURS** | the operation declarations `describe` and approval read (name, module, typed params, entity, appliesWhen, flags, preview). |
| `pb/pb_hooks/operations.js` | **YOURS** | the operation RUNNERS (one per declared operation, same name), the `events` this app may emit, the `readOnly` fields only runners write, whose records are whose (`ownedBy`), what each capability's agent may do (`capabilities`), and optionally what each person may do (`permissionsOf`), operations run by a route handler (`handlers`), routes open to anyone (`publicRoutes`), what to do when a task moves (`onTask`), and accounts the app keeps itself (`accounts`). Loaded with `require()`, never as a hook file. |
| `pb/pb_migrations/1759622400_created_tasks.js` | **YOURS** | the starter's `tasks` collection (with its `owner` field and access rules chosen by the app's mode) and welcome row — the first link in your migration chain. Never edit it once applied; change `tasks` with a new migration. |
| `AGENT_APP.md` | **YOURS** | the app's manual, which every agent operating it reads first (`a2app <dir> manual`): what it is for, its modules, recipes and rules. Never a list of entities or operations: the screens show those. |
| `reference/requirements.md` | **YOURS** | the binding spec — Part A (SRS) + Part B (tech spec + Quality Conformance). |
| `reference/tasks.md` | **YOURS** | the build ledger — one task per feature/quality item, ticked as you complete it. |
| `reference/blueprint.md` | reference | this file — the stack map. |
| `.gitignore` | **YOURS** | ignores `pb/pb_data`, credentials, the binary, and the built View (`pb/pb_public/`). Extend as needed. |
| `ui/index.html` · `ui/src/**` | **YOURS** | the React View source: App, shared pieces (Icon, `useToast`, `useConfirm`, `api`, formatting). Compiled into `pb/pb_public/` by the pipeline build. |
| `ui/public/tokens.css` · `ui/public/ui.css` | **YOURS** | the kit design-token sheet + component styles, copied through the build verbatim. Re-point token values; keep the names stable. |
| `ui/vite.config.js` · `ui/package.json` | build | the View build: React plugin, output to `../pb/pb_public`, dev-server proxy to the running app. |
| `manifest.json` | **YOURS**: `name`, `authMode`, `modules`, `appVersion`, `transports`, `capabilities`; every other key hash-locked | app identity, `modules[]` **and their `entities[]`** (the collection→module map you maintain), `authMode`, `pipeline`. |
| `pb-serve.mjs` | SYSTEM (hash-locked) | the cross-platform launcher `pipeline.start` runs. Reads `PORT`/`A2APP_DATA_DIR`/`A2APP_ENV`, hands migrations the app's mode (`A2APP_AUTH_MODE`), ensures the superuser, snapshots the View for live boots, and runs `pocketbase serve` (or `--migrate` for promote, `--fetch` for install, `--build` for build). Never edit. |
| `pb/pb_hooks/_a2app.pb.js` | SYSTEM (hash-locked) | the adapter hook REGISTRATIONS — thin one-liner handlers that `require()` the impl module (PocketBase runs each handler isolated from file scope). Never edit. |
| `pb/pb_hooks/_a2app_impl.js` | SYSTEM (hash-locked) | the adapter IMPLEMENTATION: identity, describe, the record guards, operations and approval, the task queue and event log, credentials, accounts, sessions, device sign-in, and what the MCP endpoint needs of PocketBase, loaded via `require()` from the handlers. Never edit. |
| `pb/pb_hooks/_a2app_mcp.js` | SYSTEM (hash-locked) | the MCP protocol, as pure code: the ten tools, versions and refusals, and the request each tool makes of the app's own routes + `--selftest`. Never edit. |
| `pb/pb_hooks/_a2app_rules.js` | SYSTEM (hash-locked) | the pure rules (guard, predicates, fingerprint, operation args, approvals and previews, transports, dedup keys, task lifecycle, sweep, scopes and the ceiling, credentials, cookies, user codes, sign-in limits, device polling and confirmation) + `--selftest`. Never edit. |
| `pb/pb_hooks/_a2app_handlers.js` | SYSTEM (hash-locked) | runs an operation listed under `handlers`: makes the call look like a request to a PocketBase route handler, and its answer look like the protocol's. Never edit. |
| `pb/pb_hooks/_a2app_ai.js` | SYSTEM (hash-locked) | a language model for the app's own code (`available()`, `ask()`), lent by the program that runs the app. `require()` it; never edit. |
| `pb/pb_hooks/_a2app_upgrade.js` | SYSTEM (hash-locked) | on the first start of an app that came from the marketplace's `blueprint-pocketbase-kit`, moves its tasks, events and agent credentials to this adapter. Does nothing on any other. Never edit. |
| `pb/pb_migrations/1759622300_a2app_accounts.js` | SYSTEM (hash-locked) | prepares PocketBase's `users` collection to hold a multi-user app's accounts (`login`, `role`, `active`), turns off PocketBase's own sign-in and locks its rules, unless the app keeps its own accounts. Applied once, before your migrations. Never edit. |
| `pb/pb_migrations/1759622310_a2app_limits.js` | SYSTEM (hash-locked) | turns on PocketBase's request limits, per address and minute: 30 sign-ins, 1,200 record requests, 300 operations. Applied once; the owner may change them in the PocketBase dashboard. Never edit. |
| `a2app-account.html` | SYSTEM (hash-locked) | the framework's account page at `/_a2app/account`: sign in, accept an invite, people (owner), the agents acting for you. The same file in every blueprint. Never edit. |
| `a2app-update.js` | SYSTEM (hash-locked) | the update watcher served at `/_a2app/update.js` — reloads an open tab onto a new build, and applies the theme of a host that frames the app. The same file in every blueprint with a View. Never edit. |

**You create or obtain (nothing ships for these):**

| Path | Owner | What it is |
|---|---|---|
| `pb/pocketbase` (`pb/pocketbase.exe` on Windows) | runtime | the PocketBase binary, **pinned to v0.39.7** (the adapter targets the 0.39 JSVM API). The pipeline's `install` fetches it (`node pb-serve.mjs --fetch`: the official release for this OS/arch, checked against the SHA-256 the launcher carries); nothing runs without it. `pb-serve.mjs` picks the right name per platform and refuses to launch a non‑0.39.x build. Git-ignored. |
| `pb/pb_migrations/*.js` | **YOURS** | every further collection (entity) change, as a new PocketBase JS migration. |
| `pb/pb_hooks/<name>.pb.js` | **YOURS** | your own hooks, if you need any beyond operations: a record event hook, a cron job, an outbound sync. Never touch `_a2app*`. |
| `pb/pb_public/**` | build output | the COMPILED React View (`npm --prefix ui run build`); PocketBase serves it statically. Git-ignored; edit `ui/src/`, never this. |
| `pb/pb_data/` | runtime | the live database (git-ignored, created on first boot). Never edit by hand; never commit. |

SYSTEM files are hashed in `.a2app/system-hashes.json`; the gate fails the build
if one changes. Need a variant of adapter behavior? You cannot edit the hooks —
model it as your own collection field, migration, or operation hook instead.

## Mental model

- The **adapter is the only agent surface.** PocketBase serves records; the hooks
  add the protocol surface and validate raw writes via
  `onRecordCreateRequest`/`onRecordUpdateRequest`.
- **Queue and access state is the adapter's, not yours.** Tasks, events,
  approval requests, agent credentials, sessions, invites and device sign-in
  requests live in tables of their own in `data.db` (`_a2app_tasks`,
  `_a2app_events`, `_a2app_approval_requests`, `_a2app_grants`, `_a2app_sessions`, …),
  created at boot, every secret stored only as its SHA-256. They are not
  collections, so they never appear in describe or the records API, and you
  never migrate them. They survive a restart; a dev boot starts empty. The one
  exception is accounts: on a multi-user app they are records of PocketBase's
  `users` collection, so your collection rules can name the signed-in person
  (see **Accounts and whose records**).
- **`describe`/`schemaVersion` are derived from the LIVE collection schema** — so
  they can never drift from what the database actually holds. You never
  hand-write describe.
- **Entities are PocketBase collections, and the module mapping lives in the
  manifest.** A PocketBase collection cannot carry a module of its own, so
  `manifest.json`'s `modules[].entities` names which collections belong to each
  module. Create a collection without listing it there and it has no screen and
  cannot be walked.

## Schema — collections via migrations

Entities are PocketBase **collections**. Create and evolve them with PocketBase
JS migrations under `pb/pb_migrations/` (or the admin UI, which writes a migration
for you). The exact migration API is PocketBase's own and moves between PocketBase
versions — follow the PocketBase JS-migrations documentation for the pinned
version (v0.39.7) rather than guessing. The framework rules on top of it:

- **Additive only. A migration filename is its identity in the live database.**
  Never edit, rename, or delete a migration that has already been applied (after
  any successful launch) — on the next boot PocketBase would try to re-run the
  "new" file into the existing schema and the app cannot start. Fix a past
  migration's mistake by writing a **new** migration that alters the collection.
- **Never drop a collection that holds data.**
- **After creating a collection, add it to `manifest.json`** under the right
  module's `entities[]` (this is a system-owned file — change modules/entities via
  the CLI where possible; the mapping is what gives the entity a screen).
- **Read-only fields.** PocketBase has no read-only flag for a field. Declare
  the ones only your runners may write in `operations.js` as
  `readOnly: { <collection>: ["<field>", …] }` (see **App→agent triggers**).
- **Whose records.** A collection whose records belong to the person who made
  them gets a text field for it and an entry in `operations.js`'s
  `ownedBy: { <collection>: "<field>" }`, plus the matching access rules in its
  migration (see **Accounts and whose records**).
- **Field → protocol type mapping** the adapter publishes: PocketBase `text` →
  `string`, `number` → `number`, `bool` → `boolean`, `date` → `datetime`,
  `json` → `json`, `file` → `binary`, `select` (single) → `enum` / (multi) →
  `list<enum>`, `relation` (single) → `ref` / (multi) → `list<ref>`. A short
  `text` field (max ≤ 12) named like `due`/`day`/`date`/`*_date`/`*_day` is
  advertised as a `YYYY-MM-DD` day key automatically.
- **Retries.** A record create or update carrying an `Idempotency-Key` that was
  already applied (within a day) is refused with 409 `duplicate_request` naming
  the record, instead of being written twice. The key is recorded with the row,
  so a write that is refused or fails does not use it up. A batch takes none. If
  you hook `onRecordCreateExecute` or `onRecordUpdateExecute`, write through
  `e.app` there: a keyed write runs them in its transaction.
- **Seeding:** seed starter rows in a migration so they survive a fresh build.

## Operations — anything beyond plain CRUD

Plain create/read/update/delete is served natively by PocketBase — no operation
needed. A declared operation is for behavior beyond CRUD, and it takes two
edits that must agree:

1. **Declare it** in `operations.json` with `module`, typed `params` (`{}` if
   none), optional `entity` + `appliesWhen`, and flags.
2. **Run it** in `pb/pb_hooks/operations.js`, under `runners`, by the same name:

```js
// pb/pb_hooks/operations.js
module.exports = {
  events: [],
  runners: {
    "complete-task": (args, ctx, a2app) => {
      const task = a2app.app.findRecordById("tasks", args.task);
      task.set("status", "done");
      a2app.app.save(task);
      return { ok: true, task: task.id };
    },
  },
};
```

The adapter serves it as `POST /api/ops/{name}`. Before your runner is called it
guards the arguments against the declared `params` (an undeclared or missing
required argument is a 400 with every violation), checks the caller (the View on
a single-user app or a signed-in person on a multi-user one, or an agent's
credential holding `op:<name>`; a `readOnly` operation also answers an
uncredentialled caller on a single-user app). A `destructive` operation called
by an agent's issued credential does not run at once: it answers **428
`approval_required`** with `approval.url`, the link where a person approves or
declines it on the account page (`/_a2app/account#approval=<id>`). Once they
approve, it runs as that agent, with the arguments they were shown, and the
agent's same call again returns its result. The same call from the same
credential finds the same request; a person has 24 hours to decide. A person's
own call (the View, a signed-in person) and the app's admin credential
(`.agent-token`) run it at once. A call carrying an `Idempotency-Key` that
already ran is refused with 409 `duplicate_request` instead of running twice.

Any operation that does not declare its own `items` parameter also runs for
many in one call: `items` is a list of its arguments, other arguments apply to
every item, every item is checked before any runs, and the answer is `results`
in order. A destructive batch is one approval.

A runner receives `(args, ctx, a2app)`:

- `ctx` — who is calling: `{ credentialId, agentName, principal, role }`.
  `principal` is `owner` or an account id; `role` is `owner` or `member`.
- `a2app.app` — the PocketBase app to read and write through. **It is a
  transaction**: the whole runner, and every task it queues, commits together
  or not at all, so a runner that throws leaves nothing half-written. Use it
  rather than `$app`, and keep slow outbound calls out of runners — the
  transaction holds the database's write lock until you return. It is not held
  to your collection rules, so a runner holds itself to them: the starter's
  `mine(ctx, record)` helper is the pattern.
- `a2app.trigger(type, payload, capability)` — see **App→agent triggers**.
- `a2app.task(id)` — a queued task as the agent sees it (`{ id, status, … }`),
  or `null`. Read inside the same transaction, so it is current.
- `a2app.error(status, code, message)` — `throw` it to refuse with your own
  status and code. Anything else a runner throws is `operation_failed`.

Return a plain JSON-able value; it is the call's `result`.

### An operation run by a route handler

A runner is one transaction, so it cannot call the internet, wait for a language
model or answer with a file. And an app may already have the work written as a
PocketBase route handler that its own screens call. List such a function under
`handlers` instead of `runners`, by the operation's name:

```js
// pb/pb_hooks/operations.js
handlers: {
  "export-tasks": (e, args, ctx, a2app) => require(`${__hooks}/lib_export.js`).csv(e),
},
```

Everything the adapter checks before a runner it checks before a handler. The
handler then sees a request for this one call:

- **The arguments** are `e.requestInfo().body`, and each plain one is in
  `.query` too, as text. `args`, `ctx` and `a2app` are there if you want them;
  `a2app.app` is `$app` here.
- **The caller** is `e.auth`: the person's record, the app's superuser for the
  owner's credential, `null` for the View of a single-user app. An approved call
  runs as the agent that asked, not as the person who approved it. For whether an
  agent or a person is calling, see [Who is calling](#who-is-calling).
- **The answer.** A 2xx `e.json(…)`, or what it returns, is the `result`. Any
  other `e.json`, or a thrown `ApiError` or `a2app.error`, is the refusal, with
  its status, `code` and `message`. A file (`e.blob`, `e.fileFS`, …) goes to
  the caller as it is, for one call over HTTP; a batch refuses it, and an MCP
  tool says where to fetch it.

**It is not a transaction.** What it wrote before it failed stays written, unless
it opens its own. An `Idempotency-Key` is taken before it runs and given back if
it fails. A name goes under `runners` or `handlers`, never both.

### Your own routes

A route you add with `routerAdd` in `pb/pb_hooks/<name>.pb.js` is for your own
screens. Under `/api/` the adapter checks the caller first, as it does for
records: the View, a signed-in person, or a credential for everything (`*`), and
`e.auth` is set as above. An agent with less is refused: a route names no scope,
so what agents should do is an operation. A single-user app also answers a GET
from a program on the same computer, as it does for records.

A webhook or a feed is called by someone who has none of these. Name its path in
`operations.js`, and check what it carries yourself:

```js
publicRoutes: ["/api/feed/{token}", "/api/hook/{channel}/{action}"],
```

### Who is calling

A runner is handed `ctx`. A handler, a route and a record hook of your own ask:

```js
const who = require(`${__hooks}/_a2app_impl.js`).caller(e); // ctx, with `agent`; or null
if (who !== null && who.agent) throw new ForbiddenError("A person does this in the app.");
```

`agent` is true when a credential makes the call, an agent's or the app's own
`.agent-token`, and stays true for a call a person approved. Do not compare the
token in the request's header: an agent may hold a credential of its own, and an
approved call carries none. It is `null` outside a request, in the dashboard, for
a request inside `/api/batch`, and, in a route or a record hook of an app that keeps
its own `accounts`, for a person: there `e.auth` is their record.

Declaration fields (same contract as every stack):

- **`params`** — REQUIRED and typed (`string`/`number`/`ref`/…); the record
  screen renders it as the operation's signature. Args in prose don't count.
- **`entity`** attaches the op to a record screen; **`appliesWhen`** decides
  availability and the adapter derives the blocked reason from it. Comparisons
  only — `eq`, `ne`, `in`, `notIn`, `isBlank`, composed with `all`/`any`/`not`.
- **Flags:** `destructive: true` (a person approves an agent's call to it, as
  above), `readOnly: true`, `idempotent: true`.
- **`preview`** — for a `destructive` operation whose arguments don't say what it
  touches ("clear what is done"): the name of a `readOnly` operation that does.
  It takes the same arguments (or fewer) and is run as the agent when it asks
  and again when a person approves; the person is shown its answer, and if the
  answer has changed by then, nothing runs (the request ends `changed` and the
  agent asks again). So it holds only what decides the call, in a stable order,
  and never a clock. Its transaction is always rolled back. The starter's
  `clear-done` names `list-done`:

  ```js
  "list-done": (_args, ctx, a2app) => {
    const done = a2app.app.findRecordsByFilter("tasks", "status = 'done'", "id", 0, 0);
    const tasks = [];
    for (let i = 0; i < done.length; i++) {
      if (mine(ctx, done[i])) tasks.push({ id: done[i].id, title: done[i].getString("title") });
    }
    return { tasks: tasks };
  },
  ```

  A preview that is not declared, changes things, or takes what the call does
  not fails the gate, and the app does not start.

The gate's **"operations resolve"** step fails a declared operation with neither
a runner nor a handler, or with both. It cannot tell whether one does the right thing: in the REALITY
CHECK, run `a2app <dir> <module> <entity> <id>` on a live record and confirm the
operation is available when it should be, blocked (with a sensible reason) when
it should not, and that running it changes what it says it does.

## The View — `ui/` (React, compiled into `pb/pb_public/`)

A React (Vite) starter View ships in `ui/`: the same to-do screens as the
react-node blueprint — states (loading/empty/error/list), toasts, an in-app
confirm dialog, keyboard shortcut — built on the kit's design tokens
(`ui/public/tokens.css`, light + dark, WCAG AA). The pipeline build compiles it
into `pb/pb_public/`, which PocketBase serves statically.

`ui/src/updater.js` loads the system-owned update watcher (`/_a2app/update.js`,
a RUNTIME import the bundler must leave alone). Framed by a host (an agent
harness that embeds the app), it sets `data-theme` and `data-style` on
`<html>` from the host's theme as the person switches it; standalone, the OS
scheme applies. It also reloads an open tab onto a new build when nothing is
unsaved. Keep it when you rewrite the View.

The starter reads the `tasks` collection its migration creates. When you
replace that collection, repoint `ui/src/App.jsx` at your own entities.
For tight iteration `npm --prefix ui run dev` runs Vite's dev server with
`/api` proxied to the running app. The View talks to PocketBase's records API:

- `GET/POST/PATCH/DELETE /api/collections/<entity>/records` — the same records
  the agent operates. The guard validates every create/update.
- `POST /api/ops/<name>` — run a declared operation. Same-origin, so no
  credential: on a single-user app the View is trusted, on a multi-user app the
  person's session carries it.
- `GET /api/_a2app/tasks/<id>` — follow work queued for an agent.
- `GET /api/_a2app/whoami` — who is using the app: `principalName` and `role` of
  the signed-in person on a multi-user app; the owner on `authMode: none`.
- `GET /api/_a2app` — identity (app name, versions, `authMode`, `accountUrl`).

`ui/src/api.js` sends a person who is not signed in to the account page (on
`401 sign_in_required`) and back, and the footer links to it from
`identity.accountUrl`; the View has no auth code of its own.

Every route answers only on its own `Host` (loopback, or the public URL's), and
a browser `Origin` other than the app's own is refused (403). PocketBase's own
routes (records, realtime, files, batch) and the adapter's go through the same
check of who is calling: an agent's credential (`X-A2App-Token`), held to its
scopes; on a multi-user app, the signed-in person, whose changes must carry the
app's own `Origin`; on a single-user app, the app's own View, and a program
with no credential may read. A signed-in superuser (the dashboard) passes as
itself. On PocketBase's routes the caller then becomes `@request.auth`, so your
collection rules decide what it sees — see **Accounts and whose records**.
`pb-serve.mjs` also limits CORS to the app's own origin.

Render back what the server **stored**, never what you sent; page large lists;
design the loading/empty/error states, not just the happy path.

## External data (third-party APIs)

Call the internet from the **backend only** (never the frontend). Your backend
seam is a **hook** — a `pb/pb_hooks/*.pb.js` route or a PocketBase event hook can
make outbound HTTP (`$http.send(...)`). Put third-party calls and secrets there;
model an initial sync as a hook that populates a collection when it is empty.
Note PocketBase hooks run in the Goja JS runtime, not Node — a handler cannot
close over file-scope variables; `require()` inside each handler.

**A language model** for a sentence or a field the app fills in while someone
waits needs no key of its own: the program that runs the app may lend one.

```js
const ai = require(`${__hooks}/_a2app_ai.js`);
if (ai.available()) summary = ai.ask(`Summarize: ${text}`, { system: "One sentence." });
```

`ask` answers `""` when there is no model or it did not answer, so the feature
must work without. `{ json: true }` asks for one JSON object. It may take
minutes: call it from a handler or a cron job, never in a runner or any other
transaction. Work that takes judgment or several steps is a task for an agent,
below.

## App→agent triggers

**This blueprint supports them.** The adapter's hooks are system-owned, so the
handle that queues agent work reaches you as `a2app.trigger` in an operation
runner, beside `a2app.app`:

```js
// pb/pb_hooks/operations.js
events: [{ type: "task.needs_triage" }],

runners: {
  "request-triage": (args, ctx, a2app) => {
    const task = mine(ctx, findTask(a2app, args.task)); // the caller's own, or an owner's pick
    if (!task) return { ok: false, reason: "no such task" };
    const previous = task.getString("agentTask");
    const current = previous ? a2app.task(previous) : null;
    if (current && !["completed", "failed", "canceled"].includes(current.status)) {
      return { ok: true, task: task.id, queued: current.id, alreadyQueued: true }; // one open run per record
    }
    const { taskId } = a2app.trigger("task.needs_triage", { task: task.id }, "triage");
    task.set("agentTask", taskId);
    a2app.app.save(task);
    return { ok: true, task: task.id, queued: taskId };
  },
},
```

`trigger(type, payload, capability)` emits the event and, when a capability is
named, puts a task on the app's queue. Without a capability it only announces
something — nothing is queued and no agent is ever handed it.

- **The type must be in `events`.** The adapter refuses an undeclared type at
  fire time, inside the operation, so a typo works in review and fails in front
  of a user — the operation answers `operation_failed` and rolls back.
- **Send ids.** The agent re-reads the record; a copy in the payload is stale by
  the time it is read, and prose there is an instruction the app does not get to
  give.
- **The agent acts as whoever asked.** The task records the runner's caller
  (`request.principal`), and the bridge runs the agent with a credential for
  that person: it sees and changes only what they could, and dies when the task
  ends. Say what the work needs in `operations.js`'s `capabilities` —
  `{ triage: { scopes: ["data:tasks:read", "data:tasks:write"] } }` — and the
  credential holds no more; a capability left out gets `*`, still within that
  person's reach. Work queued outside an operation (below) has no caller and
  runs as the owner.
- **The same request joins its open task.** Type + capability + payload + who
  asked is the dedup key, and firing it again hands back its task while that
  task is `submitted`, `working` or `input-required`. Asking again needs
  nothing special: once the task is completed, failed or canceled, the same
  trigger queues a new one.
- **One open run per record.** Check the record's last task with `a2app.task`
  and hand it back while it is unfinished (as above). Otherwise a double click,
  a retry, or the agent itself asking from inside its run queues a second run
  for the same record.
- **Outside an operation** — a record hook or a cron job in your own
  `pb/pb_hooks/<name>.pb.js` — call
  ``require(`${__hooks}/_a2app_impl.js`).trigger(type, payload, capability)``
  inside the handler (Goja handlers cannot see file scope). It runs in a
  transaction of its own; inside your own `$app.runInTransaction((txApp) => …)`
  pass `txApp` as a fourth argument, or it would wait on itself. A hook that
  knows who asked passes their account id as a fifth, and the task is theirs.
- **Limit an event that can set itself off.** What an agent does about an event
  often writes the data that causes it. An event may declare its `payload` (as
  an operation declares `params`), `cooldownSeconds` (the least time between two)
  and `perHour`: `{ type: "work.waiting", cooldownSeconds: 20, perHour: 30 }`.
  One too many is refused with `429 rate_limited` and `retryAfterSeconds`; one
  that is rolled back does not count.
- **Hear how it went.** `onTask: (task, a2app) => { … }` in `operations.js` is
  called each time a task moves (claimed, reported on, finished, canceled, taken
  back), after the move is saved, in a transaction of its own. Use it to keep a
  record in step when no page is open to follow the task. One that throws is
  logged, and only what it wrote is rolled back.

The queue only moves when something is listening: `agent-app <dir> bridge start`,
or a harness polling `a2app <dir> tasks next --wait`. A claimed task with no
update for 60 s goes back to the queue; after 5 deliveries it fails as
`redelivery_exhausted`.

**Keep the task id on the record.** An agent run takes seconds to minutes. Put
the returned `taskId` on the record (the starter's `agentTask`), so the View, or
an agent reading the record, can follow the work with
`GET /api/_a2app/tasks/{id}` until it is done: `submitted`, `working` (with the
agent's `progress.step`), then `completed` (`result.summary`) or `failed`
(`reason`). The View needs no credential for this read: on a single-user app it
is trusted, and on a multi-user app the person's session makes it — a person
reaches the tasks they asked for, and an owner every task. A 404 means the task
is gone (or was never theirs), so drop the indicator. Don't retry it.

**Declare that field read-only.** An agent that saves a record it read a
minute earlier would otherwise write back the old task id. PocketBase has no
read-only flag for a field, so declare it in `operations.js`:

```js
readOnly: { tasks: ["agentTask"] },
```

Describe then publishes it as `readOnly`, and a client write to it (the View,
an agent, the records API) is refused with `read_only_field`, as on the other
stacks. Your runners still set it through `a2app.app.save()`, which does not pass
through the request guard, and the owner can still edit it in the PocketBase
dashboard. If `operations.js` cannot be loaded, client writes are refused with
503 `app_code_unavailable` until it is fixed, rather than letting a read-only
field be overwritten unnoticed.

## Accounts and whose records (`authMode: multi-user`)

Scaffold with `--auth-mode multi-user` for an app with accounts. The adapter
then holds the accounts and sessions itself, and the View needs no auth code of
its own:

- **Signing in** happens on the framework's account page, `/_a2app/account`. A
  request from the View with no session answers `401 sign_in_required`, and
  `ui/src/api.js` sends the person there; it sends them back afterwards.
  PocketBase's own sign-in is turned off, so this is the only way in.
- **The first owner** comes from `agent-app <dir> owner`, which prints a
  one-time setup link. Owners invite everyone else from the account page (or
  `agent-app <dir> invite`). Nobody's password passes through the CLI or an
  agent.
- **Accounts are `users` records.** They live in PocketBase's `users`
  collection (`name`, `login`, `role`, `active`) so that a collection rule can
  name the signed-in person. On every request to PocketBase's own routes the
  adapter makes the caller `@request.auth`: the person's `users` record for
  their session or for an agent acting for them, and the app's superuser for
  the owner's own credential (the `.agent-token`). The collection itself is
  locked: no rule lists, creates or changes an account through the records API.
- **Whose records.** `ownedBy: { <collection>: "<field>" }` in `operations.js`
  names a text field the adapter fills with the creator's principal (an account
  id, or `owner`) and no client may write; describe publishes it. The
  collection's own rules do the rest. The starter's `tasks` migration chooses
  them by the app's mode (`$os.getenv("A2APP_AUTH_MODE")`, set by
  `pb-serve.mjs`):

  ```js
  const theirs = '@request.auth.id != "" && (owner = @request.auth.id || @request.auth.role = "owner")';
  // list/view/update/delete: theirs · create: '@request.auth.id != ""'
  ```

  A member then lists, reads, changes and deletes only its own records (anyone
  else's answer 404, and a list is filtered before it is paged); an owner sees
  all. **Keep the owner field out of the create rule.** PocketBase checks a
  collection's API rules before its record request hooks, so the create rule
  is decided before the adapter fills the owner: `owner = @request.auth.id`
  there refuses every create. `@request.auth.id != ""` is the create rule; the
  adapter sets the owner, and refuses a client that tries to.
  **Every collection you add needs rules like these on a multi-user app**:
  the adapter turns away anyone not signed in, but a public (`""`) rule shows
  every record to every signed-in person and every agent acting for one. The
  rules are written when the migration runs, so an app switched to multi-user
  later needs a new migration that sets them.
- **Runners** get the caller as `ctx = { principal, role, … }` and must hold
  themselves to the same rule for records they touch — they write through a
  transaction the rules do not see. The starter's `mine` helper in
  `operations.js` is the pattern.
- **What each person may do.** An optional `permissionsOf(principal)` in
  `operations.js` returns the scopes a person may use; every agent acting for
  them is limited to the same, on every request. Without it everyone active may
  use everything (their records stay their own).

### An app that keeps its own accounts

A new app should let the adapter hold its accounts. One that already has people,
roles and a sign-in page of its own keeps them, and says so in `operations.js`:

```js
accounts: {
  collection: "users",      // one of the app's auth collections
  signInUrl: "/",           // the page where people sign in
  person: (record) => ({    // who someone is to the adapter
    role: record.getString("role") === "admin" ? "owner" : "member",
    active: record.getString("status") === "active",
  }),
},
```

Then PocketBase's sign-in stays on and nothing in that collection changes. A
person is whoever PocketBase signed in (its `Authorization` token), and the app's
collection rules and code decide what they see, as before. Its own page may read
before anyone has signed in, held to those rules; a program with neither a
sign-in nor a credential gets nothing. Agents acting for a person, approvals and
tasks work as they do with the adapter's accounts, on the same account page, which
reads the sign-in from the browser's storage (`tokenKey`, by default
`pocketbase_auth`, the PocketBase SDK's own name). Joining, signing in and
changing people stay on the app's own pages: the adapter's routes for them
answer `409 accounts_kept_by_app`.

Declare it before the first start. An app with people in `users` that says
nothing does not start, since the adapter would otherwise turn off the sign-in
they use.

On `authMode: none` the same code runs with one principal, `owner`: every
record is the owner's, the starter's rules are public, and nothing is filtered.

## How agents reach the app

`manifest.json`'s `transports` is the order agents try: any of `cli`, `mcp` and
`http`, the first being the one to use. Absent, it is `["cli", "mcp", "http"]`;
a malformed list fails the gate and the app does not start. Identity
(`GET /api/_a2app`) publishes it, and `mcpUrl` where the app serves MCP.

- **MCP** is `POST /api/_a2app/mcp/<app id>`, served unless `transports` leaves
  `mcp` out. Its caller is an agent's credential (`Authorization: Bearer <token>`
  or `X-A2App-Token`), never a session. Every tool call is one request to the
  app's own routes, so the guard, scopes, approval and collection rules above are
  the ones it meets, and a tool's answer is the JSON that request got —
  PocketBase's own `{ status, message, data }` where PocketBase refused a record.
  The app makes that request to itself on loopback, so MCP is not served where
  `A2APP_HOST` is one other address (`0.0.0.0` is fine).
- **Naming the app.** A caller that sends `X-A2App-App: <app id>` is answered
  only by that app: another answers `409 app_mismatch`, on every route but
  identity. The MCP address holds the id.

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

  PocketBase's request limits count per address, and behind a proxy every
  visitor has the proxy's: they share one allowance, sign-ins included. Name the
  header the proxy sends in the PocketBase dashboard (Settings → Application →
  User IP proxy headers, `X-Forwarded-For` for Caddy) and each has their own.
  Only behind a proxy that sets that header itself: elsewhere a caller could
  write it and never reach a limit.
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

Every page of the View may be embedded (`Content-Security-Policy:
frame-ancestors`) by the app itself and by agent harness pages on the viewer's
own machine (`http://127.0.0.1:*`, `http://localhost:*`). `A2APP_FRAME_ANCESTORS`
replaces those harness pages with the origins you name, space- or comma-separated
(`https://portal.example.com https://*.corp.example.com`), or `none` for the
app alone; an entry that is not an http(s) origin is refused at start. Behind
an https `A2APP_PUBLIC_URL` the session cookie is `SameSite=None; Secure;
Partitioned`, so a person stays signed in inside the page that embeds the app.

## Build, run, gate

`manifest.json`'s `pipeline`:

- `install` = `node pb-serve.mjs --fetch`, then `npm --prefix ui install`. The
  fetch downloads the official **PocketBase v0.39.7** release for this OS/arch,
  refuses it unless its SHA-256 matches the one `pb-serve.mjs` carries, and puts
  only the binary at `pb/pocketbase` (`.exe` on Windows); when that exact binary
  is already there (by its SHA-256, never by running it) it does nothing, and
  anything else there is replaced. An OS/arch the release does not ship is refused
  by name: build v0.39.7 from source and place it there yourself. The adapter
  targets the 0.39 JSVM API (`onRecordCreateRequest`/`e.next()`, `$app.find*`,
  `collection.fields`, `e.requestInfo().body`), so **only 0.39.x is supported**
  — the launcher asserts the binary's version and refuses anything else.
- `build` = `node pb-serve.mjs --build`, which runs `npm --prefix ui run build`
  (compiles the React View into `pb/pb_public/`) unless nothing under `ui/`
  changed since the last one, then `node --check pb/pb_hooks/_a2app.pb.js`.
- `start` = `node pb-serve.mjs` — the launcher runs `pocketbase serve` bound to the
  environment's `PORT`. It is cross-platform on purpose: the raw `pb/pocketbase
  serve --http 127.0.0.1:${PORT} ...` form is not, because cmd.exe neither expands
  `${PORT}` nor runs an executable path written with `/`.
- `health` = `/api/_a2app`.

```bash
agent-app <dir> dev        # boot the candidate on a hidden port: fresh DB from your migration chain, prints the dev URL
agent-app <dir> validate   # framework files → build → hooks syntax + rules and MCP self-tests → operations resolve → ownership canon → describe budget (on dev)
agent-app <dir> serve      # launch LIVE as a managed, health-polled background process; prints the URL
agent-app <dir> promote    # requires the gate pass; backup, `pb-serve.mjs --migrate` applies new migrations to live, destroys dev
```

Toolkit gate steps (from `a2app.toolkit.json`): **"hooks syntax + rules and MCP
self-tests"** (`node --check` the adapter's files, then
`node pb/pb_hooks/_a2app_rules.js --selftest`, which covers the guard, the
predicates, the fingerprint, operation arguments, approval requests, many in one
call, the module, operation and manual screens, previews,
transports, the dedup keys, the task lifecycle and the sweep, and the access
rules: scopes and the ceiling, credentials, cookies, user codes, sign-in limits,
device polling and confirmation; and `node pb/pb_hooks/_a2app_mcp.js --selftest`,
the MCP protocol),
and **"operations resolve"** (every
operation in `operations.json` has a runner or a handler in `pb/pb_hooks/operations.js`). `lifecycle.dataDir` is
`pb/pb_data`; `lifecycle.promote` is `node pb-serve.mjs --migrate`.

**Environments (one tree, redirected inputs).** The launcher reads `PORT`,
`A2APP_DATA_DIR` and `A2APP_ENV` from the framework. A dev boot runs against a
fresh per-boot data directory — PocketBase replays your ENTIRE migration chain
into it, so every `dev` re-proves the chain from empty. On dev, `pb_public/`
is served from the tree (View edit → refresh) and hooks run under watch
(auto-restart on hook edits on macOS/Linux; on Windows re-run `dev`). LIVE
serves a boot-time snapshot of `pb_public/` (`.a2app/public`) with hooks
pinned, so nothing you edit reaches users until promote + serve. A superuser
is ensured in the target database before every boot from the project-local
`.superuser` credential (minted on first use) — without it PocketBase would
pop its admin-installer page.

## Footguns for this stack

- **The binary comes from `install`, and it must be v0.39.x.** Nothing runs
  until `pb/pocketbase` exists (`node pb-serve.mjs --fetch` puts the pinned
  v0.39.7 there), and the launcher rejects any non‑0.39.x build (the adapter is
  written against the 0.39 JSVM API).
- **API rules run before the record hooks.** A create rule cannot name a field
  the adapter fills (the `ownedBy` field): see **Accounts and whose records**.
- **The starter migration is applied on the first boot.** From then on change
  `tasks` with a new migration file, never by editing
  `1759622400_created_tasks.js`.
- **Register every new collection in `manifest.json`'s module `entities[]`** or it
  has no screen and cannot be walked.
- **Migrations are identity-locked and additive.** Never edit/rename/delete an
  applied migration; fix mistakes with a new one; never drop a collection with
  data.
- **Two files per operation.** `operations.json` declares it, `operations.js`
  runs it. The gate fails a declaration with nothing to run it, not one that does
  the wrong thing.
- **A relation says what a delete does.** Deleting a record clears an optional
  relation to it and, with `cascadeDelete`, takes the record that names it too.
  A `required` relation without `cascadeDelete` blocks the delete with 409
  `record_referenced`, naming the records in the way.
- **A runner is a transaction.** Write through `a2app.app`, not `$app`, and keep
  slow outbound HTTP out of it. It is not held to your collection rules: check
  `ctx` yourself (`mine`).
- **Collection rules are the ownership.** On a multi-user app the adapter only
  says who is calling; what they see is your collection's rules. A new
  collection with public (`""`) rules is readable by every signed-in person.
- **Empty-DB first paint.** The View must render loading/empty/error states
  against a database with no records; the verifier fails any first-paint error.
- **The View is served built.** Editing `ui/src/` changes nothing a browser sees
  until `npm --prefix ui run build` regenerates `pb/pb_public/` (live also needs
  promote + serve — it serves a boot-time snapshot).
- **Goja, not Node.** Hook handlers `require()` their modules locally and cannot
  close over file-scope state.
