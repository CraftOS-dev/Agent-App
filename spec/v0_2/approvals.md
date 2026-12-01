# A2App 0.2 — approvals

Normative for protocol `0.2`. Schemas: `preview` in `operations` and `describe`.

A `destructive` operation runs only when its caller presents an approval for that call. Asking is the call itself, made without one.

## 1. Asking and running

| Step | Call | Answer |
|---|---|---|
| Ask | `POST /api/ops/{name}` with the arguments | `428 approval_required` with `approvalKey` and `reason` |
| Run | the same call with `X-A2App-Approval: <approvalKey>` | the operation's result |

The arguments are guarded before a key is issued: nobody is asked to approve a call that cannot run. An operation with no runner answers `501` at once.

An approval key says **which call** was approved. It is returned to the caller, on every transport. That a person did the approving is the harness's and the agent's to ensure.

## 2. The key

- **For this call.** Without a preview (§3) it is `sha256` hex of the RFC 8785 JSON of `{operation, args}`. With one it is the app's own and opaque.
- **For this caller.** A key works for the credential, and the principal, that asked. Another caller asks for itself.
- **Once, within 10 minutes** of the last time it was issued, across restarts.

**Every `428` issues the key it carries**, to the caller it answers. `reason` says why the call did not run:

| `reason` | Meaning |
|---|---|
| `asked` | no key was presented |
| `changed` | what the call would do is not what was approved (§3) |
| `spent` | the key expired, was used, or was issued to another caller |
| `mismatch` | the key is for another call |

A key presented and refused is spent. A caller handed a new key asks again: the person has not approved it.

## 3. Previews

A destructive operation may name a read-only one that says what it would do:

    { "name": "clear-done", "destructive": true, "preview": "list-done", "params": {}, … }

- **What it names:** a declared operation that is `readOnly` and not `destructive`. Each of its parameters is one of the destructive operation's, of the same type, and required only where that one requires it. Anything else fails the gate, and the adapter does not start.
- **Asking** runs the preview with the call's own arguments, as the caller. Holding the destructive operation's scope is enough. The `428` gains:

  | Field | Meaning |
  |---|---|
  | `preview` | its answer, cut to the describe budget |
  | `previewOperation` | its name, to run for the whole answer |
  | `previewOmitted` | how many entries were cut. Absent when none were |

- **The key covers the whole answer,** shown or cut.
- **Running** runs the preview again. When the answer is no longer the one the key covers, nothing runs: `428`, `reason: "changed"`, with the new preview and a new key.
- **A preview that fails** refuses the call with its own error, and so does an argument the preview's own declaration refuses. What can't be previewed is not run.
- **It discloses its answer** to whoever holds the destructive operation's scope, a caller that could neither run the preview nor read those records included. So it answers no more than that caller may be told of what the call would do.
- **Its answer holds only what decides the call,** in a stable order. A clock or a random value never matches.

A destructive operation whose arguments do not fix what it touches ("clear what is done", "delete the first 20 rows", "reset") SHOULD have one. One that names its record does not need it.

## 4. Limits

- **It is not a lock.** A change between the second preview and the run is not seen, unless the app does both in one transaction.
- **Raw record deletes ask for no approval.** They need `data:{entity}:write`.

## 5. Describe

`describe` publishes `preview` on an operation where the adapter honors it, and it is part of `schemaVersion`.
