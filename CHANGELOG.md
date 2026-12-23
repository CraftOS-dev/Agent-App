# Changelog

## 0.2.8 — protocol 0.2

`agent-app-framework` is released at 0.2.8. `@a2app/rules`, `@a2app/sdk`,
`@a2app/adapter-core` and `@a2app/reverse-proxy` stay at 0.2.2.

The apps moved from the marketplace's `blueprint-pocketbase-kit` need this one.

### Added (blueprint-pocketbase-react)

- **`caller(e)`** in `_a2app_impl.js`: a handler, a route or a record hook asks
  who is calling, and whether that is an agent, an approved call included.

### Changed (blueprint-pocketbase-react)

- **`serve` no longer compiles a View that did not change.** `pipeline.build` is
  now `node pb-serve.mjs --build`, which skips it when nothing under `ui/` did.

### Fixed (blueprint-pocketbase-react)

- **A new app always gets its owner.** The password made for the superuser starts
  with a dash one time in 64. PocketBase took it for a flag, saved nobody and
  reported success, so every agent call on that app answered `owner_unavailable`
  and PocketBase offered its first-run setup page. Such an app is repaired on its
  next start.
- An operation that answers with a record's JSON field gives that JSON. A runner
  that returned `record.get("tags")` answered with a list of byte codes.

## 0.2.7 — protocol 0.2

`agent-app-framework` is released at 0.2.7. `@a2app/rules`, `@a2app/sdk`,
`@a2app/adapter-core` and `@a2app/reverse-proxy` stay at 0.2.2.

The PocketBase blueprint can run the apps built on the marketplace's
`blueprint-pocketbase-kit`, so that kit can go. None of it is needed by an app
that does not declare it, except where "Changed" says so.

### Added (blueprint-pocketbase-react)

- **An app from the marketplace's kit starts on its own data.** Both kits had
  tables named `_a2app_tasks` and `_a2app_events`, with other columns, and the
  app could not start. The old ones are renamed on the first start, and tasks,
  events and agent credentials are copied over. Nothing is deleted.
- **`handlers`** in `operations.js`: an operation run by a PocketBase route
  handler the app already has. It may call the internet or answer with a file.
- **`accounts`** in `operations.js`: an app with its own people and sign-in page
  keeps them. The identity says where people sign in (`spec/v0_2/auth.md` §4),
  and the account page, in every blueprint, uses that sign-in.
- **Limits on an event**: `payload`, `cooldownSeconds`, `perHour`.
- **`onTask`**: the app hears when a task moves.
- **`_a2app_ai.js`**: a language model for the app's own code, where the program
  that runs the app lends one.

### Changed (blueprint-pocketbase-react)

- **The app's own routes under `/api/` check the caller.** They answered anyone
  who could reach the app. A route that must, a webhook say, is listed in
  `publicRoutes`.
- **A delete is blocked only by a required relation that does not cascade.** An
  optional one is cleared and a cascading one deleted, as the app's schema says;
  before, either blocked it.
- **PocketBase's request limits are on**, per address and minute: 30 sign-ins,
  1,200 record requests, 300 operations. Limits an owner had set are kept.
- The View's page is served with `Cache-Control: no-cache`, and what breaks in a
  route, a runner or a handler is written to the log.
- A `users` collection with people in it is never taken over.

### Fixed (blueprint-pocketbase-react)

- An app's own auth collection accepts a sign-up and a change of password. The
  guard refused `password` as an unknown field.
- `describe` and an operation's "blocked" answer show an agent no record that the
  collection's view rule hides from the person it acts for.

### Fixed

- **Someone who may do everything can give an agent read-only access** on the
  account page. "Only let it read" and "Only read", both the default, answered
  that there was nothing to read, because `whoami` writes that person's scopes
  as `*`. The page now takes what there is to read from describe. An app gets it
  with its blueprint's page (`a2app-account.html`), on every stack.
- **`conformance/multi-user` reads `*` as every scope.** On an app that narrows
  nobody it failed one check and skipped those of records, whose records people
  see, narrowing a request, and tasks.

## 0.2.6 — protocol 0.2

