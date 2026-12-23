/**
 * Apps that bring code and data of their own, against a real PocketBase.
 *
 * test/e2e.mjs drives the starter. This drives what an app has that was not
 * built from it: a database another kit left behind, routes and route handlers
 * of its own, people who already sign in, events with limits, a language model
 * lent by the program that runs it. Two apps, scaffolded with the real CLI:
 *
 *   solo  single-user, started on a database made by the marketplace's kit
 *   team  multi-user, whose people are its own (`accounts` in operations.js)
 *
 *   POCKETBASE_BIN=/path/to/pocketbase node test/own-code.mjs
 *
 * Needs what test/e2e.mjs needs, and like it says so and exits 0 without a
 * binary. Nothing here uses the network. Standard library only.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const binary = process.env.POCKETBASE_BIN;
if (!binary) {
  console.log("pocketbase own code: skipped (set POCKETBASE_BIN to a PocketBase 0.39.7 binary to run it)");
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const AGENT_APP = resolve(here, "..", "..", "..", "framework", "cli", "dist", "agent-app.js");
if (!existsSync(AGENT_APP)) {
  console.error("pocketbase own code: build the CLI first (pnpm -r build)");
  process.exit(1);
}

const failures = [];
let passed = 0;
const sorted = (v) =>
  v === null || typeof v !== "object" ? v : Array.isArray(v) ? v.map(sorted) : Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
const check = (label, got, want) => {
  const g = JSON.stringify(sorted(got));
  const w = JSON.stringify(sorted(want));
  if (g === w) passed++;
  else failures.push(label);
  console.log(g === w ? `  ok   ${label}` : `  FAIL ${label}\n         expected: ${w}\n         actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

const EXE = process.platform === "win32" ? "pocketbase.exe" : "pocketbase";
const work = mkdtempSync(join(tmpdir(), "a2app-pb-own-"));
const apps = [];

try {
  await solo();
  await team();
} catch (err) {
  failures.push(`the run stopped: ${err && err.stack ? err.stack : err}`);
  console.log(`  FAIL ${failures.at(-1)}`);
} finally {
  for (const app of apps) await app.stop();
  rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

console.log(`\npocketbase own code: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}

/* ------------------------------------------------------------- single-user */

