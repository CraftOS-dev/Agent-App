# A2App 0.2 — transports

Normative for protocol `0.2`. Schemas: the `transports` key of `manifest`, and `transports` and `mcpUrl` of `identity`.

An agent reaches an app by one of three **transports**. All three end at the same guarded surface, at the app's own origin.

| Transport | What the agent uses | Needs |
|---|---|---|
| `cli` | the `a2app` client | the framework installed where the agent runs |
| `mcp` | the app's MCP endpoint | a harness that has connected it |
| `http` | the A2App wire itself: the identity, describe, records, operation, task and sign-in routes | a way to send HTTP requests |

`cli` is a client of `http`, so every app serves `http`. A transport adds no authority: the same credential may do through one exactly what it may do through another. Two transports may carry **different** credentials, though: the local CLI acts as the app's owner unless it is given another. An agent works with the access it was given (§4).

## 1. What every transport carries

A transport is conforming when a caller using it gets all of these, from the app and not from the caller's good behavior:

1. **Identity.** The caller can tell which app answered (`app.id`), and a call meant for another app is refused.
2. **Credential and ceiling.** Every call is checked against `credential scopes ∩ what the principal may do now` (`auth.md` §3).
3. **Describe.** One level per request, within the describe budget. A transport never publishes the whole model at once.
4. **The guard.** Raw input is validated before the backend sees it, and what was stored is read back.
5. **Applicability.** An operation whose `appliesWhen` does not hold on the record it is called on answers `operation_blocked` and does not run.
6. **Approval.** A destructive operation answers `approval_required` with a key bound to that exact call ([`approvals.md`](approvals.md)).
7. **Idempotency.** A write can carry a key, and a replay of it is `duplicate_request`.
8. **Errors.** The app's own envelope, with its machine `code`, unchanged.
9. **Audit.** The call is recorded against the credential, the agent's name and the principal.

The record of **applicability** is the one named by the operation's target parameter (`targetParam` on a record's screen): its one required `ref` to its `entity`. It is judged as the caller sees it, after idempotency and before approval. An operation with no such parameter is not held to it, and a record the caller cannot see is the operation's own to answer. Nor is the app's own page held to it: what a person may press there is the page's to decide. The reason says what the record holds, so it goes only to a caller that may read it.

## 2. Declaring

`manifest.json` may declare `transports`: an ordered list of `cli`, `mcp` and `http`, at least one, each at most once.

    "transports": ["mcp", "cli", "http"]

- **The first is the app's primary transport.** The rest are its fallbacks, in order.
- **Absent** means `["cli", "mcp", "http"]`.
- **Kinds only.** An entry never carries an address. Every transport is reached at the origin the app was reached at, so a declaration cannot send a credential anywhere else.
- **Listing `mcp` serves it.** An app that declares `transports` without `mcp` serves no MCP endpoint. An app that declares nothing serves it when its adapter can.
- **`http` is always served**, listed or not. `cli` is always usable. Leaving either out only says the app does not ask agents to use it.

A malformed declaration fails the gate. A reader that meets one anyway treats it as absent.

## 3. Discovery

The identity document (`GET /.well-known/a2app.json`, `GET /api/_a2app`) carries:

| Field | Meaning |
|---|---|
| `transports` | the declared order, without any transport this app does not serve |
| `mcpUrl` | the **path** of the app's MCP endpoint. Present exactly when it serves one |

Both are optional. An app that publishes neither serves no MCP, and its order is its manifest's where a client has the files, else `cli`, `http`.

The order also reaches an agent that came by MCP or HTTP and read neither: describe's root says it in `conventions.transports`, and an MCP server in its `instructions` and in `whoami`. The text names kinds only.

A client resolves `mcpUrl` against the origin it reached the app at. It refuses a value that is not an absolute path (`//host/…` and full URLs included).

## 4. Choosing (clients)

A client chooses before its first call. A transport being at hand (an MCP server already connected) does not put it first.

**The order never raises what an agent may do.** A credential a person gave the agent for this app (an MCP server connected with one, or `A2APP_TOKEN`) is its access. A transport that would act with more is not one it can reach. `whoami` says `limited: true` to a credential that gives less than the owner has, and describe's root and an MCP server's handshake tell such a caller this in place of the order.

`A2APP_TOKEN` is one app's. `A2APP_APP` is that app's id: a client that knows it sends the token to no other app, and does not act as that other app's owner instead.

1. A transport named by the person, or by the task, is used.
2. Otherwise the client takes the app's order and uses the first transport it can reach.
3. It stays on that transport for the task. It moves to the next only when the one it uses can no longer be reached.

| Transport | Reachable when |
|---|---|
| `cli` | `a2app version` runs |
| `mcp` | the app serves it (`mcpUrl`), and the harness already has that endpoint connected. One that answers `app_mismatch` is another app's, and so not this one's. An agent does not change its own harness's configuration to connect one; the bridge connects one for the run it starts (`auth.md` §6.2) |
| `http` | the agent can send requests to the app's origin and, where the work changes anything, already holds a credential for it. Holding none is a transport it cannot reach; a credential the app refused is a refusal |

With no order, `mcp` comes before `http`: a harness holds the credential for `mcp`, while with `http` it passes through the agent's context.

**A refusal is not a missing transport.** `401`, `403`, `428` and every guard error are the app's answer, and the same on all transports. A client never moves to another transport to get a different one.

