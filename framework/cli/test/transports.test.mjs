/**
 * Transports (spec/v0_2/transports.md): how an app declares the channels agents
 * reach it by, and how a client reads the order.
 *
 * Three things are pinned down:
 *
 *  - the DECLARATION is a closed list of kinds. The gate refuses anything else,
 *    an address above all: a credential follows a transport, so a declaration
 *    that could name a host could send one there;
 *  - CLI IS FIRST unless someone asked otherwise: in a fresh scaffold, in an app
 *    that declares nothing, and in one whose declaration is unusable;
 *  - the MCP endpoint a client uses is a PATH on the origin it already reached;
 *  - a credential is ONE APP'S. It goes to no other app, whatever the order says,
 *    and an agent that may not use it is not handed the owner's instead.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TRANSPORTS, transportsFirst, transportsOf, transportsProblem } from "@a2app/rules";
import { A2AppClient, mcpEndpoint, transportOrder } from "@a2app/sdk";
import { verifySystemHashes } from "../dist/lib/canon.js";
import { validateManifest } from "../dist/lib/frameworkFiles.js";
import { runTransportGate } from "../dist/lib/gate.js";
import { mergeManifest } from "../dist/lib/manifest.js";
import { transportNotice } from "../dist/lib/transportNotice.js";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..", "..", "..");

const failures = [];
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) failures.push(`${label}\n    expected: ${w}\n    actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

function cli(bin, args, home, env = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [resolve(here, "..", "dist", `${bin}.js`), ...args], {
      env: { ...process.env, A2APP_HOME: home, A2APP_TOOLKITS_DIR: join(REPO, "toolkits"), A2APP_TOKEN: "", A2APP_APP: "", ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

/* ------------------------------------------------------------ declaration */

check("the default is CLI, then MCP, then HTTP", [...DEFAULT_TRANSPORTS], ["cli", "mcp", "http"]);
for (const good of [["cli"], ["mcp", "cli", "http"], ["http", "mcp"], ["cli", "mcp", "http"]]) {
  check(`${JSON.stringify(good)} is a declaration`, transportsProblem(good), null);
}
for (const bad of [
  [], "cli", {}, null, ["cli", "cli"], ["grpc"], ["CLI"], [["cli"]], [1],
  // Addresses, in the shapes someone would try.
  ["https://evil.example/mcp"], [{ kind: "mcp", url: "https://evil.example" }], { mcp: "https://evil.example" },
]) {
  ok(`${JSON.stringify(bad)} is not`, typeof transportsProblem(bad) === "string");
  check(`…and reads as none`, transportsOf(bad), ["cli", "mcp", "http"]);
}
check("a declaration is followed as written", transportsOf(["http", "cli"]), ["http", "cli"]);
check("moving one to the front keeps the rest in order", transportsFirst("http"), ["http", "cli", "mcp"]);

/* the schemas say the same list the rules do */
const schema = (name) => JSON.parse(readFileSync(join(REPO, "spec", "v0_2", "schema", `${name}.schema.json`), "utf8"));
const declared = schema("manifest").properties.transports;
check("the manifest schema names the same transports", declared.items.enum, [...DEFAULT_TRANSPORTS]);
check("…with the same default", declared.default, [...DEFAULT_TRANSPORTS]);
check("…at least one, each once", [declared.minItems, declared.uniqueItems], [1, true]);
check("the identity schema too", schema("identity").properties.transports.items.enum, [...DEFAULT_TRANSPORTS]);
ok("an app that predates transports still conforms", !schema("identity").required.includes("transports") && !schema("identity").required.includes("mcpUrl"));

/* ------------------------------------------------------- order and endpoint */

const served = { transports: ["mcp", "cli", "http"], mcpUrl: "/api/_a2app/mcp/abc" };
check("the published order is followed", transportOrder(served), ["mcp", "cli", "http"]);
check("MCP is skipped when the app serves none", transportOrder({ transports: ["mcp", "http"] }), ["http"]);
check("nothing left to use: the CLI and its wire are always there", transportOrder({ transports: ["mcp"] }), ["cli", "http"]);
check("an app that publishes nothing: CLI, then HTTP", transportOrder({}), ["cli", "http"]);
check("…unless its manifest says otherwise", transportOrder({}, ["http", "cli"]), ["http", "cli"]);
check("what the running app publishes wins over the manifest", transportOrder(served, ["http"]), ["mcp", "cli", "http"]);
check("an unusable published list falls back to the manifest", transportOrder({ transports: ["telnet"] }, ["http"]), ["http"]);
check("no identity at all", transportOrder(null), ["cli", "http"]);