Agents reach an app by CLI, MCP or HTTP, and what they may do is the same on
each. The CLI stays first unless the app asks otherwise. New fields are
optional (`spec/v0_2/transports.md`, `approvals.md`, `mcp-tools.json`).

`agent-app-framework` is released at 0.2.6, and `@a2app/rules`, `@a2app/sdk`,
`@a2app/adapter-core` and `@a2app/reverse-proxy` at 0.2.2, published before it:
its CLI uses their new exports. The react-node and sidecar blueprints depend
on `^0.2.2`, so a new app gets the adapter with MCP. The Python SDK speaks
0.2. `@craftos/agent-app-host` and `@craftos/agent-app-kit` are unchanged.

### Added

- **Transports.** An app may declare `"transports": ["cli", "mcp", "http"]`,
  in order, and agents use the first they can reach. A refusal is the app's
  answer, never a reason to try another. `scaffold --transport`, the gate,
  the CLI's notice, the skills and AGENTS.md follow it.
- **MCP** at `POST /api/_a2app/mcp/<app id>`: the same ten tools in every app,
  on all six stacks. Each call is one request through the app's own router,
  so scopes, approval, guard and limits are the ones HTTP has.
- **The bridge and the plugins follow the app's order.** A bridge task runs
  over the first transport the run can reach; over MCP it gets the task's own
  credential in a file removed after the run. A headless route gives its
  arguments per transport in `argsFor`, with `{mcpConfig}` in those for MCP.
- **A call names the app it means**, and another app refuses it
  (`app_mismatch`). `A2APP_APP` ties `A2APP_TOKEN` to one app, and no
  redirect carries it.
- **The person approves on the app's page.** An agent's destructive call
  answers `428` with a link to the app's account page, where the person sees
  the call and its `preview` and approves or declines it. Approving runs the
  call as the agent; the agent's same call again collects the result. There
  is no key. The person's own calls, the View and the app's admin credential
  run at once (`/api/_a2app/approvals`, `approvals.md`).
- **A manual at `describe/manual`.** The app's `AGENT_APP.md` up to 12,000
  characters, cut at a section, with `truncated` and `?all=true`. The root's
  `next` starts with it; `a2app <app> manual` reads it.
- **Each operation shows how it is called.** A module's screen lists every
  operation with its parameters (`signature`), and `describe/{module}/{op}`
  (`<op> --help` in the CLI) explains each one. The CLI turns arguments into
  their declared types.
- **Many records in one call.** Every operation takes `items`, a list of
  argument sets, on every stack and transport. Every item is checked first,
  then they run in order, stopping at the first failure.
- **Operations outside a grant stay on the screen**, with the reason
  (`blocked`), instead of disappearing.
- **`whoami` answers `*`** when the caller holds everything.
- **Module access may be `partial`**, so an agent that can write some of a
  module is no longer told it is read-only.
- **Any app, any agent.** Names in any script, specs in any language, and
  conformance for apps that are not a starter.
- **Screens print each operation as the line that runs it.** A module's
  operations at the module, an entity's at `{id}`, a record's at the record.
- **PocketBase honors `Idempotency-Key`** on record writes.

### Changed

- **A screen holds 5,000 characters**, up from 2,000. A screen that would be
  cut fails the gate, and a root that is cut says so and offers `--all`.
- **The PocketBase kit's protocol core is built from `adapter-core`**
  (`adapters/adapter-core/scripts/build-pocketbase-core.mjs`), so a fix here
  reaches apps on the kit.
- **The `AGENT_APP.md` templates keep the intro, Modules and Conventions.**
  The screens list entities and operations, so the templates no longer copy
  them.
- **Blocked operations are refused by the app itself on every transport**
  (`409 operation_blocked`). Before, only the CLI checked. The app's own page
  is not held to it.
- **An `adapter-core` app that declares nothing serves MCP once it updates.**
  It grants nothing HTTP does not.
- **A module may have a name the CLI uses as a command** (`tasks`, `data`, …).
  On the command line it is written `./tasks`.
