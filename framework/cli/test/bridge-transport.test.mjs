/**
 * What a bridge run operates the app by (spec/v0_2/transports.md §4): the first
 * of the app's own order the run can reach, with a prompt written for it. Over
 * MCP the run is handed the app's endpoint and the task's own credential, in a
 * file that is gone when it ends; the credential is never an argument.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createA2App, createA2AppServer, MemoryBinding } from "@a2app/adapter-core";

const here = dirname(fileURLToPath(import.meta.url));
const AGENT_APP = resolve(here, "..", "dist", "agent-app.js");
const lib = (name) => import(pathToFileURL(resolve(here, "..", "dist", "lib", `${name}.js`)).href);
const { chooseTransport, renderPrompt } = await lib("bridge");
const { BUILT_IN_HARNESSES, loadHarnesses, routeTransports } = await lib("harness");
const ADMIN = "admin-token-bridge-transport";

const failures = [];
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) failures.push(`${label}\n    expected: ${w}\n    actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

/* ------------------------------------------------------------- choosing */

const base = "http://127.0.0.1:9";
const published = (transports) => ({ a2app: true, protocol: "0.2", transports, ...(transports.includes("mcp") ? { mcpUrl: "/api/_a2app/mcp/app" } : {}) });
const cliOnly = { mode: "headless", command: "x", args: ["{prompt}"] };
const withMcp = { ...cliOnly, argsFor: { mcp: ["--mcp", "{mcpConfig}", "{prompt}"] } };
const inbound = (transports) => ({ mode: "inbound", url: "http://127.0.0.1:9/run", ...(transports ? { transports } : {}) });
const pick = (route, identity, has = {}, declared) => chooseTransport(route, identity, declared, base, { credential: true, cli: true, ...has }).transport;

check("a route is operated by the CLI unless it says more", routeTransports(cliOnly), ["cli"]);
check("…and by MCP too when it says how", routeTransports(withMcp), ["cli", "mcp"]);
check("…and by HTTP, in the same way", routeTransports({ ...cliOnly, argsFor: { http: ["{prompt}"] } }), ["cli", "http"]);
check("…and by what it lists", routeTransports(inbound(["http"])), ["http"]);
check("the default order is CLI first", pick(withMcp, published(["cli", "mcp", "http"])), "cli");
check("the app's order decides", pick(withMcp, published(["mcp", "cli"])), "mcp");
check("no CLI: the next one it can reach", pick(withMcp, published(["cli", "mcp", "http"]), { cli: false }), "mcp");
check("a route that cannot use MCP skips it", pick(cliOnly, published(["mcp", "cli"])), "cli");
check("an app that issues no task credential is operated by CLI", pick(withMcp, published(["mcp", "cli"]), { credential: false }), "cli");
check("an app that serves no MCP is not reached by it", pick(withMcp, published(["cli", "http"]), { cli: false }), "cli");
check("a run reached over HTTP is believed about the CLI", chooseTransport(inbound(), published(["cli", "mcp", "http"]), undefined, base, { credential: true }).transport, "cli");
check("HTTP, where the route says so", pick(inbound(["cli", "http"]), published(["http", "cli"])), "http");
check("nothing in the app's order can be reached: what can be is used", pick(inbound(["http"]), published(["cli", "mcp"])), "http");
check("nothing at all can be reached", chooseTransport(cliOnly, published(["mcp"]), undefined, base, { credential: true, cli: false }), {
  transport: "cli",
  order: ["mcp"],
  mcpUrl: `${base}/api/_a2app/mcp/app`,
  reachable: false,
});
check("an app that publishes no order is read from its manifest", pick(inbound(["cli", "http"]), { a2app: true, protocol: "0.2" }, {}, ["http", "cli"]), "http");
check(
  "an MCP address on another origin is never used",
  chooseTransport(withMcp, { ...published(["mcp", "cli"]), mcpUrl: "//elsewhere.example/mcp" }, undefined, base, { credential: true, cli: true }),
  { transport: "cli", order: ["cli"], mcpUrl: null, reachable: true },
);