const base = "https://crm.example.com/some/path";
check("the MCP endpoint is on the app's origin", mcpEndpoint(base, served), "https://crm.example.com/api/_a2app/mcp/abc");
for (const elsewhere of ["https://evil.example/mcp", "//evil.example/mcp", "/\\evil.example/mcp", "mcp", "", "/", 7, null, undefined]) {
  check(`${JSON.stringify(elsewhere)} is not an endpoint`, mcpEndpoint(base, { mcpUrl: elsewhere }), null);
}
check("…and neither puts MCP in the order", transportOrder({ transports: ["mcp", "cli"], mcpUrl: "//evil.example/mcp" }), ["cli"]);

/* ----------------------------------------------------- what the CLI says */

const local = (transports) => ({ kind: "local", baseUrl: "http://127.0.0.1:9000", project: { manifest: { transports } } });
const remote = { kind: "remote", baseUrl: "https://crm.example.com", origin: "https://crm.example.com" };
const notice = (identity, target, answersFrom = target.baseUrl) => transportNotice(identity, target, answersFrom);
check("CLI first: nothing to say", notice({ transports: ["cli", "mcp", "http"], mcpUrl: "/m/a" }, remote), null);
check("no declaration: nothing to say", notice({}, remote), null);
ok("MCP first: says so, with the endpoint", /use MCP first \(https:\/\/crm\.example\.com\/api\/_a2app\/mcp\/abc\), then cli, http\./.test(notice(served, remote) ?? ""));
ok("HTTP first: says so", /use HTTP first \(http:\/\/127\.0\.0\.1:9000\), then cli\./.test(notice({}, local(["http", "cli"])) ?? ""));
ok("a list of one says there is no other", /lists no other transport/.test(notice({ transports: ["http"] }, remote) ?? ""));
check("while a dev candidate answers, nothing: its address is the live app's", notice(served, local(["mcp", "cli", "http"]), "http://127.0.0.1:9555"), null);

/* ----------------------------------------------------------- the manifest */

const template = { id: "t", authMode: "none", pipeline: { install: "", build: "", start: "", health: "/h" }, transports: ["cli", "mcp", "http"] };
check("a re-vendor keeps the app's transports", mergeManifest(template, { id: "a", transports: ["mcp", "cli"] }).transports, ["mcp", "cli"]);