async function solo() {
  const model = await fakeModel();
  const app = await scaffold("solo", [], { CRAFTBOT_BRIDGE_URL: model.url, CRAFTBOT_BRIDGE_TOKEN: "bridge-token" });
  // One minted password in 64 starts with a dash. As a flag it left the app with no owner.
  writeFileSync(join(app.dir, ".superuser"), JSON.stringify({ email: "agent@a2app.local", password: "-hello-from-a-dash" }));
  const db = `${app.base}/api/collections`;

  app.declare([
    { name: "echo", description: "What the handler saw.", params: { word: { type: "string" }, n: { type: "integer" } } },
    { name: "returns", description: "Return a value.", readOnly: true, params: {} },
    { name: "stored", description: "Values as a record holds them.", readOnly: true, params: {} },
    { name: "stored-by-runner", description: "The same, from a runner.", readOnly: true, params: {} },
    { name: "refuse", description: "Refuse, one of several ways.", params: { how: { type: "string" } } },
    { name: "export", description: "Answer with a file.", params: {} },
    { name: "add", description: "Add a thing, or fail after it.", params: { name: { type: "string", required: true }, fail: { type: "boolean" } } },
    { name: "wipe-things", description: "Delete the things.", destructive: true, preview: "things-now", params: {} },
    { name: "things-now", description: "The things.", readOnly: true, params: {} },
    { name: "nudge", description: "Emit, held to its limits.", params: { note: { type: "string" } } },
    { name: "ask-model", description: "Ask the language model.", params: {} },
  ]);
  app.write("pb/pb_hooks/lib_own.js", `
    module.exports = {
      echo: (e, args, ctx) => e.json(200, {
        body: e.requestInfo().body, query: e.requestInfo().query, word: e.request.url.query().get("word"),
        agent: String(e.request.header.get("X-A2App-Agent") || ""), auth: e.auth ? e.auth.collection().name : null,
        superuser: e.hasSuperuserAuth(), args: args, as: ctx.agentName, caller: require(\`\${__hooks}/_a2app_impl.js\`).caller(e),
      }),
      returns: () => ({ returned: true }),
      values: () => {
        const rec = new Record(new Collection({ name: "loose", type: "base", fields: [{ name: "tags", type: "json" }, { name: "empty", type: "json" }, { name: "day", type: "date" }] }));
        rec.set("tags", ["a", { b: null }]);
        rec.set("day", "2026-01-02 03:04:05.000Z");
        return { tags: rec.get("tags"), empty: rec.get("empty"), day: rec.get("day"), all: rec.publicExport().tags, gone: undefined };
      },
      refuse: (e, args) => {
        if (args.how === "json") return e.json(409, { error: "Taken already.", field: "name" });
        if (args.how === "coded") return e.json(422, { code: "too_odd", message: "Too odd." });
        if (args.how === "throw") throw new BadRequestError("Not like this.");
        if (args.how === "missing") $app.findRecordById("things", "nothing-there");
        throw new Error("boom");
      },
      export: (e) => e.blob(200, "text/csv", "a,b\\n1,2\\n"),
      add: (e, args) => {
        const rec = new Record($app.findCollectionByNameOrId("things"));
        rec.set("name", args.name);
        $app.save(rec);
        if (args.fail) return e.json(500, { error: "failed after saving" });
        return e.json(201, { id: rec.id });
      },
      wipe: (e) => {
        const all = $app.findAllRecords("things");
        for (let i = 0; i < all.length; i++) $app.delete(all[i]);
        return e.json(200, { wiped: all.length, as: e.auth ? e.auth.collection().name : null, agent: String(e.request.header.get("X-A2App-Agent") || ""), cookie: String(e.request.header.get("Cookie") || ""), byAgent: require(\`\${__hooks}/_a2app_impl.js\`).caller(e).agent });
      },
      now: (e) => e.json(200, { things: $app.countRecords("things") }),
      nudge: (e, args, ctx, a2app) => e.json(200, a2app.trigger("nudged", args.note === undefined ? {} : { note: args.note }, "nudge")),
      model: (e) => {
        const ai = require(\`\${__hooks}/_a2app_ai.js\`);
        return e.json(200, { available: ai.available(), text: ai.ask("Say hi.", { system: "Be brief.", json: true }) });
      },
    };`);
  app.write("pb/pb_hooks/own.pb.js", `
    routerAdd("GET", "/api/things/report", (e) => e.json(200, { report: true, auth: e.auth ? e.auth.collection().name : null }));
    routerAdd("GET", "/api/things/who", (e) => e.json(200, { who: require(\`\${__hooks}/_a2app_impl.js\`).caller(e) }));
    onRecordCreateRequest((e) => {
      const who = require(\`\${__hooks}/_a2app_impl.js\`).caller(e);
      if (e.record.getString("name") === "people only" && who !== null && who.agent) throw new ForbiddenError("A person does this.");
      e.next();
    }, "things");
    routerAdd("POST", "/api/things/report", (e) => e.json(200, { reported: true }));
    routerAdd("POST", "/api/ops/things/clear", (e) => e.json(200, { cleared: true }));
    routerAdd("GET", "/api/things/bad", (e) => { throw new BadRequestError("No such report."); });
    routerAdd("GET", "/api/things/broken", (e) => { throw new Error("the report broke"); });
    routerAdd("GET", "/api/feed/{token}", (e) => e.json(200, { feed: e.request.pathValue("token") }));
    routerAdd("POST", "/api/hook/{channel}/{action}", (e) => e.json(200, { hooked: e.request.pathValue("action") }));
    routerAdd("GET", "/feed.txt", (e) => e.string(200, "outside /api"));
    onRecordAfterCreateSuccess((e) => {
      e.next();
      if (e.record.getString("name") === "wants help") require(\`\${__hooks}/_a2app_impl.js\`).trigger("thing.stuck", { thing: e.record.id }, "help");
    }, "things");`);
  app.operations(`
    const own = require(\`\${__hooks}/lib_own.js\`);
    Object.assign(module.exports, {
      events: module.exports.events.concat([
        { type: "nudged", payload: { note: { type: "string", required: true } }, cooldownSeconds: 2, perHour: 2 },
        { type: "thing.stuck" },
      ]),
      publicRoutes: ["/api/feed/{token}", "/api/hook/{channel}/{action}"],
      runners: Object.assign({}, module.exports.runners, { "stored-by-runner": own.values }),
      handlers: {
        echo: own.echo, returns: own.returns, stored: (e) => e.json(200, own.values()), refuse: own.refuse, export: own.export, add: own.add,
        "wipe-things": own.wipe, "things-now": own.now, nudge: own.nudge, "ask-model": own.model,
      },
      onTask: (task, a2app) => {
        const rec = new Record(a2app.app.findCollectionByNameOrId("moves"));
        rec.set("task", task.id);
        rec.set("status", task.status);
        a2app.app.save(rec);
        if (task.status === "working" && task.progress.step === "break onTask") throw new Error("onTask broke");
      },
    });`);
  app.write("pb/pb_migrations/1759622600_own.js", `
    migrate((app) => {
      const open = { listRule: "", viewRule: "", createRule: "", updateRule: "", deleteRule: "" };
      const make = (name, fields) => { const c = new Collection(Object.assign({ type: "base", name: name, fields: [{ type: "text", name: "name" }].concat(fields) }, open)); app.save(c); return c; };
      const things = make("things", []);
      const to = (name, more) => Object.assign({ type: "relation", name: name, collectionId: things.id, maxSelect: 1 }, more);
      make("notes", [to("thing", {})]);
      make("parts", [to("thing", { required: true, cascadeDelete: true })]);
      make("orders", [to("thing", { required: true })]);
      make("bundles", [to("things", { required: true, maxSelect: 9 })]);
      make("moves", [{ type: "text", name: "task" }, { type: "text", name: "status" }]);
    }, () => {});`);
  mkdirSync(join(app.dir, "pb", "pb_public", "assets"), { recursive: true });
  app.write("pb/pb_public/index.html", "<!doctype html><title>the View</title>");
  app.write("pb/pb_public/assets/app-1.js", "1;");

  app.oldDatabase(`
    make("_a2app_kv", [text("kind"), text("key"), json("value"), num("expires")], ["CREATE UNIQUE INDEX idx_a2app_kv_kind_key ON _a2app_kv (kind, key)"]);
    make("_a2app_tasks", [id, text("event"), text("status"), text("capability"), json("payload"), json("claim"), json("progress"), json("result"), text("reason"), json("ask"), text("dedup"), num("deliveries"), text("created_at"), text("updated_at"), num("updated_ms")],
      ["CREATE INDEX idx_a2app_tasks_status ON _a2app_tasks (status)", "CREATE INDEX idx_a2app_tasks_dedup ON _a2app_tasks (dedup)"]);
    make("_a2app_events", [id, num("seq"), text("type"), json("payload"), text("created_at")], ["CREATE UNIQUE INDEX idx_a2app_events_seq ON _a2app_events (seq)"]);
    make("_a2app_audit", [text("at"), text("credential")], []);
    const at = "2026-01-02T03:04:05.000Z";
    // Two with no dedup key: what stopped the first apps that were moved.
    row("_a2app_tasks", { id: "task_waiting", event: "evt_seven", status: "submitted", capability: "triage", payload: { task: "abc" }, dedup: "", deliveries: 1, created_at: at, updated_at: at, updated_ms: 1 });
    row("_a2app_tasks", { id: "task_done", event: "evt_seven", status: "completed", capability: "triage", payload: {}, result: { answer: 42 }, dedup: "", deliveries: 1, created_at: at, updated_at: at, updated_ms: 1 });
    row("_a2app_events", { id: "evt_seven", seq: 7, type: "task.needs_triage", payload: { task: "abc" }, created_at: at });
    const grant = (token, more, expires) => row("_a2app_kv", { kind: "grant", key: $security.sha256(token), expires: expires || 0, value: Object.assign({ credentialId: "cred_" + token, agentName: "an old agent", principal: "owner", principalCollection: null, scopes: ["data:tasks:read"], createdAt: at, expiresAt: null }, more) });
    grant("still_good", {});
    grant("long_gone", {}, 1000);
    grant("a_visitor", { principal: "visitor" });
    // What a start on this adapter left before it knew how to move them.
    app.db().newQuery("CREATE INDEX _a2app_tasks_status ON _a2app_tasks (status)").execute();
    app.db().newQuery("CREATE TABLE _a2app_grants (credential_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, body TEXT NOT NULL)").execute();`);

  console.log("building the View");
  {
    app.write("ui/package.json", JSON.stringify({ private: true, scripts: { build: "node make.mjs" } }));
    app.write("ui/make.mjs", `import { readFileSync, writeFileSync } from "node:fs"; writeFileSync("../pb/pb_public/index.html", "<title>" + readFileSync("src/title.txt", "utf8") + "</title>");`);
    const page = () => readFileSync(join(app.dir, "pb/pb_public/index.html"), "utf8");
    const build = () => { const r = spawnSync(process.execPath, ["pb-serve.mjs", "--build"], { cwd: app.dir, encoding: "utf8" }); return [r.status, /up to date/.test(r.stdout)]; };
    app.write("ui/src/title.txt", "one");
    check("it is compiled", [build(), page()], [[0, false], "<title>one</title>"]);
    check("…and not again while nothing it is made from changed", build(), [0, true]);
    app.write("ui/src/title.txt", "two");
    check("…but when something did", [build(), page()], [[0, false], "<title>two</title>"]);
    app.write("pb/pb_public/index.html", "<title>built from something else since</title>");
    check("…and when the page there is not the one it made", [build(), page()], [[0, false], "<title>two</title>"]);
    app.write("ui/make.mjs", "process.exit(3);");
    check("a build that fails says so, every time", [build(), build()], [[3, false], [3, false]]);
    app.write("pb/pb_public/index.html", "<!doctype html><title>the View</title>");
  }

  await app.start();

  console.log("a database made by the marketplace's kit");
  {
    const waiting = await app.http("GET", "/api/_a2app/tasks/task_waiting", { headers: app.agent });
    check("a task that was waiting still is", [waiting.json?.status, waiting.json?.request, waiting.json?.app], ["submitted", { capability: "triage", payload: { task: "abc" }, principal: null }, app.id]);
    check("a finished one kept its result", (await app.http("GET", "/api/_a2app/tasks/task_done", { headers: app.agent })).json?.result, { answer: 42 });
    const good = { "X-A2App-Token": "still_good" };
    const me = (await app.http("GET", "/api/_a2app/whoami", { headers: good })).json;
    check("a credential a person gave their agent still works, for what it was given", [me?.credentialId, me?.principal, me?.scopes], ["cred_still_good", "owner", ["data:tasks:read"]]);
    check("…and can be revoked", (await app.http("DELETE", "/api/_a2app/credentials/cred_still_good", { headers: app.own })).status, 200);
    check("…which ends it", (await app.http("GET", "/api/_a2app/whoami", { headers: good })).json?.code, "credential_revoked");
    check("an expired one is not brought back, nor a visitor's", [
      (await app.http("GET", "/api/_a2app/whoami", { headers: { "X-A2App-Token": "long_gone" } })).json?.code,
      (await app.http("GET", "/api/_a2app/whoami", { headers: { "X-A2App-Token": "a_visitor" } })).json?.code,
    ], ["credential_invalid", "credential_invalid"]);
    const log = (await app.http("GET", "/api/_a2app/events?since=6", { headers: app.agent })).json;
    ok("an event kept its place, so a client's cursor means what it did", JSON.stringify(log).includes("evt_seven") && !JSON.stringify((await app.http("GET", "/api/_a2app/events?since=7", { headers: app.agent })).json).includes("evt_seven"));
    ok("the old collections are not part of what the app publishes", !(await app.http("GET", "/api/_a2app/describe", { headers: app.agent })).text.includes("_kit_"));
    ok("the log says what was moved", /moved this app's agent state .*: 2 task\(s\), 1 event\(s\), 1 agent credential\(s\)/.test(app.log()));
    await app.restart();
    check("a second start moves nothing again", [app.log().includes("moved this app's"), (await app.http("GET", "/api/_a2app/whoami", { headers: good })).json?.code], [false, "credential_revoked"]);
    check("…and the queue is as it was", (await app.http("GET", "/api/_a2app/tasks/task_waiting", { headers: app.agent })).json?.status, "submitted");
  }

  console.log("what a delete does to the records that name it");
  {
    const make = async (collection, body) => (await app.http("POST", `/api/collections/${collection}/records`, { headers: app.agent, json: body })).json?.id;
    const drop = (id) => app.http("DELETE", `/api/collections/things/records/${id}`, { headers: app.agent });
    const read = async (collection, id) => (await app.http("GET", `/api/collections/${collection}/records/${id}`)).json;
    const loose = await make("things", { name: "loose" });
    const note = await make("notes", { thing: loose });
    const part = await make("parts", { thing: loose });
    check("optional and cascading references do not stop it", (await drop(loose)).status, 204);
    check("…the optional one is cleared, the cascading record is gone", [(await read("notes", note))?.thing, (await read("parts", part))?.status], ["", 404]);
    const held = await make("things", { name: "held" });
    const order = await make("orders", { name: "order", thing: held });
    const blocked = await drop(held);
    ok("a required one does, and names what is in the way", blocked.status === 409 && /1 .*|a record still references/.test(blocked.text) && blocked.text.includes("orders.thing"));
    await app.http("DELETE", `/api/collections/orders/records/${order}`, { headers: app.agent });
    check("…until it is gone", (await drop(held)).status, 204);
    const [one, two] = [await make("things", { name: "one" }), await make("things", { name: "two" })];
    const bundle = await make("bundles", { things: [one, two] });
    check("one of several is taken off the list", [(await drop(one)).status, (await read("bundles", bundle))?.things], [204, [two]]);
    check("…the last of them is not", (await drop(two)).status, 409);
    await app.http("DELETE", `/api/collections/bundles/records/${bundle}`, { headers: app.agent });
  }

  console.log("the app's own routes");
  {
    const nobody = await app.http("POST", "/api/ops/things/clear", { json: {} });
    check("a route under /api/ops that is no declared operation asks who is calling", [nobody.status, nobody.json?.code], [401, "agent_token_required"]);
    check("…and so does any other under /api", (await app.http("POST", "/api/things/report", { json: {} })).status, 401);
    check("a foreign page cannot call one", (await app.http("POST", "/api/things/report", { headers: { Origin: "http://evil.example" }, json: {} })).json?.code, "forbidden_origin");
    check("the View can", [(await app.http("POST", "/api/things/report", { headers: app.own, json: {} })).status, (await app.http("POST", "/api/ops/things/clear", { headers: app.own, json: {} })).json], [200, { cleared: true }]);
    check("the owner's own tools can, as the owner", (await app.http("GET", "/api/things/report", { headers: app.agent })).json, { report: true, auth: "_superusers" });
    const reader = await app.credential(["data:tasks:read"]);
    check("a credential for less than everything cannot", [(await app.http("GET", "/api/things/report", { headers: reader })).status, (await app.http("GET", "/api/things/report", { headers: reader })).json?.required], [403, "*"]);
    check("one for everything can", (await app.http("GET", "/api/things/report", { headers: await app.credential(["*"]) })).status, 200);
    const who = async (headers) => { const w = (await app.http("GET", "/api/things/who", { headers })).json?.who; return [w?.credentialId?.replace(/^cred_.*/, "cred_…"), w?.agentName, w?.principal, w?.agent]; };
    const named = { ...(await app.credential(["*"])), "X-A2App-Agent": "a helper" };
    check("a route can ask whether an agent or a person is calling", [(await who({ "Sec-Fetch-Site": "same-origin" })).slice(2), (await who(named)).slice(2), (await who(app.agent)).slice(2)], [["owner", false], ["owner", true], ["owner", true]]);
    const people = (headers) => app.http("POST", "/api/collections/things/records", { headers, json: { name: "people only" } });
    check("…and so can a record hook", [(await people(app.own)).status, (await people(named)).status, (await people(app.agent)).status], [200, 403, 403]);
    check("a route the app opened needs none", [(await app.http("GET", "/api/feed/abc")).json, (await app.http("POST", "/api/hook/mail/arrived", { headers: { Origin: "http://elsewhere.example" }, json: {} })).json], [{ feed: "abc" }, { hooked: "arrived" }]);
    check("…one beside it still does", (await app.http("POST", "/api/hook/mail", { json: {} })).status, 401);
    // PocketBase's own administration is behind its superuser's sign-in, not an
    // agent's credential, whatever that may do. Its routes are read from the
    // binary, so one that a later release adds is asked too.
    const names = new Set([...readFileSync(binary).toString("latin1").matchAll(/\/api\/([a-z0-9_-]{2,24})/g)].map((m) => m[1]));
    for (const name of ["collections", "settings", "sql", "logs", "backups", "crons"]) names.add(name);
    const full = await app.credential(["*"]);
    const opened = [];
    for (const name of names) {
      if (["health", "oauth2-redirect", "realtime"].includes(name)) continue;
      for (const [who, headers] of [["owner", app.agent], ["agent", full]]) {
        for (const method of ["GET", "POST"]) {
          const res = await app.http(method, `/api/${name}`, { headers, ...(method === "POST" ? { json: { query: "SELECT 1", name: "x" } } : {}) });
          // (A GET that no route takes answers with the View's page.)
          if (res.json !== null && ![401, 403, 404].includes(res.status)) opened.push(`${who} ${method} /api/${name}: ${res.status}`);
        }
      }
    }
    check(`no credential of ours opens PocketBase's own administration (${names.size} routes asked)`, opened, []);
    check("a route outside /api is untouched", (await app.http("GET", "/feed.txt")).text, "outside /api");
    const bad = await app.http("GET", "/api/things/bad", { headers: app.agent });
    check("what a route throws reaches its caller", [bad.status, bad.json?.message], [400, "No such report."]);
    check("one that breaks is an error", (await app.http("GET", "/api/things/broken", { headers: app.agent })).status >= 400, true);
    ok("…and the log says why", /\/api\/things\/broken failed: .*the report broke/.test(app.log()));
    check("the page is always checked for a newer one, its files are not", [
      (await app.http("GET", "/")).headers.get("cache-control"), (await app.http("GET", "/some/screen")).headers.get("cache-control"), (await app.http("GET", "/assets/app-1.js")).headers.get("cache-control") === "no-cache",
    ], ["no-cache", "no-cache", false]);
  }

  console.log("operations run by a route handler");
  {
    const run = (name, json, more = {}) => app.http("POST", `/api/ops/${name}`, { headers: { ...app.agent, ...more }, json });
    const echo = (await run("echo", { word: "hi", n: 3 }, { "X-A2App-Agent": "tester" })).json?.result;
    check("it reads its arguments where a route reads them", [echo?.body, echo?.query, echo?.args], [{ word: "hi", n: 3 }, { word: "hi", n: "3" }, { word: "hi", n: 3 }]);
    check("…and who is calling", [echo?.auth, echo?.superuser, echo?.agent], ["_superusers", true, "tester"]);
    check("…and whether that is an agent", [echo?.caller?.agent, echo?.caller?.agentName === echo?.as, (await app.http("POST", "/api/ops/echo", { headers: app.own, json: {} })).json?.result?.caller?.agent], [true, true, false]);
    check("the View's call has no account on this app", (await app.http("POST", "/api/ops/echo", { headers: app.own, json: { word: "x" } })).json?.result?.auth, null);
    check("what it returns is the result too", (await run("returns", {})).json?.result, { returned: true });
    const values = { tags: ["a", { b: null }], empty: null, day: "2026-01-02 03:04:05.000Z", all: ["a", { b: null }] };
    check("a record's JSON is JSON, and what is left out is null, as e.json writes them", (await run("stored", {})).json?.result, { ...values, gone: null });
    check("…from a runner too, where what is left out stays out", (await run("stored-by-runner", {})).json?.result, values);
    const refused = async (how) => { const r = await run("refuse", { how }); return [r.status, r.json?.code, r.json?.message]; };
    check("a refusal keeps its status and words", await refused("json"), [409, "conflict", "Taken already."]);
    check("…its own code", await refused("coded"), [422, "too_odd", "Too odd."]);
    check("…when thrown", await refused("throw"), [400, "rejected", "Not like this."]);
    check("…and what else it said", (await run("refuse", { how: "json" })).json?.field, "name");
    check("one that breaks is operation_failed", (await refused("boom")).slice(0, 2), [500, "operation_failed"]);
    check("arguments are guarded first", (await run("echo", { nope: 1 })).status, 400);
    check("a call with no credential does not run it", (await app.http("POST", "/api/ops/echo", { json: {} })).status, 401);

    const file = await run("export", {});
    check("a file reaches its caller as it is", [file.status, file.headers.get("content-type"), file.text], [200, "text/csv", "a,b\n1,2\n"]);
    check("…but not from inside a batch", (await run("export", { items: [{}, {}] })).json?.code, "usage");
    const tool = await app.http("POST", `/api/_a2app/mcp/${app.id}`, { headers: { ...app.agent, Accept: "application/json, text/event-stream" }, json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_operation", arguments: { operation: "export", args: {} } } } });
    ok("…and a tool call says it is a file", /answers with a file/.test(tool.text));
    const batch = (await run("echo", { items: [{ word: "a" }, { word: "b" }] })).json;
    check("each item of a batch sees its own arguments", batch?.results?.map((r) => [r.query.word, r.word]), [["a", "a"], ["b", "b"]]);

    const key = { "Idempotency-Key": "once" };
    check("a key lets it run once", [(await run("add", { name: "keyed" }, key)).status, (await run("add", { name: "keyed" }, key)).json?.code], [200, "duplicate_request"]);
    const retry = { "Idempotency-Key": "retry" };
    check("…and is given back when it fails", [(await run("add", { name: "half", fail: true }, retry)).status, (await run("add", { name: "whole" }, retry)).status], [500, 200]);

    const asker = await app.credential(["*"]);
    const asked = await app.http("POST", "/api/ops/wipe-things", { headers: { ...asker, "X-A2App-Agent": "asking agent" }, json: {} });
    check("an agent's destructive call waits for a person, who sees what it would do", asked.status, 428);
    const request = asked.json?.approval?.id;
    const shown = (await app.http("GET", `/api/_a2app/approvals/${request}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json;
    ok("…from the handler that previews it", JSON.stringify(shown).includes('"things":'));
    const done = await app.http("POST", `/api/_a2app/approvals/${request}`, { headers: { ...app.own, Cookie: "the=persons" }, json: { approve: true } });
    const ran = done.json?.approval?.result;
    check("approved, it runs as the agent's call: the owner's rights, the agent's name, nothing of the person's request", [done.json?.approval?.status, ran?.wiped > 0, ran?.as, ran?.agent, ran?.byAgent, ran?.cookie], ["done", true, "_superusers", "asking agent", true, ""]);
  }

  console.log("events with limits, and tasks that report back");
  {
    const nudge = (json) => app.http("POST", "/api/ops/nudge", { headers: app.own, json });
    const wrong = await nudge({});
    check("a payload that does not fit is refused", [wrong.status, wrong.json?.code], [400, "missing_required"]);
    const first = await nudge({ note: "a" });
    check("one that does is emitted", first.status, 200);
    const soon = await nudge({ note: "b" });
    check("again at once is too soon, and says when", [soon.status, soon.json?.code, soon.json?.retryAfterSeconds > 0 && soon.json?.retryAfterSeconds <= 2], [429, "rate_limited", true]);
    await new Promise((r) => setTimeout(r, 2100));
    check("after the cooldown it is not", (await nudge({ note: "c" })).status, 200);
    await new Promise((r) => setTimeout(r, 2100));
    const many = await nudge({ note: "d" });
    check("…until the hour's number is used", [many.json?.code, many.json?.retryAfterSeconds > 3000], ["rate_limited", true]);

    const id = first.json?.result?.taskId;
    const act = (action, json = {}) => app.http("POST", `/api/_a2app/tasks/${id}/${action}`, { headers: app.agent, json });
    const moves = async () => (await app.http("GET", `/api/collections/moves/records?filter=${encodeURIComponent(`task = "${id}"`)}`)).json?.items?.map((m) => m.status).sort();
    await act("claim");
    check("the app hears its task was taken", await moves(), ["working"]);
    check("…and a break in what it does about it does not undo the move", (await act("progress", { step: "break onTask", percent: 10 })).status, 200);
    check("…while what it wrote is rolled back", await moves(), ["working"]);
    ok("…and logged", /onTask in pb\/pb_hooks\/operations.js threw .*onTask broke/.test(app.log()));
    check("…and that it finished", [(await act("complete", { status: "completed", result: {} })).status, await moves()], [200, ["completed", "working"]]);

    await app.http("POST", "/api/collections/things/records", { headers: app.own, json: { name: "wants help" } });
    const queued = (await app.http("GET", "/api/_a2app/tasks", { headers: app.agent })).json?.tasks ?? [];
    check("a record hook queues work too", queued.filter((t) => t.request.capability === "help").map((t) => t.status), ["submitted"]);
  }

  console.log("a language model, and request limits");
  {
    const asked = (await app.http("POST", "/api/ops/ask-model", { headers: app.agent, json: {} })).json?.result;
    check("the program that runs the app answers", asked, { available: true, text: "hello from the model" });
    check("…asked as it expects, with the app's own token", model.seen, [{ authorization: "Bearer bridge-token", path: "/api/bridge/llm", body: { prompt: "Say hi.", system_message: "Be brief.", json_mode: true } }]);
    const su = JSON.parse(readFileSync(join(app.dir, ".superuser"), "utf8"));
    const signIn = (password) => app.http("POST", `${db}/_superusers/auth-with-password`, { json: { identity: su.email, password } });
    const token = (await signIn(su.password)).json?.token;
    check("the owner's password may start with a dash", [su.password[0], typeof token], ["-", "string"]);
    const settings = (await app.http("GET", "/api/settings", { headers: { Authorization: token } })).json;
    check("PocketBase's request limits are on", [settings?.rateLimits?.enabled, settings?.rateLimits?.rules?.length], [true, 3]);
    let last = 0;
    for (let i = 0; i < 40 && last !== 429; i++) last = (await signIn("wrong")).status;
    check("…and stop someone guessing a password", last, 429);
  }
  await app.stop();
  model.close();
}

/* ---------------------------------------- multi-user, with its own accounts */

async function team() {
  const app = await scaffold("team", ["--auth-mode", "multi-user"]);
  app.declare([
    { name: "mine", description: "Who the handler sees.", params: {} },
    { name: "close-card", description: "Close a card.", entity: "cards", appliesWhen: { field: "status", ne: "closed" }, params: { card: { type: "ref", entity: "cards", required: true } } },
    { name: "burn-cards", description: "Delete the caller's cards.", destructive: true, params: {} },
  ], ["cards"]);
  app.write("pb/pb_hooks/own.pb.js", `
    routerAdd("GET", "/api/team/me", (e) => e.json(200, { id: e.auth ? e.auth.id : null }));`);
  const accounts = `{
      collection: "users", signInUrl: "/login",
      person: (record) => ({ role: record.getString("role") === "admin" ? "owner" : "member", active: record.getString("status") === "active" }),
    }`;
  const own = (declared) => `
    Object.assign(module.exports, {
      ${declared}
      handlers: {
        mine: (e, _args, ctx) => e.json(200, { auth: e.auth.id, principal: ctx.principal, role: ctx.role, agent: String(e.request.header.get("X-A2App-Agent") || "") }),
        "close-card": (e) => e.json(200, { closed: e.requestInfo().body.card }),
        "burn-cards": (e, _args, ctx) => e.json(200, { burned: true, auth: e.auth.id, principal: ctx.principal }),
      },
    });`;
  app.oldDatabase(`
    const users = app.findCollectionByNameOrId("users");
    users.fields.add(new SelectField({ name: "role", values: ["admin", "member"], maxSelect: 1 }));
    users.fields.add(new SelectField({ name: "status", values: ["active", "pending"], maxSelect: 1 }));
    users.createRule = "";
    app.save(users);
    const person = (id, name, role, status) => { const r = new Record(users); r.id = id; r.set("name", name); r.setEmail(name + "@example.test"); r.setPassword("password-" + name); r.set("role", role); r.set("status", status); app.save(r); };
    person("adaaaaaaaaaaaaa", "ada", "admin", "active");
    person("bobbbbbbbbbbbbb", "bob", "member", "active");
    person("newwwwwwwwwwwww", "new", "member", "pending");
    const theirs = "@request.auth.id != '' && (owner = @request.auth.id || shared = true)";
    app.save(new Collection({ type: "base", name: "cards", listRule: theirs, viewRule: theirs, createRule: "@request.auth.id != ''", updateRule: theirs, deleteRule: theirs,
      fields: [{ type: "text", name: "title" }, { type: "text", name: "owner" }, { type: "bool", name: "shared" }, { type: "text", name: "status" }] }));
    row("cards", { id: "cardofadaaaaaaa", title: "Ada's secret", owner: "adaaaaaaaaaaaaa", shared: false, status: "closed" });
    row("cards", { id: "cardofbobbbbbbb", title: "Bob's card", owner: "bobbbbbbbbbbbbb", shared: false, status: "open" });
    make("_a2app_kv", [text("kind"), text("key"), json("value"), num("expires")], []);
    const grant = (token, principal) => row("_a2app_kv", { kind: "grant", key: $security.sha256(token), expires: 0, value: { credentialId: "cred_" + token, agentName: "an old agent", principal: principal, principalCollection: "users", scopes: ["*"], createdAt: "2026-01-02T03:04:05.000Z", expiresAt: null } });
    grant("bobs_agent", "bobbbbbbbbbbbbb");
    grant("someone_gone", "goneeeeeeeeeeee");`);

  console.log("an app whose people sign in on its own page");
  // Its accounts are not declared yet: the adapter must not take them over.
  app.operations(own(""));
  const stopped = await app.launchOnce();
  ok("people the adapter was not told about stop it, with what to do", !stopped.killed && /already has people .*Declare `accounts`/s.test(stopped.output));
  app.operations(own(`accounts: ${accounts},`));
  await app.start();
  {
    const signIn = async (name) => ({ Authorization: (await app.http("POST", "/api/collections/users/auth-with-password", { headers: app.own, json: { identity: `${name}@example.test`, password: `password-${name}` } })).json?.token });
    const [ada, bob, waiting] = [await signIn("ada"), await signIn("bob"), await signIn("new")];
    ok("they still sign in with their own passwords", ada.Authorization && bob.Authorization && waiting.Authorization);

    const identity = (await app.http("GET", "/api/_a2app")).json;
    check("identity says where", [identity?.authMode, identity?.accounts], ["multi-user", { collection: "users", signInUrl: "/login", tokenKey: "pocketbase_auth" }]);
    const stranger = await app.http("GET", "/api/_a2app/session", { headers: { "Sec-Fetch-Site": "same-origin" } });
    check("a stranger is sent there", [stranger.status, stranger.json?.code, stranger.json?.signInUrl], [401, "sign_in_required", "/login"]);
    const me = (await app.http("GET", "/api/_a2app/session", { headers: bob })).json;
    check("someone signed in is known by the app's own word", [me?.id, me?.name, me?.login, me?.role, me?.active], ["bobbbbbbbbbbbbb", "bob", "bob@example.test", "member", true]);
    check("…an admin there is an owner here", (await app.http("GET", "/api/_a2app/session", { headers: ada })).json?.role, "owner");
    const refusals = [];
    for (const [method, path, json] of [["POST", "/session", { login: "a", password: "b" }], ["POST", "/invites", { role: "member" }], ["PATCH", "/users/bobbbbbbbbbbbbb", { role: "owner" }]]) {
      refusals.push((await app.http(method, `/api/_a2app${path}`, { headers: { ...app.own, ...ada }, json })).json?.code);
    }
    check("the adapter signs nobody in, invites nobody and changes nobody", refusals, ["accounts_kept_by_app", "accounts_kept_by_app", "accounts_kept_by_app"]);

    const list = async (headers) => (await app.http("GET", "/api/collections/cards/records", { headers })).json?.items?.map((c) => c.title);
    check("the app's own rules decide what each sees", [await list(bob), await list(ada), await list({ "Sec-Fetch-Site": "same-origin" })], [["Bob's card"], ["Ada's secret"], []]);
    check("a program with nothing to show reads nothing", (await app.http("GET", "/api/collections/cards/records")).status, 401);
    check("someone can sign up from its page", (await app.http("POST", "/api/collections/users/records", { headers: app.own, json: { email: "eve@example.test", password: "password-eve", passwordConfirm: "password-eve", role: "member", status: "pending" } })).status, 200);
    check("…a program cannot, with nothing to show", (await app.http("POST", "/api/collections/users/records", { json: { email: "x@example.test", password: "password-x", passwordConfirm: "password-x" } })).status, 401);
    check("the app's own routes know them, and refuse a stranger", [(await app.http("GET", "/api/team/me", { headers: bob })).json, (await app.http("GET", "/api/team/me")).status], [{ id: "bobbbbbbbbbbbbb" }, 401]);

    const mine = await app.http("POST", "/api/ops/mine", { headers: bob, json: {} });
    check("an operation runs as them", mine.json?.result, { auth: "bobbbbbbbbbbbbb", principal: "bobbbbbbbbbbbbb", role: "member", agent: "" });
    const early = await app.http("POST", "/api/ops/mine", { headers: waiting, json: {} });
    check("…not for someone not let in yet", [early.status, early.json?.code], [403, "principal_inactive"]);

    const agent = { "X-A2App-Token": "bobs_agent" };
    check("the agent someone already had acts as them", (await app.http("POST", "/api/ops/mine", { headers: { ...agent, "X-A2App-Agent": "helper" }, json: {} })).json?.result, { auth: "bobbbbbbbbbbbbb", principal: "bobbbbbbbbbbbbb", role: "member", agent: "helper" });
    check("…and sees what they see", await list(agent), ["Bob's card"]);
    check("one whose person is gone does not", (await app.http("GET", "/api/_a2app/whoami", { headers: { "X-A2App-Token": "someone_gone" } })).status, 401);
    const secret = await app.http("GET", "/api/_a2app/describe/team/cards/cardofadaaaaaaa", { headers: agent });
    check("describe shows no record the app's rules hide", [secret.status, secret.text.includes("Ada's secret")], [404, false]);
    check("…and shows one they do not", (await app.http("GET", "/api/_a2app/describe/team/cards/cardofbobbbbbbb", { headers: agent })).status, 200);
    const hers = { "X-A2App-Token": (await app.http("POST", "/api/_a2app/credentials", { headers: { ...app.own, ...ada }, json: { agentName: "ada's agent", scopes: ["*"], expiresIn: 3600 } })).json?.token };
    const close = async (headers) => (await app.http("POST", "/api/ops/close-card", { headers, json: { card: "cardofadaaaaaaa" } })).json;
    check("whether an operation applies is not said of a record they cannot see", [(await close(hers))?.code, (await close(agent))?.code ?? "ran"], ["operation_blocked", "ran"]);

    const asked = await app.http("POST", "/api/ops/burn-cards", { headers: agent, json: {} });
    const request = asked.json?.approval?.id;
    check("a destructive call waits for the person it acts for", asked.status, 428);
    const decide = (headers) => app.http("POST", `/api/_a2app/approvals/${request}`, { headers: { ...app.own, ...headers }, json: { approve: true } });
    check("…not for someone who is not signed in", (await decide({})).status, 401);
    const done = await decide(bob);
    ok("…who approves it with the app's own sign-in, and it runs as them", done.status === 200 && JSON.stringify(done.json).includes('"auth":"bobbbbbbbbbbbbb"'));

    const started = (await app.http("POST", "/api/_a2app/auth/device", { json: { agentName: "new agent", scopes: ["*"] } })).json;
    const approved = await app.http("POST", `/api/_a2app/auth/device/${started?.userCode}`, { headers: { ...app.own, ...bob }, json: { approve: true } });
    const got = await app.http("POST", "/api/_a2app/auth/token", { json: { deviceCode: started?.deviceCode, confirmation: approved.json?.confirmation } });
    check("they give a new agent its own credential the same way", [got.status, got.json?.credential?.principal], [200, "bobbbbbbbbbbbbb"]);
    // The app's pages do this each time one opens; only signing in is held to 30 a minute.
    let refused = 0;
    for (let i = 0; i < 40; i++) if ((await app.http("POST", "/api/collections/users/auth-refresh", { headers: { ...app.own, ...bob } })).status !== 200) refused++;
    check("staying signed in does not count as signing in", refused, 0);
    ok("the account page is told how to find their sign-in", (await app.http("GET", "/_a2app/account")).text.includes("app.accounts.tokenKey"));
  }
  await app.stop();
}

/* ----------------------------------------------------------------- helpers */

/** Scaffold an app with the real CLI, and what a check needs to drive it. */
async function scaffold(name, args, extraEnv = {}) {
  const dir = join(work, name);
  const env = { ...process.env, A2APP_HOME: join(work, "home") };
  execFileSync(process.execPath, [AGENT_APP, dir, "scaffold", "--blueprint", "blueprint-pocketbase-react", ...args], { env, stdio: "pipe" });
  const exe = join(dir, "pb", EXE);
  copyFileSync(binary, exe);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const data = join(dir, "pb", "pb_data");
  const launch = { ...env, PORT: String(port), A2APP_DATA_DIR: data, ...extraEnv };
  for (const key of ["A2APP_HOST", "A2APP_PUBLIC_URL"]) delete launch[key];
  const starter = readFileSync(join(dir, "pb", "pb_hooks", "operations.js"), "utf8");
  let server = null;
  let log = "";

  const http = async (method, path, { headers = {}, json, timeoutMs = 8000 } = {}) => {
    try {
      const res = await fetch(path.startsWith("http") ? path : base + path, {
        method,
        headers: { ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
        body: json !== undefined ? JSON.stringify(json) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, headers: res.headers, json: parsed, text };
    } catch {
      return { status: 0, headers: new Headers(), json: null, text: "" };
    }
  };
  const run = (onExit) => {
    log = "";
    const child = spawn(process.execPath, ["pb-serve.mjs"], { cwd: dir, env: launch, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    if (onExit) child.on("close", onExit);
    return child;
  };
  const kill = (pid) => {
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
      else process.kill(-pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  };

  const app = {
    dir, base, http,
    id: JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).id,
    own: { Origin: base },
    agent: { "X-A2App-Token": readFileSync(join(dir, ".agent-token"), "utf8").trim() },
    log: () => log,
    write: (path, text) => writeFileSync(join(dir, path), text),
    /** Add operations (and the module \`team\` for \`entities\`) to what the app declares. */
    declare: (operations, entities) => {
      const file = join(dir, "operations.json");
      const declared = JSON.parse(readFileSync(file, "utf8"));
      const module = entities ? "team" : "planning";
      declared.operations.push(...operations.map((o) => ({ destructive: false, module, ...o })));
      writeFileSync(file, JSON.stringify(declared, null, 2));
      if (!entities) return;
      const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      manifest.modules.push({ name: "team", summary: "the team's cards", entities });
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    },
    /** The starter's operations.js with \`code\` after it. */
    operations: (code) => writeFileSync(join(dir, "pb", "pb_hooks", "operations.js"), `${starter}\n${code}\n`),
    /** Make the database the app is first started on, as another kit would have left it. */
    oldDatabase: (code) => {
      const old = join(work, `${name}-old`);
      mkdirSync(join(old, "migrations"), { recursive: true });
      mkdirSync(join(old, "hooks"), { recursive: true });
      writeFileSync(join(old, "migrations", "1700000000_old.js"), `migrate((app) => {
        const id = { name: "id", type: "text", primaryKey: true, required: true, system: true, min: 1, max: 64, pattern: "^[a-z0-9_]+$", autogeneratePattern: "[a-z0-9]{15}" };
        const text = (name) => ({ name: name, type: "text" });
        const json = (name) => ({ name: name, type: "json", maxSize: 1000000 });
        const num = (name) => ({ name: name, type: "number" });
        const make = (name, fields, indexes) => app.save(new Collection({ type: "base", name: name, listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null, fields: fields, indexes: indexes }));
        const row = (name, values) => { const r = new Record(app.findCollectionByNameOrId(name)); for (const k in values) r.set(k, values[k]); app.save(r); };
        ${code}
      }, () => {});`);
      execFileSync(exe, ["migrate", "up", "--dir", data, "--migrationsDir", join(old, "migrations"), "--hooksDir", join(old, "hooks")], { stdio: "pipe" });
    },
    credential: async (scopes) => ({ "X-A2App-Token": (await http("POST", "/api/_a2app/credentials", { headers: { Origin: base }, json: { agentName: "asking agent", scopes, expiresIn: 3600 } })).json?.token }),
    start: async () => {
      server = run();
      for (let i = 0; i < 120; i++) {
        if ((await http("GET", "/api/_a2app", { timeoutMs: 500 })).status === 200) return;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`${name} did not come up on ${base}:\n${log}`);
    },
    stop: async () => {
      if (!server) return;
      kill(server.pid);
      server = null;
      for (let i = 0; i < 40 && (await http("GET", "/api/_a2app", { timeoutMs: 250 })).status !== 0; i++) await new Promise((r) => setTimeout(r, 200));
    },
    restart: async () => {
      await app.stop();
      await app.start();
    },
    /** A start that must refuse: what it printed, and whether it had to be stopped.
     *  (PocketBase exits 0 when a migration fails, so the code says nothing.) */
    launchOnce: () => new Promise((done) => {
      let killed = false;
      const child = run(() => {
        clearTimeout(timer);
        done({ killed, output: log });
      });
      const timer = setTimeout(() => {
        killed = true;
        kill(child.pid);
      }, 15_000);
    }),
  };
  apps.push(app);
  return app;
}

/** The program that runs the app, as far as its language model goes. */
function fakeModel() {
  const seen = [];
  return new Promise((done) => {
    const server = createHttpServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ authorization: req.headers.authorization, path: req.url, body: JSON.parse(body) });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ content: "hello from the model" }));
      });
    });
    server.listen(0, "127.0.0.1", () => done({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() }));
  });
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}
