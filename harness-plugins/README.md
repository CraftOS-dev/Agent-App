# Harness Plugins

Per-harness **plugins**: each exposes the framework in the harness's own plugin API — registered agent tools and/or commands, display, and skills — by shelling the framework CLIs (`agent-app` for build/evolve, `a2app` for operate). The shared logic lives once in [integration-starter/](integration-starter/) (the engine); each plugin is a thin binding to a real harness API. Harnesses with no plugin use the universal [../skills/](../skills/) route: the skills tell the agent to run `agent-app <dir> open`, and the CLI opens the app itself (harness-declared opener, else the OS browser, always printing the URL) — so a launched app reaches the user with no plugin code at all.

| Directory | Harness | Language / API | What it registers |
|---|---|---|---|
| [integration-starter/](integration-starter/) | — (shared engine + template) | TypeScript | The 22 build, operate and package tools, skills, display, `runA2App`, `registerHarnessProfile`, and the manager routes for the marketplace, import, connect and a build's checkpoints (`PackageApi`, install jobs from `--events`, `ConnectApi`, `CheckpointApi`); every plugin below uses it |
| [openclaw/](openclaw/) | [OpenClaw](https://docs.openclaw.ai) | TypeScript, `definePluginEntry`; `pnpm build` stages a self-contained installable `dist/` | An "Agent Apps" **manager tab** (browser-style tabs per app: embedded app view, launch/pause/delete, a per-app session side panel; a New + tab with a build form whose questions and requirements review show in the app's tab, a **Marketplace**, an **Import** and a **Connect** panel) + `/agent-app` chat command + `agent-app` CLI + the six skills; no agent tools (skills + CLIs are the agent surface); ships `openclaw.plugin.json` |
| [hermes/](hermes/) | [Hermes](https://github.com/NousResearch/hermes-agent) | **Python**, `plugin.yaml` + `register(ctx)`; `scripts/build.py` stages a self-contained `dist/` | The 22 tools via `ctx.register_tool(...)` (a Python port of the engine), the six skills, `/agent-app` + `hermes agent-app`, and an "Agent Apps" **dashboard tab** like OpenClaw's, build checkpoints included (also in hermes-webui) |
| [dsh/](dsh/) | deepseek-harness | TypeScript Cordis (peer deps `cordis`, `@deepseek-ai/dsh-tools`) | 19 tools via `ctx.tools.register(defineTool(...))`, each run by the engine's tool of the same name; an "Agent Apps" manager like OpenClaw's in a sidebar panel, build checkpoints included |
| [craftbot/](craftbot/) | [CraftBot](https://github.com/CraftOS-dev/CraftBot) | **Python**, `@action` decorator (`agent_core`) | 15 actions in the `agent_app` action set, the marketplace and import ones under CraftBot's own names |
| [claude-code/](claude-code/) | Claude Code | **MCP** (stdio JSON-RPC 2.0) | The 22 tools via a real MCP server; register with `claude mcp add` |
| [../.claude-plugin/](../.claude-plugin/) | Claude Code | Plugin marketplace manifest (no code) | The `/agent-app` launcher command ([../commands/](../commands/)) + the six [../skills/](../skills/), installable with `/plugin`. No build step, so it works from a clean checkout; add the MCP server above for the tool surface |

Each plugin builds against its harness's SDK in that harness's toolchain (the TypeScript ones declare it as a peer dependency; the Python ones load inside the harness). None uses a shell — record field values reach the CLI as literal arguments. Two binaries (framework spec 5.1): set `A2APP_CLI` for the `a2app` operate client and `AGENT_APP_CLI` for the `agent-app` build/evolve binary. Each tool names the binary that owns its verb, so a build verb never reaches the operate client and an app module named like a build verb is still operated with `a2app`; only a hand-typed passthrough command is routed by verb, from a table the starter's test holds to the CLI's own.

## When the CLI is missing, or the app asks for something else

The operate tools follow the app's `transports`: the CLI by default, the app's MCP server or
HTTP where the app asks for them first, and the first of the rest when the CLI is not
installed ([wire.ts](integration-starter/src/wire.ts)). They hold what the CLI would hold and
send it only to the app expected. A refusal is the app's answer: no tool tries another
transport because one said no. Build and package tools need the CLI, and say who installs it.

No plugin adds an app's MCP server to a harness on its own: that puts a credential in the
harness's settings, which is the person's to do. They create a token on the app's account page
(`/_a2app/account`), which shows the MCP address beside it. In Claude Code:

```jsonc
// .mcp.json, with MY_APP_TOKEN set in the environment: the token is in no file and no command line
{ "mcpServers": { "my-app": { "type": "http", "url": "<MCP address>",
  "headers": { "Authorization": "Bearer ${MY_APP_TOKEN}" } } } }
```

## Installing and importing apps

Every surface installs through the same CLI, so an app arrives in the same state whichever one the person used: `agent-app catalogue` (the marketplace), `agent-app inspect` (what a source is and what installing it would run, installing nothing), `agent-app install <id> | --from <zip | folder | github:… | git+…>` (one pipeline for every source), and `agent-app <dir> export` (the other direction) — the [packaging spec](../spec/v0_2/packaging.md). Nothing here re-implements that pipeline. A marketplace app is `catalogued` and owes nothing more; anything else is `untrusted` and owes a walk-verify by a separate agent, which the install result names under `next`. A source that is not an Agent App package (a CraftBot Living UI app, or foreign code) stops at `inspect` with the routes to take instead, convert or adopt, and those belong to the [importer skill](../skills/importer/SKILL.md).

- **A terminal, or any harness with no plugin:** the commands above; the `/agent-app` launcher and the skills route install, import, marketplace, adopt, convert and export requests to the importer skill.
- **Claude Code** ([claude-code/](claude-code/)): the MCP tools `agent_app_catalogue`, `agent_app_inspect`, `agent_app_install`, `agent_app_export` and `agent_app_list_apps`. `agent_app_install` returns the CLI's result, and its description tells the agent what `trust` means and to do what `next` lists. Every non-zero exit comes back as `isError`. The plugin's `/agent-app` command routes to the importer skill.
- **OpenClaw** ([openclaw/](openclaw/)): the Agent Apps tab's New + tab has a **Marketplace** panel (search, tag chips, a card per app with its preview, version, tags and whether it runs here, a small form for an app's customizable fields) and an **Import** panel (a zip upload, a folder path, or a git or GitHub URL: inspect first, then install). An install is a job the page polls, showing each step of `install --events` from acquire to serve, then the app opens in its tab; an error shows the CLI's message and a retry, and no client timeout is shorter than the CLI's own. A source that is not a package is handed to the agent, with the importer skill, in a new app's session.
- **Hermes** ([hermes/](hermes/)): the same 22 tools, and the same two panels in the dashboard tab and in hermes-webui, served by the plugin's own routes (`/catalogue`, `/inspect`, `/install`, `/upload`, `/import/agent`).
- **dsh** ([dsh/](dsh/)): the five package tools beside the others, and the same panels in the dsh manager.
- **CraftBot** ([craftbot/](craftbot/)): `agent_app_marketplace_list`, `agent_app_marketplace_install`, `agent_app_inspect` and `agent_app_import`, with CraftBot's own names and arguments, so its skills and agents keep working when it moves to this framework.
- **Pi** ([pi/](pi/)): the `/agent-app` prompt routes install, import and marketplace requests to the importer skill, and the agent runs the CLI with its bash tool.

## Connecting to an app on another machine

An Agent App someone else runs (a team's CRM on a public domain) is used by its address, never installed: `a2app <url> login` signs the agent in as the person who approves it in the app, and every `a2app <url> …` call then acts as them ([auth spec](../spec/v0_2/auth.md), [connect skill](../skills/connect/SKILL.md)). The manager tabs of Hermes, OpenClaw and dsh have a **Connect** panel for it: the app opens at once in a tab of its own on its approval page, the person signs in there and approves, the page hands the confirmation code back, and the tab becomes the app, signed in, which the agent then uses too. Where the tab cannot embed the app it says why, and links to the approval page in the browser instead. The routes are the shared engine's `ConnectApi` (in Hermes, its Python port), and `agent-app list` shows connected apps beside this machine's.

## Stopping a build for the person

A build stops for the person twice: for the builder's questions, and for their approval of Part A of
`reference/requirements.md` before anything is built. Both are checkpoints the builder opens with
`agent-app <dir> checkpoint ask|review`, then it ends its turn; the person's reply arrives as their next message.
Where the person sees a checkpoint is the harness's, decided once, at scaffold:

- **A build panel** — a build started from a manager's form scaffolds with `--checkpoints ui` (its kickoff
  prompt says so: `buildKickoffPrompt(body, { checkpoints: "ui" })`). The manager finds an open checkpoint on
  the app's row (`checkpoint`, from `agent-app list --json`) and shows it in the app's tab, ahead of the
  building spinner: the questions with their options, or Part A to read, edit, send back with changes, or
  approve. [`CheckpointApi`](integration-starter/src/checkpoint.ts) records the reply through the CLI
  (`GET /checkpoint`, `POST /checkpoint/answer`, `POST /checkpoint/approve`) and returns the text to post
  into the app's session as the person's message; the plugin posts it and shows the build as building
  again. A reply to a checkpoint the build has moved past is refused (409), never recorded against it.
- **Chat** — anything else. The CLI hands the builder each checkpoint as a message to send, and the
  builder records the reply itself. Harnesses with no plugin need nothing for this.

Approval is written by the CLI, not the agent: the dated line in `### Approval`, naming where it was given.

## Showing a launched app

`agent-app <dir> serve` returns the app's URL; getting a human in front of it is a
harness capability, not a lifecycle step, so it is resolved in a fixed order:

1. **The agent's own browser tool** — a harness that gave the model one (a built-in
   browser pane, a Chrome extension). Unreachable from a child process, so the
   agent passes `open --print-only` and opens the URL with its own tool.
2. **The harness plugin** — a plugin implementing `registerDisplay` embeds the app
   in its own UI. `registerA2AppPlugin` detects this and suppresses the CLI opener,
   so the user gets an embedded view rather than a stray browser window.
3. **`AGENT_APP_OPEN_CMD`** — whitespace-separated argv the CLI runs with the URL
   appended (`code --open-url`, `wslview`, a script). Never shell-parsed.
4. **The OS browser** — `start` / `open` / `xdg-open`, suppressed when `CI` or
   `SSH_CONNECTION` is set or Linux has no display (WSL excepted, it has an opener).
5. **The printed URL** — always, on every path above. This is the real floor: every
   harness renders a loopback URL as clickable text.

Only 3–5 are the CLI's; 1 and 2 belong to the caller. `"opened": false` is not an
error — the app is running and the URL is valid, which is what the caller asked.

## Taking work from an app

The other direction, and the same shape: an app puts work on its queue, and
getting an agent to pick it up is a harness capability, not a protocol step. It
resolves deepest-first (`agent-app <dir> bridge` reports which rung a machine
lands on, and `framework/cli/` documents the whole ladder):

1. **An inbound endpoint** — the harness already serves an HTTP route that starts
   a run. Deepest, and rare; most harnesses have no such API.
2. **A headless CLI** — `claude -p`, `codex exec`, `gemini -p`, `aider --message`.
   Universal, and the **default**: the framework ships profiles for these, so a
   machine with one installed needs no plugin and no configuration at all.
3. **A gateway** — a local process the framework starts and then posts to.
4. **Polling** — the harness cannot be triggered, so it runs
   `a2app <app> tasks next --wait 60000` in a loop of its own and takes work that
   way. Nothing needs to reach into it.
5. **Nothing** — bi-directional operation is not supported on that machine, and
   the CLI says so rather than starting a service that delivers nothing.

**A plugin's job here is one file.** If its harness offers rung 1 or 3 — an
endpoint, or a gateway it can start — or a headless CLI the framework has no
built-in profile for, the plugin writes that route into
`$A2APP_HOME/harnesses.json` (`~/.a2app/harnesses.json`) when it loads, and
every app on the machine can use it. An entry replaces a same-id built-in
outright, so a plugin also uses this to correct a headless invocation whose flags
have changed:

```jsonc
{ "version": 1, "harnesses": [
  { "id": "myharness", "routes": [
    { "mode": "inbound", "url": "http://127.0.0.1:7000/run",
      "health": "http://127.0.0.1:7000/up", "tokenEnv": "MYHARNESS_TOKEN" },
    { "mode": "headless", "command": "myharness", "args": ["run", "--prompt", "{prompt}"] }
  ] }
] }
```

Store the **name** of the variable holding a token, never the token — this file
is hand-edited and pasted around. List every route the harness offers in any
order; the ladder picks. A plugin whose harness already has a built-in profile
and nothing deeper can do nothing here; any other harness is invisible to the
bridge until its plugin registers it.

The file is the user's, so a plugin only ever **adds** its own profile, and only
when no profile with that id exists: it never overwrites an entry (a user's edit
survives), never touches another harness, never sets `default`, and never
rewrites a file it cannot parse. Which harness the bridge drives stays the
user's choice — `bridge start --harness <id>`, `A2APP_HARNESS`, or `"default"`.
[`registerHarnessProfile`](integration-starter/src/harness.ts) implements
exactly that. What the plugins here register:

| Plugin | Profile | Route |
|---|---|---|
| [claude-code/](claude-code/) | none: the framework's built-in `claude` | `claude --allowedTools "Bash(a2app:*)" -p {prompt}`, or over MCP `claude --mcp-config {mcpConfig} --allowedTools mcp__agent-app -p {prompt}`. Registering one under the same id would replace the built-in for good |
| [openclaw/](openclaw/) | `openclaw` | `openclaw agent exec {prompt}`: one embedded turn in the app's directory, alongside a running gateway |
| [dsh/](dsh/) | `dsh` | `dsh --profile headless {prompt}` |
| [hermes/](hermes/) | `hermes` | `hermes --cli chat -Q --query-file -`, the prompt on stdin: one single-query turn in the app's directory |
| [pi/](pi/) | `pi` | `pi -p {prompt}`, written by a Pi extension |

A run operates the app by the first of the app's `transports` its route can reach,
and the prompt is written for it. A route says what its harness can do: arguments per
transport (`argsFor`), its own MCP configuration format (`mcpConfig`), and `"prompt":
"json"` for a harness that reads no prose. A route with none of them is operated by the
CLI. The [CLI's README](../framework/cli/README.md#bridge-the-appagent-direction) has all
of it.

What a plugin must **not** do is start a bridge on a user's behalf. A bridge lets
an app start agent runs, which is a capability a person grants once, knowingly,
for an app they chose.
