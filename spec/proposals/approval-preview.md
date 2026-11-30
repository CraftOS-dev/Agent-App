# Proposal: an approval covers what the person saw

Status: for decision. Nothing is built.

## Motivation

A destructive operation answers `428 approval_required` with a key for that exact call. The key covers the call's name and arguments, and nothing else. What the call would do can change before it is used.

Seen on a running app. An agent asked to run `clear-done` when one task was done. The person marked a second task done and approved. The key ran, and both tasks were removed.

### What limits a key today

Run on the reference adapter. The Go, Rust, Python, Rails and PocketBase adapters and the Marketplace kit were read, not run: all keep the key in one table, by key alone, for 10 minutes.

| After asking | The same key |
|---|---|
| The data changes | runs |
| Another credential with the scope presents it | runs |
| The app restarts | runs |
| 9.5 minutes pass | runs |
| It is used once | refused |
| 10.5 minutes pass | refused, and the refusal hands back a key that can never work: it is not issued again until a call is made with no key |

The key is not a secret. It is `sha256` of the operation and arguments, the same on every app and for every caller, and is handed to whoever asks. It makes a caller ask first. It is not proof that a person said yes.

Approval is also only for operations declared `destructive`. A raw record delete needs `data:<entity>:write` and no approval.

### How many operations this touches

In the Marketplace (39 apps, 3,191 operations), 209 operations are destructive, in 35 apps.

- **Most name their target** (`tasks.delete {task}`). The key already fixes which record goes. What can change is the record's content.
- **Some do not.** `clear-done` in every starter, `retention.prune`, `habits.clear-entries`, `rows.delete {row, count}` (a position, which moves). Of 38 that are not a plain delete, remove, merge, void or cancel, roughly a dozen read as open-ended.
- **Apps already work around it, each in its own way:** 39 operations take a `preview` or `dry_run` argument (7 apps), 56 take a `confirm` flag (7 apps), 4 take an expected version (2 apps).

## Options

| | A. Guidance only | B. Any change ends it | **C. The app says what it would do** |
|---|---|---|---|
| How | Skills tell agents to look again before running, and to ask again if it differs | The key is tied to the app's `dataVersion` | The operation names a read-only `preview`. Its result goes in the `428` and into the key |
| Stops the case above | Only if the agent is careful. The one in the test was | Yes | Yes |
| The person sees what will go | In the agent's words | In the agent's words | In the app's own answer |
| Busy app | Fine | **Hard to use:** any write by anyone, the agent's own included, ends every pending approval | Fine: only a change to what it would do |
| Restart | Fine | Ends every approval | Fine |
| App author's work | None | None | One read-only operation per open-ended operation |
| Adapters | None | Six and the kit. The PocketBase blueprint publishes no `dataVersion` today | Six and the kit |

Two more were considered. A shorter life (2 minutes) hurts a person who answers late and does not stop the case above. Tying the key to the target record's content covers only operations that name a record, which are the ones at least risk.

## Recommendation: C, with A for the rest

### Wire change

`operations.json` may name a preview:

    { "name": "clear-done", "destructive": true, "preview": "list-done", … }

- **What it names:** a declared operation of the same app that is `readOnly`, and whose parameters are among the destructive one's, with the same types. The gate checks this.
- **Asking.** The adapter runs the preview with the call's arguments, as the caller, under the destructive operation's scope. The `428` gains `preview`: the result, cut to the describe budget, with `truncated` when it was.
- **The key** is `sha256` of the operation, its arguments and the whole preview result. With no preview it is what it is today.
- **Running.** The adapter runs the preview again. When the key no longer matches, nothing runs: `428 approval_required` with `reason: "changed"`, the new preview and a new key, for the person to look at again.
- **A preview that fails** refuses the destructive call with that error.
- **Its result holds only what decides the call.** No clock, no random value: it would never match.

Two fixes for every destructive operation, with or without a preview:

1. **A key works for the credential that asked.** Another caller asks for itself.
2. **A refused key comes with one that works.** A `428` always issues the key it carries, with `reason`: `asked`, `expired`, `changed` or `mismatch`.

### What it does not do

- **It is not a lock.** A change in the moment between the second preview and the run is not seen, except where the app does both in one transaction.
- **It does not prove a person approved.** That stays with the harness and the agent. A preview gives a harness something true to show, for example in an MCP approval window.
- **It does not cover raw record deletes.**

### Compatibility

- `preview` is optional. Every app today behaves as it does now, with the two fixes.
- An adapter that predates it ignores `preview`, so its approvals stay as they are. `describe` publishes `preview` on an operation only where the adapter honors it.
- Clients need no change: the code, the header and the retry are the same. The CLI would print the preview above its approval line.

### Conformance to add

Class A: the `428` carries the preview; the key runs when nothing relevant changed, and after an unrelated write; a relevant change refuses it and runs nothing; the new key then runs; another credential's key is refused; an expired key's refusal carries a key that works; a failing preview refuses the call. Class D: the same through `run_operation`. The gate: a preview that does not exist, is not read-only, or takes other parameters.

### Order of work

1. Spec, gate, reference adapter and sidecar, and `clear-done` in the react-node starter.
2. One pull request per native adapter, with the starter checks.
3. The Marketplace kit, then the open-ended operations there.

## To decide

1. **C, B or A.**
2. **Apps that already take `preview: true`** (39 operations): also allow `"preview": {"param": "preview"}`, the same operation run as a dry run? Suggested: yes, in step 3, once the gate can require the operation to declare that it changes nothing with it.
3. **The two fixes** can go in on their own, before the rest. Suggested: yes.