- **Ids are encoded** in the SDK and are exactly what they say over MCP; in
  `describe`'s `path` and in `next` they are percent-encoded.

### Fixed

- **A printed line no longer runs what an id holds.** `walk` quoted names and
  ids without escaping them, so an id like `x $(…)` ran when the line was
  pasted. On Windows an id no shell quotes safely is printed as `{id}`.
- **The Python stack reads its manifest as UTF-8**, so an app with names that
  are not English starts on Windows.
- **A path reaches the same place on every transport.** The plugins give the
  CLI a module named like a command as `./tasks`, and send `describe`'s path
  over MCP encoded, as over HTTP. A record screen keeps an id with a `/` in it
  as one word. MCP `describe` reads `describe/<module>` as a move in an app
  with a module called `describe`.
- **`{mcpConfig}` is accepted in `argsFor.mcp` alone**, and a route that names
  `mcp` must give `argsFor.mcp`. Before, a route with it in plain `args` was
  handed the literal placeholder on every CLI and HTTP run.

## 0.2.5 — protocol 0.2

`agent-app-framework` is released at 0.2.5 with the changes listed under
0.2.4 and nothing else. The 0.2.4 package was published with its `@a2app/sdk`
and `@a2app/rules` dependencies left as `workspace:*`, so npm could not
install it; it is deprecated. 0.2.5 depends on both at 0.2.1, as 0.2.3 did.

## 0.2.4 — protocol 0.2

`agent-app-framework` is released at 0.2.4 with a changed walk-verify skill
and a changed built-in Claude Code route. The protocol and the other packages
are unchanged.

### Changed

- **A walk finishes every check in scope before it reports.** Finding a
  defect no longer ends a walk early: every defect goes in one report, so the
  builder fixes them all before the next round. Before, a walk could stop
  with most of its budget left and defer the costly checks (measured
  contrast, other widths, the engineering items), so each round found a few
  more defects and a build ran round after round.
- **`Not reached:` lists only what the budget ran out before.** A check
  skipped with budget left, or one an earlier round passed, never goes there.
- **The built-in Claude Code route no longer denies file edits.** A task the
  bridge hands to `claude` ran with `--disallowedTools Edit Write NotebookEdit`.
  The route now only grants the `a2app` CLI the prompt names (print mode cannot
  ask for it); every other tool follows the user's own Claude Code permissions,
  as with every other harness. A `claude` profile in `harnesses.json` still
  replaces the built-in.

## 0.2.3 — protocol 0.2

`agent-app-framework` is released at 0.2.3 with changed skills. The protocol
and the other packages are unchanged.

### Changed

- **A walk that does not finish is never walked again.** Every walk-verify
  report ends with `Not reached:` — `none`, or the checks in scope it did not
  get to. A re-verify checks the last report's defects, what it did not
  reach, and what changed since its commit; everything else that walk passed
  stays passed. A walk that runs out of budget with nothing failing is
  `incomplete`, and the next one re-verifies from it. Before, a walk cut
  short left no record of what it had covered, so every round after it was a
  full walk that again ran short.
- **A re-verify's scope comes from its rules, not the request.** A builder's
  request for a full walk or more coverage no longer widens it, and the
  creator and modify skills tell the builder never to ask.
- **A shared change re-checks what it can affect.** A design-token or style
  change re-checks the quality items it sets (contrast, spacing, sizing,
  states, motion) on the screens using it, and a data, API or migration
  change the features that use it — not every check of every screen.

## 0.2.2 — protocol 0.2

`agent-app-framework` is released at 0.2.2. The protocol and the other
packages are unchanged.

### Added

- **A build stops for the person twice, as checkpoints**: the builder's
  clarifying questions, then the review of Part A of `reference/requirements.md`
  before anything is built. `agent-app <dir> checkpoint ask` (one batch of
  1–10 questions with options, and at most one follow-up batch) and
  `checkpoint review` open one, and the builder ends its turn; the person's
  reply arrives as their next message. `checkpoint show`, `answer` and
  `approve` let a harness render it and record the reply, and `answer` and
  `approve` print the text to post as the person's message. The state is
  `.a2app/checkpoint.json` (runtime, never committed or exported; schema in
  `spec/v0_2/schema/checkpoint.schema.json`), and `agent-app list --json`
  carries the open checkpoint on each app's row.
