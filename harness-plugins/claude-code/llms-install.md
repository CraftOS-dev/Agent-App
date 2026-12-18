# Install guide for AI agents (Cline and similar)

This is the MCP server for the Agent App Framework. It exposes 22 tools that run the two framework CLIs, `agent-app` (build, evolve, install) and `a2app` (operate).

## Steps

1. Install the CLIs (Node 20 or newer): `npm i -g agent-app-framework`. Check with `agent-app --help` and `a2app --help`.
2. Get this repository: `git clone https://github.com/CraftOS-dev/Agent-App.git`, then `cd Agent-App`.
3. Build the server: `pnpm install && pnpm --filter @a2app/integration-claude-code build`.
4. Register it in the MCP settings with this entry, replacing the path:

```json
{
  "mcpServers": {
    "a2app": {
      "command": "node",
      "args": ["/absolute/path/to/Agent-App/harness-plugins/claude-code/dist/index.js"],
      "env": { "A2APP_CLI": "a2app", "AGENT_APP_CLI": "agent-app" }
    }
  }
}
```

5. Restart the client. The tools start with `agent_app_`, for example `agent_app_describe` and `agent_app_build`.

## What it can do

The server runs `agent-app` and `a2app` as subprocesses, without a shell. It can build and launch local apps, install apps from the marketplace or a zip, folder or git URL, and operate a running app. It does not send telemetry. Risky actions such as installing from an unknown source return the CLI's `trust` and `next` fields for the person to decide.

## Troubleshooting

If a tool fails with a non-zero exit, the message includes what the CLI printed. If the CLI is not found, set `A2APP_CLI` and `AGENT_APP_CLI` to the full path of each binary.
