# a2app Protocol

Specification of the a2app protocol as the repo implements it (adapter core in `adapters/adapter-core/src`). The framework that hosts it is specified in [agent-app-framework.md](agent-app-framework.md).

## Transports

- P-T-1: An app exposes the protocol over MCP at `/api/_a2app/mcp` and over plain HTTP under `/api/`.
- P-T-2: An app is discoverable at `/.well-known/a2app.json`.
- P-T-3: The MCP tools are `describe`, `list_records`, `get_record`, `create_record`, `update_record`, `delete_record`, `query_operation`, `run_operation`, `whoami` and `tasks`.
- P-T-4: The HTTP equivalents are `/api/_a2app/describe`, `/api/_a2app/whoami`, `/api/_a2app/tasks`, `/api/collections` (records) and `/api/ops` (operations).

## Modules and operations

- P-M-1: An app declares its modules and operations in `manifest.json` (adopted apps may also list them in `operations.json`).
- P-M-2: `describe` returns the modules, their operations and entities; an agent learns what it may do only from `describe`.
- P-M-3: `query_operation` runs a read-only operation; `run_operation` runs any operation and may change state.
- P-M-4: A mutating call may carry an `idempotency-key`; repeating the same key does not repeat the effect.

## Data verbs and entities

- P-D-1: Entities are reached with `list_records`, `get_record`, `create_record`, `update_record` and `delete_record`, each naming an entity.
- P-D-2: Adopted apps keep their own data model; the data verbs do not apply to them.

## Auth

- P-A-1: `authMode` (in `sidecar.json` or the app config) selects the sign-in model; with `none` the app has no accounts.
- P-A-2: A credential is sent in `X-A2App-Token`.
- P-A-3: In a multi-user app, `/api/_a2app/session`, `/api/_a2app/invites`, `/api/_a2app/users` and `/api/_a2app/credentials` manage sign-in, invitations, users and credentials.
- P-A-4: When `authMode` is `none` those account routes answer `not_multi_user` (HTTP 404).
- P-A-5: `whoami` reports the identity a credential resolves to.

## Approvals

- P-P-1: A destructive operation called without approval answers `approval_required` with an `approvalKey` bound to that exact operation and arguments.
- P-P-2: A person approves the key; the agent then repeats the same call with the key in `approval` (MCP) or the `x-a2app-approval` header (HTTP).
- P-P-3: A key does not authorise a call with different arguments.
- P-P-4: Where the app can, the `approval_required` answer includes a `preview` of what the call would do.

## Account page

- P-C-1: The sidecar serves the human page at `/_a2app/account` for sign-in, creating credentials and viewing connected agents.
- P-C-2: It is the only page the sidecar serves; the adopted app's own UI is unchanged.