- **A harness with a build panel shows the checkpoints there.**
  `scaffold --checkpoints ui` (or `AGENT_APP_CHECKPOINTS=ui`) records it; any
  other build gets each checkpoint as a chat message the builder sends, and the
  builder records the reply. The OpenClaw, Hermes and dsh managers show the
  questions and the requirements (to read, edit, send back with changes, or
  approve) in the app's tab, through the integration starter's new
  `CheckpointApi`; their Build form tells the builder so.
- **Part A is checked on its own.** `checkpoint review` opens only on a
  complete Part A — its sections, no placeholders, at least one feature, no
  duplicate Feature IDs, a bounded Out of Scope — so the person never reviews
  a template. The person's own edit of Part A is checked the same way, and
  never touches Part B.

### Changed

- **Approval is written by the framework.** `checkpoint approve` writes the
  dated line in `### Approval`, naming where it was given; the creator skill no
  longer has the builder write it. The gate's check is unchanged, so existing
  apps keep passing.
- **The creator skill writes Part B after Part A is approved**, and reads the
  Quality Standard before Part B rather than before the questions, so the
  questions and the review reach the person sooner. A blueprint's starter spec
  (one that ships filled in, like the react-node to-do app) is never taken as
  the person's: its Part A is replaced by theirs.

### Upgrading an existing app

Nothing to do. Checkpoints apply to new builds; an app already built keeps its
approved spec.

## 0.2.1 — protocol 0.2

`agent-app-framework`, `@a2app/rules`, `@a2app/sdk`, `@a2app/adapter-core` and
`@a2app/reverse-proxy` are released together at 0.2.1. They pin each other
exactly, so `@a2app/reverse-proxy` is released to carry the fixed
`@a2app/adapter-core`; the react-node and sidecar blueprints now depend on
`^0.2.1`, so a new app never resolves the adapter before the fix.

### Added

- **Every app keeps its history in a git repository of its own** (Quality
  Standard Q18). `scaffold`, `install` and `import` create it, with the app as
  it arrived as the first commit. An app inside another repository is
  versioned there, and no repository is nested in it.
  `agent-app <dir> commit --message "<what and why>"` commits the app's
  changes, so an agent without a shell can keep the history too. walk-verify
  verifies that commit, and re-verifies from it. The gate fails an app that is
  in no repository, and `validate` says when work is still uncommitted. These
  commits are never signed, even where git signs by default: no one is there
  to enter a passphrase for an agent.
- **`.a2app/` is ignored as a whole** except `toolkit.json` and
  `system-hashes.json`. Before, the describe cache and some blueprints' dev
  and gate-pass records were left out of the ignore rules. Once committed, a
  `dev` or `validate` changed them, so the verified tree was never a clean
  commit.
- **walk-verify re-verifies what changed.** Given the last report, it checks
  that report's defects, the spec and code changed since the commit it
  verified, and sweeps the rest for regressions, instead of walking the whole
  app again. It walks in full when the report's commit is not one the ledger
  records, is not an ancestor of the app's HEAD, or the Quality Standard has
  changed since. A report from before this release names no standard, so the
  first verification after it is a full walk.
- **Every app ignores what a package never carries.** Every credential
  (`.agent-token`, `.principal`, `.superuser`, `.tunnel-secret`, `.lan-secret`,
  any `*.secret`) and `node_modules/` are in each blueprint's `.gitignore`, and
  `scaffold`, `install`, `import`, `commit` and `validate` restore any that are
  missing. blueprint-base listed only the first three, so an app's first
  commit took its other secrets and its dependencies.

### Changed

- **The builder edits its app's `manifest.json` keys without a reseal.** The
  ownership canon no longer hashes the manifest whole. It leaves out `name`,
  `authMode`, `modules`, `appVersion` and `capabilities`, and on blueprint-base,
  which ships no runtime, `pipeline` too: a base app writes its own, and
  `toolkit-sync` keeps it. Every other key stays locked, so editing `id`, `port`,
  `modificationLock`, `source`, the version stamps or another blueprint's
  `pipeline` still fails the gate.