/* --------------------------------------------------------------- prompts */

const aTask = { id: "tsk_1", app: "app", event: null, status: "working", request: { capability: "summarize", payload: { note: "tasks complete" } } };
const ctx = { appRef: "/srv/app", appName: "App", appId: "app", closesOnExit: true, cwdIsApp: true, baseUrl: base };
const beforePayload = (prompt, text) => prompt.includes(text) && prompt.indexOf(text) < prompt.indexOf("--- a2app:payload:");

const cliPrompt = renderPrompt(aTask, ctx);
check("the CLI prompt is the one a context without a transport gets", cliPrompt.replace(/[0-9a-f]{12}/g, ""), renderPrompt(aTask, { ...ctx, transport: "cli" }).replace(/[0-9a-f]{12}/g, ""));
const mcpPrompt = renderPrompt(aTask, { ...ctx, transport: "mcp" });
ok("the MCP prompt names the server", beforePayload(mcpPrompt, "`agent-app`"));
ok("…and nothing about another, when it is the app's first", !mcpPrompt.includes("The app asks for"));
ok("…says which app it must be", beforePayload(mcpPrompt, "`whoami` must answer app id app"));
ok("…reports through the tasks tool", beforePayload(mcpPrompt, `tasks {"action":"complete","id":"tsk_1","status":"completed"`));
ok("…and never names the CLI", !/a2app \./.test(mcpPrompt) && !mcpPrompt.includes("a2app CLI"));
const httpPrompt = renderPrompt(aTask, { ...ctx, transport: "http" });
ok("the HTTP prompt names the app's address", beforePayload(httpPrompt, `POST ${base}/api/_a2app/tasks/tsk_1/complete`));
ok("…the app to name on each request", beforePayload(httpPrompt, "`X-A2App-App: app`"));
ok("…the variable that holds the credential, not the credential", beforePayload(httpPrompt, "A2APP_TOKEN"));
ok("…and never names the CLI", !/a2app \./.test(httpPrompt) && !httpPrompt.includes("a2app CLI"));
for (const [name, prompt] of Object.entries({ cli: cliPrompt, mcp: mcpPrompt, http: httpPrompt })) {
  ok(`a refusal is an answer (${name})`, beforePayload(prompt, "A refusal from the app is its answer"));
}
const big = { ...aTask, request: { capability: "summarize", payload: { blob: "x".repeat(40_000) } } };
ok("an oversized payload points at the same transport", renderPrompt(big, { ...ctx, transport: "mcp" }).includes(`\`tasks\` {"action":"get","id":"tsk_1"}`));

/* ---------------------------------------------------------- harnesses.json */

const home = mkdtempSync(join(tmpdir(), "a2app-bridge-transport-home-"));
const saveHarnesses = (routes, id = "fake") =>
  writeFileSync(join(home, "harnesses.json"), JSON.stringify({ version: 1, default: id, harnesses: [{ id, routes }] }));