## 5. Naming the app

A caller that stored an address may reach another app there later. Every transport lets the caller say which app it means, and the app refuses a call meant for another:

| Transport | How the app is named | Refusal |
|---|---|---|
| `http` | `X-A2App-App: <app id>` on any call. Optional | `409 app_mismatch` with `expected` and `actual` |
| `mcp` | the app id in the endpoint's path (§6.1). Always | `409`, a JSON-RPC error whose `data` is the same envelope |
| `cli` | the client pins the id an origin first returned (`auth.md` §11) and names it on every call | as `http` |

A harness that stored an MCP address sends its bearer token with the call, so the app that refuses it has seen the token. The person revokes that credential.

An app that publishes `transports` enforces this. A client does not rely on it from one that does not, and checks `app.id` itself.

Identity answers whatever app a caller names: it is how the caller learns the id. A client reads it **without its credential**, because it is what the client reads to decide whether the credential is for this app.

## 6. The MCP binding

An app that serves `mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server over Streamable HTTP. MCP is another way to say the same requests: **each tool call is one request through the app's own routes**, with the checks, limits and audit that request has.

### 6.1 Endpoint

`POST /api/_a2app/mcp/{app id}`, published as `mcpUrl`. Any other method answers `405` with `Allow: POST`. The host and origin rules are the app's own (`auth.md` §9).

- **Stateless.** `2026-07-28` is answered as that revision defines: the version in `_meta` and in `MCP-Protocol-Version`, and `Mcp-Method` and `Mcp-Name` equal to the body (else `400`, `-32020`). Any other version: `400`, `-32022`, with `supported`.
- **Handshake revisions** (`2025-11-25`, `2025-06-18`, `2025-03-26`) are answered without a session: `initialize`, `ping`, `tools/list`, `tools/call`. A request with no version header is `2025-03-26`.
- **A notification** answers `202` with no body. A batch or a response is `400`, `-32600`.
- Replies are one JSON object. The endpoint opens no streams.

### 6.2 The caller

- **A credential, never a session.** It is `X-A2App-Token`, or `Authorization: Bearer <token>`, which is read on this endpoint only. Cookies, `Origin` and `Sec-Fetch-*` play no part once the origin rule has passed.
- A credential that is not good answers `401` with its `auth.md` code and `WWW-Authenticate: Bearer`, whatever the method. So does having none on a `multi-user` app. On `authMode: none`, a caller with no credential reads, and a write's own refusal is the tool's answer.
- The `Idempotency-Key` **header is ignored**: a harness sends the same headers on every call. It is an argument of the tools that use it.

### 6.3 Tools

Ten, the same in every app, word for word those of [`mcp-tools.json`](mcp-tools.json). An entity or an operation goes by its own name; only `describe` takes a path. An app adds no tool, and no text of the app's reaches a tool's name, description or schema. What the app can do is read a level at a time through `describe`, as on every transport.

| Tool | The request it makes |
|---|---|
| `describe {path?, find?, all?}` | `GET /api/_a2app/describe[/{path}]`. A `next` move is accepted as written |
| `list_records {entity, filter?, sort?, page?, perPage?}` | `GET /api/collections/{entity}/records` |
| `get_record {entity, id}` | `GET …/{id}` |
| `create_record {entity, fields, idempotencyKey?}` | `POST /api/collections/{entity}/records` |
| `update_record {entity, id, fields, idempotencyKey?}` | `PATCH …/{id}` |
| `delete_record {entity, id}` | `DELETE …/{id}` |
| `query_operation {operation, args?}` | `POST /api/ops/{operation}`, only for an operation declared `readOnly`; otherwise `not_read_only` |
| `run_operation {operation, args?, approval?, idempotencyKey?}` | `POST /api/ops/{operation}` |
| `whoami {}` | `GET /api/_a2app/whoami`, with identity's `app`, `protocol`, `schemaVersion`, `serverNow`, `serverTzOffsetMinutes`, `authMode` and `transports`, and `context` |
| `tasks {action, …}` | `GET /api/_a2app/tasks[/{id}]` (a list is of `submitted` tasks unless `status` says otherwise), `POST …/{id}/{claim, progress, complete, cancel}` |

- Every value placed in a path is one path segment. No argument reaches another route.
- `describe`'s `path` takes its segments percent-encoded, and an id in a `next` move is written so: an id that holds `%`, `?` or `/` is encoded there. Every other argument, and a record's own `id`, is the id as it is.
- An argument a tool does not declare, or of the wrong type, is refused (`usage`), not dropped.
- `args` and `fields` are passed on unchanged, so a call over MCP is the same call as over HTTP: it finds the same approval request.

### 6.4 Answers

A tool's answer is the app's own JSON, as one text block, with `isError` true when the request it made was refused (status 300 or above). JSON-RPC errors are for the protocol only: an unknown tool or method, a malformed request, a version, another app's address.

## 7. Errors added

| Code | Status |
|---|---|
| `app_mismatch` | 409 |
| `not_read_only` | 400 |
| `operation_blocked` | 409, with `operation` and `record` |

## 8. Conformance

Class D (`conformance/suites/class-d-mcp.yaml`) is claimed by an app whose identity publishes `mcpUrl`, and by no other. `conformance/starter/run.mjs` makes the same checks of a running app on any stack.
