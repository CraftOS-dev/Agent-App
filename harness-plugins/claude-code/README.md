# Claude Code plugin (MCP server)

Claude Code consumes tools over the **Model Context Protocol**. This package is a real MCP server (stdio, newline-delimited JSON-RPC 2.0) that exposes the framework engine's build + operate tools, so an agent in Claude Code can build, evolve, and operate Agent Apps.

- **Server:** [src/index.ts](src/index.ts) — implements `initialize`, `tools/list`, `tools/call`; each tool is one of the 22 from [`@a2app/integration-starter`](../integration-starter/), shelling the real framework CLIs.
- **Config:** [.mcp.json](.mcp.json).

## Register

```sh
pnpm --filter @a2app/integration-claude-code build
claude mcp add a2app -- node <abs path>/harness-plugins/claude-code/dist/index.js
# or copy .mcp.json into your project and set A2APP_CLI / AGENT_APP_CLI to the binaries
```

Then the agent has 22 tools:

- **Operate** (`a2app`): `agent_app_describe`, `agent_app_find`, `agent_app_list`, `agent_app_get`, `agent_app_create`, `agent_app_update`, `agent_app_delete`, `agent_app_run_operation`, and the task tools that take and close work an app queued: `agent_app_poll_tasks`, `agent_app_next_task`, `agent_app_task_progress`, `agent_app_complete_task`.
- **Build and run** (`agent-app`): `agent_app_build`, `agent_app_validate`, `agent_app_serve`, `agent_app_stop`, `agent_app_open`, `agent_app_list_apps`.
- **Packages** (`agent-app`): `agent_app_catalogue` (the marketplace), `agent_app_inspect` (what a source is and what installing it would run), `agent_app_install` (a marketplace app by id, or `from` a zip, folder, GitHub or git URL; returns the CLI's result with `trust` and `next`), `agent_app_export` (an app as a package zip).

Set `A2APP_CLI` (operate client, default `a2app`) and `AGENT_APP_CLI` (build/evolve, default `agent-app`); a `…/cli.js` entry is run with Node. Each tool names the binary it shells. No shell is used, so field values can't inject.

A call whose CLI exits non-zero (1 rejected, 2 usage, 3 unreachable, or a CLI that could not start) comes back with `isError: true`, and its text still carries what the CLI said: the result document and its stderr message. `pnpm test` drives the server over stdio against fake CLIs.

## An app's own MCP server

This server wraps the framework CLIs and works with every app on the machine. An Agent App also
serves its own MCP endpoint, with no CLI involved: ten tools, for that one app, as the person who
created the token. Use it for an app whose `transports` puts `mcp` first, or where the CLIs are
not installed. Create a token on the app's account page (`/_a2app/account`), which shows the
address beside it:

```jsonc
// .mcp.json, with MY_APP_TOKEN set in the environment: the token is in no file and no command line
{ "mcpServers": { "my-app": { "type": "http", "url": "<MCP address>",
  "headers": { "Authorization": "Bearer ${MY_APP_TOKEN}" } } } }
```

## Taking work from an app

`agent-app <dir> bridge` (the service that starts a harness when an app queues work) runs Claude Code through the framework's built-in `claude` profile:

```
claude --allowedTools "Bash(a2app:*)" -p {prompt}
```

or, for an app that puts `mcp` first (or where `a2app` is not installed), over the app's own MCP server:

```
claude --mcp-config {mcpConfig} --allowedTools mcp__agent-app -p {prompt}
```

Print mode denies any tool call that would prompt, so the route grants what the bridge's prompt names, the CLI or that server; every other tool follows your own Claude Code permissions. The app is operated as the person who asked, with the task's own credential. This server registers nothing. A `claude` profile in `$A2APP_HOME/harnesses.json` (your own, or one an earlier version of this server wrote) replaces the built-in entirely; delete it to go back to the built-in.
