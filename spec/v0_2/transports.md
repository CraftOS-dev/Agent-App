# A2App 0.2 — transports

Normative for protocol `0.2`. Schemas: the `transports` key of `manifest`, and `transports` and `mcpUrl` of `identity`.

An agent reaches an app by one of three **transports**. All three end at the same guarded surface, at the app's own origin.

| Transport | What the agent uses | Needs |
|---|---|---|
| `cli` | the `a2app` client | the framework installed where the agent runs |
| `mcp` | the app's MCP endpoint | a harness that has connected it |
| `http` | the A2App wire itself: the identity, describe, records, operation, task and sign-in routes | a way to send HTTP requests |

`cli` is a client of `http`, so every app serves `http`. A transport adds no authority: a caller may do through one exactly what it may do through another.

## 1. What every transport carries

A transport is conforming when a caller using it gets all of these, from the app and not from the caller's good behavior:

1. **Identity.** The caller can tell which app answered (`app.id`), and a call meant for another app is refused.
2. **Credential and ceiling.** Every call is checked against `credential scopes ∩ what the principal may do now` (`auth.md` §3).
3. **Describe.** One level per request, within the describe budget. A transport never publishes the whole model at once.
4. **The guard.** Raw input is validated before the backend sees it, and what was stored is read back.
5. **Approval.** A destructive operation answers `approval_required` with a key bound to that exact call.
6. **Idempotency.** A write can carry a key, and a replay of it is `duplicate_request`.
7. **Errors.** The app's own envelope, with its machine `code`, unchanged.
8. **Audit.** The call is recorded against the credential, the agent's name and the principal.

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

A client resolves `mcpUrl` against the origin it reached the app at. It refuses a value that is not an absolute path (`//host/…` and full URLs included).

## 4. Choosing (clients)

1. A transport named by the person, or by the task, is used.
2. Otherwise the client takes the app's order and uses the first transport it can reach.
3. It stays on that transport for the task. It moves to the next only when the one it uses can no longer be reached.

| Transport | Reachable when |
|---|---|
| `cli` | `a2app version` runs |
| `mcp` | the app serves it (`mcpUrl`), and the harness already has that endpoint connected. An agent does not change its own harness's configuration to connect one |
| `http` | the agent can send requests to the app's origin |

With no order, `mcp` comes before `http`: a harness holds the credential for `mcp`, while with `http` it passes through the agent's context.

**A refusal is not a missing transport.** `401`, `403`, `428` and every guard error are the app's answer, and the same on all transports. A client never moves to another transport to get a different one.