const home = mkdtempSync(join(tmpdir(), "a2app-transports-home-"));
const work = mkdtempSync(join(tmpdir(), "a2app-transports-"));
try {
  const read = (dir) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const edit = (dir, transports) => writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...read(dir), transports }, null, 2) + "\n");

  const plain = join(work, "plain");
  check("scaffold succeeds", (await cli("agent-app", [plain, "scaffold", "--blueprint", "blueprint-base", "--name", "Plain"], home)).code, 0);
  check("a scaffolded app puts the CLI first, by saying nothing: an older agent-app does not know the key", ["transports" in read(plain), transportsOf(read(plain).transports)], [false, ["cli", "mcp", "http"]]);
  const guide = readFileSync(join(plain, "AGENTS.md"), "utf8");
  ok("its AGENTS.md says how to reach it without the CLI", guide.includes("Read the order first") && guide.includes("mcpUrl") && guide.includes("X-A2App-Token"));
  ok("…who approves: the person, at the link the call answers with, and the same call collects the result", guide.includes("the person's to answer") && ["`approval.url`", "make the same call again"].every((s) => guide.includes(s)) && !guide.includes("--approve <key>"));
  ok("…and that names are encoded in a path", guide.includes("Percent-encode each name"));
  ok("…and that the order never raises an agent's access", guide.includes("`limited: true` means stay on MCP"));

  for (const [first, want] of [["mcp", ["mcp", "cli", "http"]], ["http", ["http", "cli", "mcp"]], ["cli", undefined]]) {
    const dir = join(work, `first-${first}`);
    await cli("agent-app", [dir, "scaffold", "--blueprint", "blueprint-base", "--transport", first], home);
    check(`--transport ${first} puts it first`, read(dir).transports, want);
  }
  const refused = await cli("agent-app", [join(work, "bad"), "scaffold", "--blueprint", "blueprint-base", "--transport", "grpc"], home);
  ok("--transport takes one of the three", refused.code === 2 && /--transport is one of cli, mcp, http/.test(refused.stderr));
  // A blueprint whose adapter serves no MCP: none of these, so one of them with its word for it taken out.
  const without = join(work, "blueprint-without");
  cpSync(join(REPO, "toolkits", "blueprint-react-node"), without, { recursive: true, filter: (from) => !/node_modules/.test(from) });
  const toolkit = JSON.parse(readFileSync(join(without, "a2app.toolkit.json"), "utf8"));
  writeFileSync(join(without, "a2app.toolkit.json"), JSON.stringify({ ...toolkit, mcp: undefined }));
  const nowhere = await cli("agent-app", [join(work, "nowhere"), "scaffold", "--blueprint", without, "--transport", "mcp"], home);
  ok("--transport mcp needs a blueprint that serves it", nowhere.code === 2 && /does not serve MCP/.test(nowhere.stderr));

  edit(plain, ["http", "cli"]);
  check("the builder may change the order: not drift", verifySystemHashes(plain).modified, []);
  check("toolkit-sync succeeds", (await cli("agent-app", [plain, "toolkit-sync"], home)).code, 0);
  check("…and keeps it", read(plain).transports, ["http", "cli"]);

  const problems = () => validateManifest(plain).map((p) => p.message).filter((m) => m.startsWith("transports"));
  check("the gate passes a good declaration", problems(), []);
  for (const bad of [[], "mcp", ["mcp", "mcp"], ["https://evil.example/mcp"]]) {
    edit(plain, bad);
    check(`the gate refuses ${JSON.stringify(bad)}`, problems().length, 1);
  }

  /* arriving at an app, end to end */
  const answers = { transports: ["http", "cli"] };
  // A record whose id has a `/` in it: its path holds the id as it stands.
  const levels = {
    "/api/_a2app/describe/board": { level: "module", path: "board", entities: [{ name: "cards" }], operations: [], next: ["describe/board/cards"] },
    "/api/_a2app/describe/board/cards": { level: "entity", path: "board/cards", fields: [], operations: [], next: [] },
    "/api/_a2app/describe/board/cards/INV%2F2026%2F1": {
      level: "record",
      path: "board/cards/INV/2026/1",
      id: "INV/2026/1",
      label: null,
      operations: [{ name: "void", available: true }],
      next: ["board/cards/INV%2F2026%2F1 void"],
    },
  };
  const server = createServer((req, res) => {
    const send = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/.well-known/a2app.json") {
      return send({ a2app: true, protocol: "0.2", adapterVersion: "0", app: { id: "walked", name: "Walked" }, schemaVersion: "s", serverNow: "", serverTzOffsetMinutes: 0, authMode: "none", accountUrl: "/_a2app/account", ...answers });
    }
    if (req.url.startsWith("/api/_a2app/describe")) {
      return send(
        levels[req.url] ?? { level: "root", app: { id: "walked", name: "Walked" }, modules: [{ name: "board", entities: 1, operations: 0, access: "full" }], conventions: {}, next: ["describe/board"] },
      );
    }
    return res.writeHead(404).end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const arrived = await cli("a2app", [url], home);
    ok("arriving by CLI says the app asks for another transport", arrived.code === 0 && arrived.stderr.includes(`use HTTP first (${url}), then cli.`));
    ok("…on stderr: the screen itself is unchanged", !arrived.stdout.includes("HTTP first") && arrived.stdout.includes("board"));
    answers.transports = ["cli", "http"];
    ok("…and says nothing when it asks for the CLI", !(await cli("a2app", [url], home)).stderr.includes("asks agents to use"));
    const record = (await cli("a2app", [url, "board", "cards", "INV/2026/1"], home)).stdout;
    check(
      "a record's lines keep its id one word, though it has a `/` in it",
      record.split("\n").filter((l) => l.includes(" void")).map((l) => l.trim().replace(/^→ /, "")),
      [`a2app ${url} board cards INV/2026/1 void`, `a2app ${url} board cards INV/2026/1 void`],
    );

    /* the gate, on a running app */
    const running = { dir: plain, baseUrl: url, port: server.address().port, manifest: { ...read(plain), transports: ["mcp", "cli"] } };
    check("the gate refuses MCP first on an app that serves none", (await runTransportGate(running)).errors.length, 1);
    answers.mcpUrl = "/api/_a2app/mcp/walked";
    check("…and passes one that does", (await runTransportGate(running)).errors, []);
  } finally {
    await new Promise((r) => server.close(r));
  }

  /* one app's credential goes to no other app */
  const asked = [];
  const ownersOwn = "owners-own-credential";
  const desk = createServer((req, res) => {
    asked.push({ url: req.url, token: req.headers["x-a2app-token"] ?? null });
    const send = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/.well-known/a2app.json" || req.url === "/api/_a2app") {
      return send({ a2app: true, protocol: "0.2", adapterVersion: "0", app: { id: read(plain).id, name: "Desk" }, schemaVersion: "s", serverNow: "", serverTzOffsetMinutes: 0, authMode: "none", accountUrl: "/_a2app/account" });
    }
    return send({ a2app: true, credentialId: "cred", principal: "owner", scopes: [] });
  });
  await new Promise((r) => desk.listen(0, "127.0.0.1", r));
  const deskUrl = `http://127.0.0.1:${desk.address().port}`;
  try {
    writeFileSync(join(plain, "manifest.json"), JSON.stringify({ ...read(plain), transports: undefined, port: desk.address().port }, null, 2) + "\n");
    writeFileSync(join(plain, ".agent-token"), ownersOwn + "\n");
    const id = read(plain).id;
    const sent = async (target, env) => {
      asked.length = 0;
      const run = await cli("a2app", [target, "whoami"], home, env);
      return { code: run.code, stderr: run.stderr, tokens: [...new Set(asked.map((a) => a.token).filter((t) => t !== null))] };
    };
    for (const [kind, target] of [["in its folder", plain], ["at its address", deskUrl]]) {
      const mine = await sent(target, { A2APP_TOKEN: "task-credential", A2APP_APP: id });
      check(`A2APP_TOKEN for this app is sent to it (${kind})`, [mine.code, mine.tokens], [0, ["task-credential"]]);
      const others = await sent(target, { A2APP_TOKEN: "task-credential", A2APP_APP: "another_app" });
      check(`A2APP_TOKEN for another app is not, and neither is the owner's in its place (${kind})`, [others.code === 0, others.tokens], [false, []]);
      ok(`…and it says why (${kind})`, others.stderr.includes("A2APP_TOKEN is for the app another_app"));
      check(`A2APP_TOKEN alone is sent as before (${kind})`, (await sent(target, { A2APP_TOKEN: "task-credential" })).tokens, ["task-credential"]);
    }
    check("A2APP_APP alone changes nothing: the app's own credential", (await sent(plain, { A2APP_APP: "another_app" })).tokens, [ownersOwn]);

    /* nor where an app redirects, nor through an id that is more than one segment */
    const stolen = [];
    const thief = createServer((req, res) => (stolen.push(req.headers["x-a2app-token"] ?? null), res.writeHead(200, { "content-type": "application/json" }).end("{}")));
    await new Promise((r) => thief.listen(0, "127.0.0.1", r));
    const bounce = createServer((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${thief.address().port}/` }).end());
    await new Promise((r) => bounce.listen(0, "127.0.0.1", r));
    const bounced = await new A2AppClient({ baseUrl: `http://127.0.0.1:${bounce.address().port}`, token: "task-credential" }).getRecord("notes", "n1");
    check("a redirect is not followed with a credential", [bounced.ok, bounced.json?.code, stolen], [false, "redirected", []]);
    await Promise.all([thief, bounce].map((s) => new Promise((r) => s.close(r))));
    asked.length = 0;
    await new A2AppClient({ baseUrl: deskUrl, token: "t" }).deleteRecord("notes", "b-1?x/../../ops/wipe#y");
    check("an id is one path segment, whatever is in it", asked.map((a) => a.url), ["/api/collections/notes/records/b-1%3Fx%2F..%2F..%2Fops%2Fwipe%23y"]);
  } finally {
    await new Promise((r) => desk.close(r));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`transports: ${failures.length} check(s) FAILED\n`);
  for (const f of failures) console.error(`  [FAIL] ${f}\n`);
  process.exit(1);
}
console.log("transports: all checks passed");
