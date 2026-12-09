# Agent App Framework: Requirements

Requirements for the agent app framework, written from what the repo implements. The wire protocol is specified in [a2app-protocol.md](a2app-protocol.md). Layout follows `toolkits/blueprint-sidecar/template/reference/requirements.md`.

## Introduction

### Purpose
The framework lets an app be operated by AI agents as well as by people. An app declares modules and operations; agents reach them over the a2app protocol; people keep using the app's own UI.

### Scope
**Goals**
1. A new app is scaffolded from a blueprint and declares its capabilities in `manifest.json`.
2. An existing app is adopted unchanged behind a sidecar configured by `sidecar.json`.
3. Agents call operations over MCP or HTTP, and destructive ones need a person's approval.

**Core functionalities:** scaffolding · sidecar adoption · operations · approvals · account page

## Product Description

### Product Perspective
The repo holds the adapter core, a reverse-proxy sidecar adapter, toolkits and blueprints (`blueprint-sidecar`, `blueprint-rust-react`), a CLI, SDKs and a conformance harness.

### User Characteristics
App builders scaffold or adopt apps; end users use the app UI and the account page; agents use the protocol.

### Constraints
- C-1: An adopted app's `upstream/` code is never edited.
- C-2: Runtime needs of an adopted app are declared in `sidecar.json`.

## Features

### Scaffolding
- F-SCAF-1: A blueprint produces an app with a `manifest.json` listing its modules and operations.
- F-SCAF-2: The sidecar blueprint ships a requirements template that the builder fills in.

### Sidecar
- F-SIDE-1: An app described by `sidecar.json` starts behind the reverse proxy, and is reported up only once its health path answers.
- F-SIDE-2: `authMode` in the configuration selects whether the app has accounts.

### Operations
- F-OPS-1: Agents can list the modules and operations of an app with `describe`.
- F-OPS-2: Agents can run operations over MCP and HTTP as defined in the protocol.

### Approvals
- F-APPR-1: A destructive operation is not run until a person approves that exact call.

### Account page
- F-ACCT-1: The framework serves `/_a2app/account` for sign-in and connected agents.

## Non-Functional Requirements
- N-1: A repeated mutating call with the same `idempotency-key` has no second effect.
- N-2: An approval for one call is rejected for any call with different arguments.

## Data Requirements
- An adopted app keeps its own data model; agents reach it only through declared operations.
- Native apps expose entities through the data verbs defined in the protocol.

## External Interfaces
- **Human (browser):** the app's own UI, and `/_a2app/account`.
- **Agent:** MCP and HTTP per [a2app-protocol.md](a2app-protocol.md).

## Out of Scope
- Changing an adopted app's code or features.
- Mapping an adopted app's data model as entities.
- Protocol features not already implemented in the repo.
