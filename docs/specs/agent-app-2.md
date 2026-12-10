# agent-app-2 — Create a spec in docs/ as the requirement of agent app framework and a2app proto…

**Goal:** Add a docs/ requirements spec that defines the agent app framework and the a2app protocol, written from what the repo already implements.

**Non-goals:**
- Changing any framework, toolkit or protocol code
- Designing new protocol features not already in the repo
- Editing existing templates or tests

## Acceptance criteria

- **AC1** docs/agent-app-framework.md exists and follows the SRS layout used in toolkits/blueprint-sidecar/template/reference/requirements.md (Introduction, Product Description, Features, Non-Functional Requirements, Data Requirements, External Interfaces, Out of Scope) with numbered, falsifiable requirements. _(verify: test — New tests/test_docs_spec.mjs asserts the file exists and contains each required heading and at least one numbered requirement ID per Features section.)_
- **AC2** docs/a2app-protocol.md exists and specifies the protocol: transports (MCP and HTTP), modules and operations, data verbs/entities, auth and approvals for destructive operations, and the /_a2app/account page. _(verify: test — New tests/test_docs_spec.mjs asserts the file exists and mentions each of those topics by heading.)_
- **AC3** Every operation, route or term the docs name (e.g. a2app, authMode, sidecar.json, manifest.json, /_a2app/account) is present in the repo sources, so the spec does not invent features. _(verify: test — New tests/test_docs_spec.mjs greps the repo (outside docs/) for each listed term and fails if any is missing.)_
- **AC4** The two docs link to each other and contain no unresolved placeholders such as <REPLACE or TODO. _(verify: check — Grep docs/ for '<REPLACE' and 'TODO' returns nothing; relative links resolve to existing files.)_
- **AC5** A human reads both docs and confirms they match the intended framework and protocol. _(verify: manual — Reviewer reads docs/ during spec and code review.)_

## Approach

Read toolkits/kit/src/index.ts, the blueprint-sidecar and blueprint-rust-react templates, AGENT_APP.md and the READMEs to extract the actual framework behaviour and protocol surface. Write docs/agent-app-framework.md (purpose, scope, features, NFRs, data, interfaces, out of scope) in the existing SRS style, and docs/a2app-protocol.md (transports, modules/operations, data verbs, auth, approvals, account page). Cross-link them. Add a small docs-consistency test in a new file that checks structure and that named terms exist in the repo.

## Assumptions

- No docs/ directory exists yet, so both files are new
- Tests run under node (.mjs), as in toolkits/blueprint-sidecar/test
- English, Markdown format
