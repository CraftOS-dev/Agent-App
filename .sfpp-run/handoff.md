# Handoff

## Status
agent-app-2 · Fix

## Branch
sfpp/agent-app-2

## Check
PASS (no checks configured)

## Open findings
- F1 [blocker] The file is absent from the worktree and the diff. The builder notes say 'Check: not run yet' and 'Done this session' is empty.
- F2 [blocker] The file is absent from the worktree and the diff.

## Acceptance criteria
- AC1: docs/agent-app-framework.md exists and follows the SRS layout used in toolkits/blueprint-sidecar/template/reference/requirements.md (Introduction, Product Description, Features, Non-Functional Requirements, Data Requirements, External Interfaces, Out of Scope) with numbered, falsifiable requirements.
- AC2: docs/a2app-protocol.md exists and specifies the protocol: transports (MCP and HTTP), modules and operations, data verbs/entities, auth and approvals for destructive operations, and the /_a2app/account page.
- AC3: Every operation, route or term the docs name (e.g. a2app, authMode, sidecar.json, manifest.json, /_a2app/account) is present in the repo sources, so the spec does not invent features.
- AC4: The two docs link to each other and contain no unresolved placeholders such as <REPLACE or TODO.
- AC5: A human reads both docs and confirms they match the intended framework and protocol.

## Done this session


## Next step


## Decisions and assumptions


## Dead ends


## Questions