const ownHome = process.env.A2APP_HOME;
process.env.A2APP_HOME = home;
const refusal = (route) => {
  saveHarnesses([route]);
  try {
    loadHarnesses();
    return null;
  } catch (e) {
    return String(e.message);
  }
};
check("a route with arguments for MCP is accepted", refusal(withMcp), null);
check("a route's transports are kept", (refusal(inbound(["cli", "http"])), loadHarnesses().profiles.find((p) => p.id === "fake").routes[0].transports), ["cli", "http"]);
ok("an unknown transport is refused", refusal(inbound(["grpc"]))?.includes("transports"));
ok("an empty list is refused", refusal(inbound([]))?.includes("transports"));
ok("arguments for an unknown transport are refused", refusal({ ...cliOnly, argsFor: { grpc: ["{prompt}"] } })?.includes("argsFor.grpc"));
ok("…and arguments that are not a list", refusal({ ...cliOnly, argsFor: { mcp: "{mcpConfig}" } })?.includes("argsFor.mcp"));
ok("those for MCP must say where the configuration goes", refusal({ ...cliOnly, argsFor: { mcp: ["{prompt}"] } })?.includes("{mcpConfig}"));
ok("…and where the prompt goes", refusal({ ...cliOnly, argsFor: { mcp: ["{mcpConfig}"] } })?.includes("{prompt}"));
check("…unless it is on stdin", refusal({ ...cliOnly, args: [], input: "stdin", argsFor: { mcp: ["{mcpConfig}"] } }), null);
ok("a route that names mcp gives arguments for it", refusal({ ...cliOnly, transports: ["cli", "mcp"] })?.includes("argsFor.mcp"));
ok("…not its plain ones, which runs by the CLI use too", refusal({ ...cliOnly, transports: ["cli", "mcp"], args: ["--mcp", "{mcpConfig}", "{prompt}"] })?.includes(".args"));
ok("…nor those for HTTP", refusal({ ...withMcp, argsFor: { ...withMcp.argsFor, http: ["--mcp", "{mcpConfig}", "{prompt}"] } })?.includes("argsFor.http"));
check("a route that names mcp with arguments for it is accepted", refusal({ ...withMcp, transports: ["cli", "mcp"] }), null);
if (ownHome === undefined) delete process.env.A2APP_HOME;
else process.env.A2APP_HOME = ownHome;

const claude = BUILT_IN_HARNESSES.find((h) => h.id === "claude").routes[0];
check("the built-in claude takes the app's MCP server", routeTransports(claude), ["cli", "mcp"]);
check("…and nothing after its variadic lists can be taken for an entry", claude.argsFor.mcp.slice(-2), ["-p", "{prompt}"]);

/* ------------------------------------------------- a real run, over a real app */

const port = await new Promise((done) => {
  const s = createNetServer();
  s.listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => done(port));
  });
});
const origin = `http://127.0.0.1:${port}`;
const app = createA2App(
  new MemoryBinding({
    appId: "bridge_mcp",
    appName: "Bridge MCP",
    authMode: "multi-user",
    entities: {
      notes: {
        module: "desk",
        ownedBy: "owner",
        fields: [
          { name: "title", type: "string", required: true },
          { name: "owner", type: "string", readOnly: true },
        ],
        seed: [],
      },
    },
  }),
  {
    modules: [{ name: "desk" }],
    allowedOrigins: [origin],
    transports: ["mcp", "cli", "http"],
    events: [{ type: "note.ask" }],
    capabilities: { summarize: { scopes: ["data:notes:read"] } },
    credentials: [{ token: ADMIN, credentialId: "cred_local", agentName: "local", principal: "owner", scopes: ["*"], admin: true }],
  },
);
const server = createA2AppServer(app);
await new Promise((r) => server.listen(port, "127.0.0.1", r));
const call = (method, path, headers = {}, body) => app.handle({ method, path, query: {}, headers: { host: `127.0.0.1:${port}`, ...headers }, body });

async function account(name, role) {
  const invite = (await call("POST", "/api/_a2app/invites", { "x-a2app-token": ADMIN }, { role })).json;
  const accepted = await call("POST", `/api/_a2app/invites/${invite.code}`, { origin }, { name, login: name.toLowerCase(), password: "a long enough password" });
  return { id: accepted.json.id, session: { origin, cookie: accepted.headers["set-cookie"].split(";")[0] } };
}
const alice = await account("Alice", "owner");
const bob = await account("Bob", "member");
await call("POST", "/api/collections/notes/records", alice.session, { title: "Alice's note" });
await call("POST", "/api/collections/notes/records", bob.session, { title: "Bob's note" });

const dir = mkdtempSync(join(tmpdir(), "a2app-bridge-transport-"));
writeFileSync(
  join(dir, "manifest.json"),
  JSON.stringify({ id: "bridge_mcp", name: "Bridge MCP", agentAppVersion: "0.1.0", adapterVersion: "0.1.0", authMode: "multi-user", modules: [{ name: "desk" }], transports: ["mcp", "cli", "http"], pipeline: { install: "", build: "", start: "", health: "/api/_a2app" }, port }),
);
writeFileSync(join(dir, ".agent-token"), ADMIN + "\n");
mkdirSync(join(dir, ".a2app"), { recursive: true });