### Fixed

- **Any signed-in person reached every task.** The task API checked only that
  the caller was signed in, so a member listed everyone's tasks — the payload,
  and the result an agent wrote for someone else — and could claim, report on
  or cancel them. A task is now reached like a record (spec/v0_2/auth.md §6.3):
  an owner reaches every task, a task credential its own, anyone else the tasks
  they asked for. Anything else answers `404 task_not_found`, and progress or
  completion from a caller that does not hold the claim answers
  `403 task_not_held`. In every adapter.
- **A finished request could never be asked again.** A repeated request joined
  the earlier task even after it was completed, failed or canceled, so asking
  again handed back the finished task. It now joins only an open task (§6.1).
- **An app framed by a host ignored the host's theme.** `tokens.css` themes
  from `data-theme` and `data-style` on `<html>`, but no View ever set them,
  so a framed app followed the OS scheme whatever the host chose. The update
  watcher (`/_a2app/update.js`) now applies the host's theme message and asks
  for it on load, from the parent window only. pocketbase-react, which had no
  watcher, now serves and loads it too. The host's side is in
  `framework/host/README.md`.

### Upgrading an existing app

`agent-app <dir> adapter-sync` (run at every launch) brings the fixed adapter;
pocketbase-react apps take it with `agent-app <dir> toolkit-sync`. A View that
follows a task with the person's own session keeps working, since a person
reaches the tasks they asked for.

The same sync brings the theme-following update watcher to apps on the
react-node, go-react, rails-vue and rust-react blueprints: their Views already
load it. A pocketbase-react View also needs the loader a new scaffold ships:
add `ui/src/updater.js` and import it from `ui/src/main.jsx`.

An app sealed before this release records its `manifest.json` whole. Its next
`dev`, `validate` or `serve` re-records it in the new form while the file is
unchanged, and from then on the builder's keys are its to edit. If they were
edited first, the gate names `manifest.json` as drift: run
`agent-app <dir> toolkit-sync` once to reseal it.

An app created before this release has no repository, so its next `validate`
fails on version control. Run `agent-app <dir> commit --message "Start the
history"` once: it creates the repository, writes the missing ignore rules,
and commits the app as it stands.

## 0.2.0 — protocol 0.2

`agent-app-framework`, `@a2app/rules`, `@a2app/sdk`, `@a2app/adapter-core` and
`@a2app/reverse-proxy` are released together at 0.2.0; the react-node and
sidecar blueprints depend on `^0.2.0`.

Agents get their own credentials, approved by the person they act for, and can
never do more than that person can. The normative text is
[spec/v0_2/auth.md](spec/v0_2/auth.md).

### Added

- **Accounts on multi-user apps**, in every starter (react-node, go-react,
  python-fastapi, rust-react, rails-vue, pocketbase-react): owner setup, sign-in,
  one-time invite links, and members. The account page lives at
  `/_a2app/account`. Records can be owned by their creator (`ownedBy`).
  `agent-app <dir> scaffold --auth-mode multi-user` makes one.
- **Delegated credentials**: an agent credential acts for one person, is stored
  only as a hash, expires, and can be revoked. People manage them under
  *Connected agents*, or with `agent-app <app> credential list | mint | revoke`.
- **The user ceiling**: on every request, a credential's effective scopes are
  its own scopes intersected with what its person may do now. Demoting or
  deactivating the person narrows or stops all of their agents at once.
- **`a2app <app> login` / `logout`**: device-code sign-in (RFC 8628). The person
  approves the request in their browser, and the CLI stores the credential
  without printing it. Approving produces a one-time confirmation code, and only
  the agent presenting it gets the credential, so approving a link someone else
  sent you gives them nothing. On the person's own computer the code comes back
  to the CLI by itself (a loopback redirect, RFC 8252); an agent elsewhere
  finishes with `login --confirm <code>`. The approve screen says when the
  request was made and where the agent is.
