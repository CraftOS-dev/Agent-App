# A2App 0.2: approvals

Normative for protocol `0.2`. Schemas: `preview` in `operations` and `describe`.

A `destructive` operation is one a person signs off before it runs: deleting data,
moving money, sending to customers, undoing a sale. When an agent calls one, it does
not run. It opens a request, the person decides it, and approving runs it. Nothing an
agent holds can approve anything.

## 1. Who waits

| Caller | A destructive call |
|---|---|
| An issued agent credential | waits for a person (§2) |
| A person: their session, the app's own View on `authMode: none`, or the admin credential the host's tools use | runs. The app's screens confirm it in their own dialog first |

## 2. Asking

`POST /api/ops/{name}` with the arguments. The arguments, and the record the call
names (`appliesWhen`), are checked first: nobody is asked to approve a call that cannot
run. Then the answer is:

    428 { "code": "approval_required", "message": …, "operation": …,
          "approval": { "id": "apr_…", "status": "pending", "url": …, "expiresAt": … },
          "preview": …, "previewOperation": …, "previewOmitted": … }

- `url` is `<the app's address>/_a2app/account#approval=<id>`, the page where the
  person decides. The agent sends it to them.
- A request is the caller's, for one call: the same credential and principal making
  the same call (operation and arguments, as the SHA-256 of their RFC 8785 JSON) finds
  the request already open, and is told the same link.
- A request waits 24 hours.

## 3. Deciding

| Call | Who | Answer |
|---|---|---|
| `GET /api/_a2app/approvals[?status=]` | a person: every request (an owner) or their own; an agent: its own | `{approvals: [request…]}` |
| `GET /api/_a2app/approvals/{id}` | the same | `{approval: request}` |
| `POST /api/_a2app/approvals/{id}` `{"approve": true\|false}` | a person | `{approval: request}` |

A request shows `id`, `status`, `url`, `operation`, `args`, `agentName`, `principal`,
`createdAt`, `expiresAt`, and once decided `decidedAt`, `decidedBy`, and `result` or
`error`.

- **Declining** sets `status: "declined"`. Nothing runs.
- **Approving** runs the call at once, as the agent that asked, with the arguments the
  person was shown, after the checks it would meet then: the agent's credential still
  good and holding `op:{name}`, the arguments valid, the record still open to it, and
  the preview still the one the person saw. Then `status` is `done` with `result`, or
  `failed` with `error`. A preview that moved sets `status: "changed"`, and nothing runs.

| Refusal | Code |
|---|---|
| an agent's credential tries to decide | `403 not_a_person`, with the `url` |
| no such request, or not one the caller sees | `404 approval_not_found` |
| decided already | `409 approval_decided` |
| no `approve` boolean | `400 usage` |

## 4. Collecting

The agent makes the same call again:

| The request | Answer, once |
|---|---|
| `pending` | the same `428`, the same link |
| `done` | `200`, the call's own answer, with `approval` |
| `failed` | the call's error, with `approval` |
| `declined` | `403 approval_declined`, with `approval` |
| `changed` | a new request, with what it would do now |

Once collected, the next call asks anew. A decided request is kept 24 hours for the
agent to collect.

## 5. Previews

A destructive operation may name a read-only one that says what it would do:

    { "name": "clear-done", "destructive": true, "preview": "list-done", "params": {}, … }

- **What it names:** a declared operation that is `readOnly` and not `destructive`. Each
  of its parameters is one of the destructive operation's, of the same type, and required
  only where that one requires it. Anything else fails the gate, and the adapter does not
  start.
- **Asking** runs the preview with the call's own arguments, as the caller. The request
  keeps its answer, and the `428` and the request show it cut to the describe budget
  (`previewOmitted` counts what was cut; `previewOperation` lists the whole answer).
- **Approving** runs the preview again. When the answer is no longer the one the person
  saw, nothing runs: `status: "changed"`.
- **A preview that fails** refuses the call with its own error. What can't be previewed
  is not asked for.
- **Its answer holds only what decides the call,** in a stable order. A clock or a random
  value never matches.

A destructive operation whose arguments do not fix what it touches ("clear what is done",
"delete the first 20 rows", "reset") SHOULD have one. One that names its record does not
need it.

## 6. Limits

- **It is not a lock.** A change between approving and running is not seen, unless the
  app does both in one transaction.
- **Raw record deletes ask for no approval.** They need `data:{entity}:write`, and the
  app's own delete hooks run for them as for a person's.
- A call with `items` (many in one call) is one request: the person approves the whole
  list.

## 7. Describe

`describe` publishes `preview` on an operation where the adapter honors it, and it is
part of `schemaVersion`.