// The harness does what one that speaks MCP would: reads the configuration it
// was given, calls the app's tools with it, and closes its own task.
const seenFile = join(dir, "harness-saw.json");
const harness = join(dir, "fake-mcp-harness.mjs");
writeFileSync(
  harness,
  `import { readFileSync, statSync, writeFileSync } from "node:fs";
const [file, prompt] = process.argv.slice(2);
const { url, type, headers } = JSON.parse(readFileSync(file, "utf8")).mcpServers["agent-app"];
let id = 0;
const tool = async (name, args = {}) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
  });
  const { result } = await res.json();
  return JSON.parse(result.content[0].text);
};
const task = prompt.match(/tasks \\{"action":"complete","id":"([^"]+)"/)[1];
const saw = {
  argv: process.argv.slice(2), file, type, url, mode: statSync(file).mode & 0o777,
  env: process.env.A2APP_TOKEN ?? null, only: process.env.A2APP_APP ?? null, bearer: headers.Authorization,
  whoami: await tool("whoami"), notes: await tool("list_records", { entity: "notes" }),
};
await tool("tasks", { action: "complete", id: task, status: "completed", result: { summary: "done over MCP" } });
writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(saw));
`,
);

function agentApp(...args) {
  return new Promise((done) => {
    const env = { ...process.env, A2APP_HOME: home };
    delete env.A2APP_TOKEN;
    delete env.A2APP_HARNESS;
    delete env.A2APP_APP;
    const child = spawn(process.execPath, [AGENT_APP, dir, "bridge", ...args], { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}
const queue = () => app.trigger({ type: "note.ask", payload: { note: "any" }, capability: "summarize", principal: bob.id }).taskId;
const taskOf = async (id) => (await call("GET", `/api/_a2app/tasks/${id}`, { "x-a2app-token": ADMIN })).json;

try {
  saveHarnesses([{ mode: "headless", command: process.execPath, args: ["-e", "process.exit(9)", "{prompt}"], argsFor: { mcp: [harness, "{mcpConfig}", "{prompt}"] } }]);
  const bridgeDir = join(home, "bridge");
  mkdirSync(bridgeDir, { recursive: true });
  const leftover = join(bridgeDir, "tsk_old-abc.mcp.json");
  writeFileSync(leftover, "{}");
  const longAgo = (Date.now() - 48 * 3_600_000) / 1000;
  utimesSync(leftover, longAgo, longAgo);
  const other = join(bridgeDir, "keep.txt");
  writeFileSync(other, "not the bridge's");
  utimesSync(other, longAgo, longAgo);

  const status = JSON.parse((await agentApp()).stdout);
  check("bridge says what a run would operate the app by", status.transport, "mcp");
  const id = queue();
  const dry = JSON.parse((await agentApp("start", "--dry-run", "--json")).stdout || "null");
  if (dry?.prompts) check("a dry run says so too", [dry.prompts[0]?.transport, dry.prompts[0]?.prompt.includes("`agent-app`")], ["mcp", true]);
  else failures.push("a dry run prints its prompts");

  const run = await agentApp("start", "--once");
  check("the bridge delivers the task over MCP", run.code, 0);
  ok("…and says which", run.stderr.includes("operated over MCP, as the app asks"));
  const saw = existsSync(seenFile) ? JSON.parse(readFileSync(seenFile, "utf8")) : {};
  check("the harness is given the app's own endpoint", [saw.type, saw.url], ["http", `${origin}/api/_a2app/mcp/bridge_mcp`]);
  check("…with the task's credential", saw.bearer, `Bearer ${saw.env}`);
  ok("…never the app's admin credential", saw.env?.startsWith("a2a_") && saw.env !== ADMIN);
  ok("…which is no argument of its", !JSON.stringify(saw.argv ?? []).includes(String(saw.env)));
  check("…and which it is told is for this app only", saw.only, "bridge_mcp");
  if (process.platform !== "win32") check("only this user can read the file", saw.mode, 0o600);
  check("it acts as the person who queued the task", [saw.whoami?.principal, saw.whoami?.scopes], [bob.id, ["data:notes:read"]]);
  check("…on the app it was told about", saw.whoami?.app?.id, "bridge_mcp");
  check("…seeing only what that person sees", (saw.notes?.items ?? []).map((n) => n.title), ["Bob's note"]);
  const closed = await taskOf(id);
  check("the harness's own answer stands", [closed.status, closed.result?.summary], ["completed", "done over MCP"]);
  ok("the file is gone when the run ends", saw.file && !existsSync(saw.file));
  ok("…and one left by a run that was killed goes with it", !existsSync(leftover));
  check("…and nothing else does", readdirSync(bridgeDir), ["keep.txt"]);
  check("its credential no longer works", (await call("GET", "/api/_a2app/whoami", { "x-a2app-token": saw.env })).json.code, "credential_revoked");

  // A harness that cannot be given an MCP server is told to use what it can.
  const printed = join(dir, "prompt.txt");
  const pinned = join(dir, "pinned.json");
  saveHarnesses([{ mode: "headless", command: process.execPath, args: ["-e", `const fs = require("fs"); fs.writeFileSync(${JSON.stringify(printed)}, process.argv[1]); fs.writeFileSync(${JSON.stringify(pinned)}, JSON.stringify([process.env.A2APP_APP, Boolean(process.env.A2APP_TOKEN)]))`, "{prompt}"] }]);
  queue();
  const plain = await agentApp("start", "--once");
  check("a harness without MCP is still run", plain.code, 0);
  ok("…with a prompt for the CLI", existsSync(printed) && readFileSync(printed, "utf8").includes("a2app . tasks complete"));
  ok("…that says to stay on it, though the app's screens name another", existsSync(printed) && readFileSync(printed, "utf8").includes("The app asks for MCP first; this run cannot use it"));
  ok("…and the log says the app asked for another", /asks for MCP first|no `a2app` on PATH/.test(plain.stderr));
  check("a run over the CLI is told which app its credential is for too", existsSync(pinned) && JSON.parse(readFileSync(pinned, "utf8")), ["bridge_mcp", true]);

  // A harness reached over HTTP chooses for itself: it gets the app's address,
  // its order and its MCP endpoint beside a prompt for one of them.
  let posted = null;
  const hook = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      posted = JSON.parse(body);
      res.writeHead(202).end();
    });
  });
  await new Promise((r) => hook.listen(0, "127.0.0.1", r));
  saveHarnesses([{ mode: "inbound", url: `http://127.0.0.1:${hook.address().port}/run`, transports: ["http", "mcp"] }]);
  queue();
  const handed = await agentApp("start", "--once");
  hook.close();
  check("an inbound harness is triggered", handed.code, 0);
  check("…with where the app is and the order it asks for", posted?.app, {
    id: "bridge_mcp",
    name: "Bridge MCP",
    ref: posted?.app?.ref,
    url: origin,
    transports: ["mcp", "cli", "http"],
    mcpUrl: `${origin}/api/_a2app/mcp/bridge_mcp`,
  });
  check("…and which the prompt is for", [posted?.transport, posted?.prompt.includes("`agent-app`")], ["mcp", true]);
  ok("…and the credential, in its own field only", posted?.credential?.token?.startsWith("a2a_") && !posted.prompt.includes(posted.credential.token));

  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  check("an app that is down says nothing about its transport", JSON.parse((await agentApp()).stdout).transport, null);
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

if (failures.length) {
  console.log(`bridge transports: ${failures.length} check(s) FAILED\n`);
  for (const f of failures) console.log(`  [FAIL] ${f}\n`);
  process.exit(1);
}
console.log("bridge transports: all checks passed");