- **Reaching an app from another machine**: `A2APP_HOST` and `A2APP_PUBLIC_URL`,
  plus a Host check in every adapter. An app refuses to listen beyond loopback
  without an https public URL.
- **Task credentials**: a task records who queued it. The bridge runs each
  task's agent with a credential for that person, holding only what the
  capability declares (`capabilities: { <name>: { scopes } }`) and dead when the
  task ends — never with the app's admin credential.
- **`validate` checks who a multi-user app answers**: sign-in must be on, and no
  entity may be readable without it (a public PocketBase rule fails the gate).
- `conformance/multi-user/run.mjs` (65 checks) and `conformance/starter/run.mjs`
  (32 checks): black-box suites a running starter must pass. Every starter
  passes the multi-user suite. The starter suite is passed by react-node, go-react,
  python-fastapi, rust-react and rails-vue. pocketbase-react, which serves records
  through PocketBase itself, passes 20 of the 32.
- **The native adapters match the reference** (go-react, python-fastapi,
  rust-react, rails-vue):
  - operation arguments are guarded;
  - idempotency covers operations and updates;
  - runners can refuse with typed errors;
  - approval keys use the reference's format;
  - the record guard follows the current rules;
  - tasks, events, approvals, idempotency keys and the audit log persist across
    a restart;
  - every app has viewers, `dataVersion`, `targetParam` and describe budgets,
    and a Host check on every path.
- **Installing apps** ([spec/v0_2/packaging.md](spec/v0_2/packaging.md)). Every
  source goes through one pipeline, so every harness gets the same result: the
  app is acquired into staging, inspected, sanitized, re-vendored from a local
  toolkit, placed, registered, gated and served.
  - `agent-app catalogue`: browse a marketplace (default
    `CraftOS-dev/agent-app-collection`, falling back to
    `living-ui-marketplace`).
  - `agent-app install <id>`: install a marketplace app, delivered as CraftBot
    delivers it. No walk-verify is owed.
  - `agent-app install --from <zip|folder|github:…|git+…>`: install from any
    other source. These are untrusted, so a walk-verify is owed.
  - `agent-app inspect`: what a source is and what installing it would run.
  - `agent-app <dir> export`: package an app.
  - `agent-app <dir> import`: the same pipeline, in place.
- **Adopting a foreign app as-is**: `blueprint-sidecar` runs any HTTP app
  unchanged behind the sidecar adapter (`@a2app/reverse-proxy`, now runnable as
  `a2app-sidecar`), with the full 0.2 auth in front of it.
- **pocketbase-react runs PocketBase 0.39.7.** `pipeline.install` fetches the
  pinned release itself and verifies it against checksums embedded in the
  launcher.
- A local app is now addressed the same way as a remote one: `A2APP_TOKEN`, then
  the stored credential for the live app, then the app's own `.agent-token`.
- `agent-app blueprints` lists what an app can be scaffolded on.
- `agent-app <dir> dev --install` runs the pipeline's install first, which a
  fresh scaffold needs.
- `a2app <app> tasks complete <id> --summary "…"` closes a task with a summary,
  no JSON to quote.
- `a2app <app> data <entity> create|update` also takes fields as `field=value`.
- The harness tools' `agent_app_build` takes `authMode`, so a multi-user app can
  be scaffolded through them.

### Removed

The 0.1 ways of naming a user. The agent's own credential now says who it acts
for, and nothing else is sent.

- **`.principal`**: password sign-in from a file in the app directory. It is no
  longer read; delete the file (it holds a password) and run `a2app <app> login`.
- **`A2APP_AUTH_TOKEN`** and `authToken` in `credentials.json`: the second, user
  token sent as `Authorization`.
- **SDK `authToken` / `auth_token`** client option. Passing it is now an error.

### Changed

- Credentials in an adapter's store are kept as SHA-256 hashes. Plaintext grants
  written by 0.1 are not loaded, so mint those credentials again.
- Clients accept protocol `0.1` and `0.2`.
- `agent-app <app> bridge` always uses the app's admin credential, and gives the
  harness the task's credential: `A2APP_TOKEN` for a headless run,
  `credential.token` in the body posted to an inbound or gateway route. Its log
  names who each run acts as.
- `scaffold` needs `--blueprint`; without one it lists the choices instead of
  writing a stack-free skeleton (`blueprint-base` is that).
- The Claude Code MCP server no longer writes a `claude` profile into
  `harnesses.json`; the bridge uses the framework's built-in one. A profile an
  earlier version wrote replaces the built-in until it is deleted.
- `remove` keeps the app's own backups as well as its data, under
  `removed/<name>-<id>/` in the framework home.

### Fixed

- **`agent-app <dir> import` trusted the folder it imported.** It kept the
  shipped data (accounts, sessions, credential hashes) and took system code from
  a toolkit the folder named. It also left partial files behind on failure. It
  now runs the install pipeline in place. Note that it now removes `.git/` and
  needs a toolkit installed on this machine.
- The CLI's describe cache is kept per credential, under a hash of it, so a walk
  never shows one agent another's reach.
- **The bridge killed runs that had finished.** A heartbeat the app refused was
  read as a lost claim, including the refusal a task gets once its own run has
  completed it, so a run still exiting was killed and logged `claim_lost`. A
  refusal is now read: a task its run completed or failed is left to exit.
- **An app installed from npm got none of its blueprint's `.gitignore`** (npm
  never packs one), so its export shipped the PocketBase binary. The bundled
  blueprints carry it as `_gitignore`, written back on scaffold.
- **`pb-serve.mjs --fetch` trusted any binary that reported the pinned
  version**, running it to ask. A binary is now kept only when its SHA-256 is the
  pinned release's, and anything else is replaced.
- PocketBase's describe root named the app after PocketBase's own setting
  ("Acme" on a fresh database) instead of the manifest.
- A remote agent with no credential was told to read the app's `.agent-token`;
  it is now pointed at `a2app <url> login`.
- `--scopes a,b` from PowerShell arrived as one scope `"a b"`; scopes are now
  separated by commas or spaces.

- **A task's credential could come back to life.** Task ids came from a
  counter that restarted at boot while credentials persisted, so after a restart
  a new task could revive an old task's credential (go-react, python-fastapi,
  rails-vue). Tasks now have random ids and are persisted.
- **rails-vue logged request bodies**, including passwords and device codes. It
  no longer does, and secret-looking values are filtered.
- **adapter-core wrote a raw token into its audit log** when it rate-limited a
  caller. It now records the token's hash.
- A record update whose body is not a JSON object no longer fails with a 500.
- The native adapters no longer lose writes behind a 200, crash, or store wrong
  numbers on unusual input (go-react: NaN and ignored SQLite errors; rust-react:
  a runner panic stopping the process; python-fastapi and rails-vue: framework
  500s, `to_i` numbers).

### Upgrading an existing app

`agent-app <dir> adapter-sync` (run at every launch) brings the new adapter. The
app's own files keep working: the new schema hooks (`capabilities`,
`permissionsOf`, `ownedBy`) are optional on every stack. Two stacks need one step
of their own:

- **rust-react**: `Cargo.toml` is the app's, so add the adapter's dependencies:
  `url = "2"`, `getrandom = "0.2"`,
  `pbkdf2 = { version = "0.12", default-features = false, features = ["hmac"] }`,
  `subtle = "2"` and `base64 = "0.22"`.
- **go-react**: `ENTITIES` in `schema.go` can now be an ordered list (`[]M` with
  `"name"`), which `describe` follows. A map still compiles, listed by name.
- **pocketbase-react**: run `agent-app <dir> toolkit-sync`. The next install
  fetches PocketBase 0.39.7, and data created on 0.26 opens unchanged. An app's
  create rule must not depend on the owner field, because PocketBase 0.27+
  checks rules before the guard fills it.
- **pocketbase-react, multi-user only**: copy
  `pb/pb_migrations/1759622300_a2app_accounts.js` from the toolkit, and give
  each collection rules on `@request.auth.id` (see the starter's `tasks`
  migration). Accounts then come from the adapter's invites, and PocketBase's
  own sign-in for `users` is turned off.
