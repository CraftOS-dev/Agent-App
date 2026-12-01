#!/usr/bin/env node
/**
 * Starter conformance: the protocol behaviours every starter's adapter shares
 * with the reference (adapter-core), checked from outside against a running
 * starter on any stack, in either auth mode, with its admin credential.
 *
 *   node conformance/starter/run.mjs --base http://127.0.0.1:8091 --token <.agent-token>
 *
 * It relies only on HTTP and the starters' shared model: the `tasks` entity
 * (`title` required, at most 200 characters) in module `planning`, and the
 * operations `clear-done` (destructive), `count-tasks` and `request-triage
 * { task }`. It writes a few records and queues one task, so run it against a
 * scratch app. Behaviour across a restart (persisted tasks, events and
 * approvals) is not visible from here; each stack's own tests cover it.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";

const arg = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const base = (arg("base") ?? "").replace(/\/+$/, "");
const admin = arg("token");
if (!base || !admin) {
  console.error("usage: run.mjs --base <app URL> --token <admin credential>");
  process.exit(2);
}

const failures = [];
const skipped = [];
let passed = 0;
/** JSON with object keys sorted (RFC 8785 for these plain values): a server's
 *  key order is not behaviour, and it is the approval key's canonical form. */
const canonical = (v) =>
  v === null || typeof v !== "object"
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(canonical).join(",")}]`
      : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
const check = (label, got, want) => {
  const g = canonical(got);
  const w = canonical(want);
  if (g === w) passed += 1;
  else failures.push(`${label}\n    expected: ${w}\n    actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

async function call(method, path, { body, headers = {}, raw } = {}) {
  const h = { "content-type": "application/json", "x-a2app-token": admin, ...headers };
  const res = await fetch(base + path, { method, headers: h, ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { status: res.status, json };
}
const code = (r) => r.json?.code ?? null;

/** Status and code for a GET naming a foreign Host (fetch cannot set Host). */
const foreignHost = (path) =>
  new Promise((done) => {
    const u = new URL(base);
    const req = request({ host: u.hostname, port: u.port, path, headers: { host: "evil.example" } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        let c = null;
        try {
          c = JSON.parse(body).code ?? null;
        } catch {
          /* not JSON */
        }
        done([res.statusCode, c]);
      });
    });
    req.on("error", () => done([0, null]));
    req.end();
  });

const run = randomBytes(3).toString("hex");

/* -------------------------------------------------------- identity, Host */

const identity = (await call("GET", "/api/_a2app")).json;
const appId = identity?.app?.id;
check("identity: protocol 0.2", identity?.protocol, "0.2");
ok("identity publishes dataVersion", typeof identity?.dataVersion === "string");
for (const path of ["/", "/api/_a2app", "/_a2app/account", "/no-such-page"]) {
  check(`a foreign Host is refused on ${path}`, await foreignHost(path), [403, "forbidden_host"]);
}
const viewers = await call("GET", "/api/_a2app/viewers");
ok("the viewers count is served", viewers.status === 200 && typeof viewers.json?.viewers === "number" && typeof viewers.json?.ttlMs === "number");

/* -------------------------------------------------------- records: guard */

const created = await call("POST", "/api/collections/tasks/records", { body: { title: `Parity ${run}` } });
ok("a record is created", created.status < 300 && typeof created.json?.id === "string");
ok("…and dataVersion moves", (await call("GET", "/api/_a2app")).json?.dataVersion !== identity?.dataVersion);
check("a required field left out is missing_required", code(await call("POST", "/api/collections/tasks/records", { body: {} })), "missing_required");
check("…and blanked on update too", code(await call("PATCH", `/api/collections/tasks/records/${created.json?.id}`, { body: { title: "" } })), "missing_required");
check("text past its max is refused", (await call("POST", "/api/collections/tasks/records", { body: { title: "x".repeat(201) } })).status, 400);
check("an undeclared field is unknown_field", code(await call("POST", "/api/collections/tasks/records", { body: { title: "t", nope: 1 } })), "unknown_field");
check("a body that is not an object is refused", (await call("POST", "/api/collections/tasks/records", { raw: "[]" })).status, 400);

/* ---------------------------------------------------- records: idempotency */

const key = `idem-${run}`;
await call("POST", "/api/collections/tasks/records", { body: { title: `Idem ${run}` }, headers: { "idempotency-key": key } });
check("a repeated create is duplicate_request", code(await call("POST", "/api/collections/tasks/records", { body: { title: `Idem ${run}` }, headers: { "idempotency-key": key } })), "duplicate_request");
await call("PATCH", `/api/collections/tasks/records/${created.json?.id}`, { body: { title: `Patched ${run}` }, headers: { "idempotency-key": `${key}-p` } });
check("…and so is a repeated update", code(await call("PATCH", `/api/collections/tasks/records/${created.json?.id}`, { body: { title: `Patched ${run}` }, headers: { "idempotency-key": `${key}-p` } })), "duplicate_request");

/* ------------------------------------------------------- records: reading */

const badFilter = await call("GET", `/api/collections/tasks/records?filter=${encodeURIComponent("title ~~ 'x'")}`);
ok("a filter it cannot honour is invalid_filter, naming it", code(badFilter) === "invalid_filter" && typeof badFilter.json?.got === "string");
check("an escaped id is decoded, then not found", code(await call("GET", "/api/collections/tasks/records/no%20such")), "record_not_found");

/* ----------------------------------------------------------- operations */

check("an escaped operation name is decoded", (await call("POST", "/api/ops/count%2Dtasks", { body: {} })).status, 200);
check("a required parameter is enforced", (await call("POST", "/api/ops/request-triage", { body: {} })).status, 400);
check("an undeclared parameter is refused", (await call("POST", "/api/ops/request-triage", { body: { task: created.json?.id, extra: 1 } })).status, 400);
const asked = await call("POST", "/api/ops/clear-done", { body: {} });
check("a destructive operation asks for approval", [asked.status, code(asked)], [428, "approval_required"]);
if (asked.json?.previewOperation === undefined) {
  check("…with the reference's approval key (sha256 of the JCS call)", asked.json?.approvalKey, createHash("sha256").update(canonical({ operation: "clear-done", args: {} })).digest("hex"));
}
if (asked.json?.reason !== undefined) {
  check("…saying it is the first ask", asked.json.reason, "asked");
  const mint = await call("POST", "/api/_a2app/credentials", { body: { agentName: "another", scopes: ["*"] } });
  const other = { "x-a2app-token": mint.json?.token };
  const borrowed = await call("POST", "/api/ops/clear-done", { body: {}, headers: { ...other, "x-a2app-approval": asked.json.approvalKey } });
  check("a key works only for the credential that asked", [borrowed.status, borrowed.json?.reason], [428, "spent"]);
  const junk = await call("POST", "/api/ops/clear-done", { body: {}, headers: { "x-a2app-approval": "nope" } });
  check("a key that is not one is refused", [junk.status, junk.json?.reason], [428, "mismatch"]);
  check("…with one that works", (await call("POST", "/api/ops/clear-done", { body: {}, headers: { "x-a2app-approval": junk.json?.approvalKey } })).status, 200);
} else {
  console.log("note: this app's approvals carry no reason (spec/v0_2/approvals.md): its checks are skipped");
}
if (asked.json?.previewOperation !== undefined) {
  const done = async (title) => (await call("POST", "/api/collections/tasks/records", { body: { title, status: "done" } })).json?.id;
  const one = await done(`One ${run}`);
  const shown = (await call("POST", "/api/ops/clear-done", { body: {} })).json;
  ok("a preview shows what the call would do", JSON.stringify(shown?.preview ?? null).includes(one));
  await call("POST", "/api/collections/tasks/records", { body: { title: `Unrelated ${run}` } });
  const two = await done(`Two ${run}`);
  const changed = await call("POST", "/api/ops/clear-done", { body: {}, headers: { "x-a2app-approval": shown?.approvalKey } });
  check("when that changes, nothing runs", [changed.status, changed.json?.reason, (await call("GET", `/api/collections/tasks/records/${one}`)).status], [428, "changed", 200]);
  ok("…and the new list is shown", JSON.stringify(changed.json?.preview ?? null).includes(two));
  await call("POST", "/api/collections/tasks/records", { body: { title: `Unrelated too ${run}` } });
  check("an unrelated write does not end an approval", (await call("POST", "/api/ops/clear-done", { body: {}, headers: { "x-a2app-approval": changed.json?.approvalKey } })).status, 200);
  check("…which ran", (await call("GET", `/api/collections/tasks/records/${two}`)).status, 404);
} else {
  console.log("note: this app's clear-done names no preview: its checks are skipped");
}
const asking = await call("POST", "/api/ops/clear-done", { body: {} });
check("…which then runs it", (await call("POST", "/api/ops/clear-done", { body: {}, headers: { "x-a2app-approval": asking.json?.approvalKey } })).status, 200);
const opKey = `op-${run}`;
await call("POST", "/api/ops/count-tasks", { body: {}, headers: { "idempotency-key": opKey } });
check("a repeated operation is duplicate_request", code(await call("POST", "/api/ops/count-tasks", { body: {}, headers: { "idempotency-key": opKey } })), "duplicate_request");

/* --------------------------------------------------------------- describe */

const record = (await call("GET", `/api/_a2app/describe/planning/tasks/${created.json?.id}`)).json;
const triage = (record?.operations ?? []).find((o) => o.name === "request-triage");
check("a record's operations name the parameter that takes the record", triage?.targetParam, "task");

// What a module's `access` says is what the caller may do there: everything,
// nothing that changes anything, or something between.
const accessWith = async (scopes) => {
  const made = (await call("POST", "/api/_a2app/credentials", { body: { agentName: `access ${run}`, scopes, expiresIn: 600 } })).json;
  const root = (await call("GET", "/api/_a2app/describe", { headers: { "x-a2app-token": made?.token ?? "" } })).json;
  await call("DELETE", `/api/_a2app/credentials/${made?.credential?.credentialId}`);
  return (root?.modules ?? []).find((m) => m.name === "planning")?.access;
};
const reads = ["data:tasks:read"];
check("a module the caller has in full is full", await accessWith(["*"]), "full");
check("…one it only reads is read-only", await accessWith(reads), "read-only");
check("…and still is with a read-only operation", await accessWith([...reads, "op:count-tasks"]), "read-only");
check("…one whose records it writes, and no operation, is partial", await accessWith([...reads, "data:tasks:write"]), "partial");
check("…and so is one where an operation is all it may change", await accessWith([...reads, "op:request-triage"]), "partial");
check("…and the app's own credential has it in full", (await call("GET", "/api/_a2app/describe")).json?.modules?.find((m) => m.name === "planning")?.access, "full");

/* ------------------------------------------------------------ tasks, events */

const queued = (await call("POST", "/api/ops/request-triage", { body: { task: created.json?.id } })).json;
const taskId = queued?.queued ?? queued?.result?.queued;
const task = (await call("GET", `/api/_a2app/tasks/${taskId}`)).json;
check("a task names its app", task?.app, appId);
check("…and starts with no progress", task?.progress, { step: null, percent: 0 });
check("claiming as someone else is principal_mismatch", code(await call("POST", `/api/_a2app/tasks/${taskId}/claim`, { body: { agent: "someone-else" } })), "principal_mismatch");
await call("POST", `/api/_a2app/tasks/${taskId}/claim`, { body: {} });
await call("POST", `/api/_a2app/tasks/${taskId}/complete`, { body: { status: "completed", result: {} } });
check("a finished task cannot be canceled", code(await call("POST", `/api/_a2app/tasks/${taskId}/cancel`, { body: {} })), "task_not_claimable");
const events = (await call("GET", "/api/_a2app/events")).json?.events ?? [];
ok("events name their app", events.length > 0 && events.every((e) => e.app === appId));
const fromStart = (await call("GET", "/api/_a2app/events")).json;
const fromJunk = (await call("GET", "/api/_a2app/events?since=abc")).json;
check("a cursor that is not one reads from the beginning", [fromJunk?.events?.length, fromJunk?.nextCursor], [fromStart?.events?.length, fromStart?.nextCursor]);

/* ------------------------------------------------ transports: the app named */

const naming = (id, path = "/api/_a2app/whoami") => call("GET", path, { headers: { "x-a2app-app": id } });
if (Array.isArray(identity?.transports)) {
  const refused = await naming("someone-else");
  check("a call that names another app is refused", [refused.status, code(refused), refused.json?.expected, refused.json?.actual], [409, "app_mismatch", "someone-else", appId]);
  check("…one that names this app is answered", (await naming(appId)).status, 200);
  check("…and identity answers whatever is named", (await naming("someone-else", "/api/_a2app")).json?.app?.id, appId);
  // A credential that gives less than the owner's is told so, and the order is
  // not what it is told (spec/v0_2/transports.md §4).
  const narrow = (await call("POST", "/api/_a2app/credentials", { body: { agentName: `narrow ${run}`, scopes: ["data:tasks:read"], expiresIn: 600 } })).json;
  const as = { headers: { "x-a2app-token": narrow?.token ?? "" } };
  const said = async (opts) => (await call("GET", "/api/_a2app/describe", opts)).json?.conventions?.transports;
  check("a credential with less than the owner's is limited, and the owner's is not", [(await call("GET", "/api/_a2app/whoami", as)).json?.limited, (await call("GET", "/api/_a2app/whoami")).json?.limited], [true, false]);
  ok("…and is told to stay with it, not the order", typeof (await said(as)) === "string" && (await said(as)) !== (await said()));
  await call("DELETE", `/api/_a2app/credentials/${narrow?.credential?.credentialId}`);
} else {
  skipped.push("naming the app: it publishes no transports");
}

/* -------------------------------------------------------- transports: MCP */

if (typeof identity?.mcpUrl === "string") {
  const VERSION = "2026-07-28";
  let rpcId = 0;
  const mcp = async (method, params = {}, { headers = {}, url = identity.mcpUrl, token = admin } = {}) => {
    const res = await fetch(base + url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": method,
        ...(method === "tools/call" ? { "mcp-name": params.name } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": VERSION } } }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text };
  };
  const legacy = async (body, version = "2025-11-25", headers = {}) => {
    const res = await fetch(base + identity.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-protocol-version": version, authorization: `Bearer ${admin}`, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : null };
  };
  const tool = async (name, args = {}, opts) => {
    const r = await mcp("tools/call", { name, arguments: args }, opts);
    const result = r.json?.result;
    return { status: r.status, isError: result?.isError, answer: result ? JSON.parse(result.content[0].text) : null, json: r.json };
  };

  const tools = (await mcp("tools/list")).json?.result?.tools ?? [];
  check("MCP: the tools are the spec's, word for word", tools, JSON.parse(readFileSync(new URL("../../spec/v0_2/mcp-tools.json", import.meta.url), "utf8")));
  const found = (await mcp("server/discover")).json?.result;
  check("MCP: server/discover", [found?.resultType, found?.supportedVersions, found?.capabilities], ["complete", [VERSION, "2025-11-25", "2025-06-18", "2025-03-26"], { tools: {} }]);
  const hello = await legacy({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  check("MCP: a handshake client is answered at its version", hello.json?.result?.protocolVersion, "2025-06-18");
  const ready = await legacy({ jsonrpc: "2.0", method: "notifications/initialized" });
  check("MCP: a notification is accepted with no body", [ready.status, ready.text], [202, ""]);
  check("MCP: ping", (await legacy({ jsonrpc: "2.0", id: 7, method: "ping" })).json, { jsonrpc: "2.0", id: 7, result: {} });
  check("MCP: a body that is not JSON", [(await legacy("{")).status, (await legacy("{")).json?.error?.code], [400, -32700]);
  check("MCP: a batch is refused", (await legacy([{ jsonrpc: "2.0", id: 1, method: "ping" }])).json?.error?.code, -32600);
  const newer = await legacy({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "2099-01-01");
  check("MCP: a version it does not speak", [newer.status, newer.json?.error?.code], [400, -32022]);
  const forged = await mcp("tools/call", { name: "delete_record", arguments: { entity: "tasks", id: created.json?.id } }, { headers: { "mcp-name": "describe" } });
  check("MCP: a header that names another tool", [forged.status, forged.json?.error?.code], [400, -32020]);
  const missing = await mcp("resources/list");
  check("MCP: an unknown method", [missing.status, missing.json?.error?.code], [404, -32601]);
  check("MCP: an unknown tool", (await mcp("tools/call", { name: "nope" })).json?.error?.code, -32602);
  const got = await fetch(base + identity.mcpUrl, { method: "GET", headers: { "x-a2app-token": admin } });
  check("MCP: POST only", got.status, 405);

  const elsewhere = await mcp("tools/call", { name: "delete_record", arguments: { entity: "tasks", id: created.json?.id } }, { url: identity.mcpUrl.replace(/[^/]+$/, "someone-else") });
  check("MCP: an address for another app is refused", [elsewhere.status, elsewhere.json?.error?.data?.code], [409, "app_mismatch"]);
  check("MCP: …and did nothing", (await call("GET", `/api/collections/tasks/records/${created.json?.id}`)).status, 200);

  const stranger = await mcp("tools/list", {}, { token: "a2a_not_ours" });
  check("MCP: a credential it never issued is 401", [stranger.status, stranger.json?.code], [401, "credential_invalid"]);
  const foreign = await mcp("tools/list", {}, { headers: { origin: "http://evil.example" } });
  check("MCP: a page from elsewhere is refused", [foreign.status, foreign.json?.code], [403, "forbidden_origin"]);
  const bare = await tool("create_record", { entity: "tasks", fields: { title: "no" } }, { token: null });
  check("MCP: a write with no credential is refused", identity.authMode === "multi-user" ? [bare.status, bare.json?.code] : [bare.isError, bare.answer?.code], identity.authMode === "multi-user" ? [401, "agent_token_required"] : [true, "agent_token_required"]);
  const onHttp = await fetch(`${base}/api/collections/tasks/records`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${admin}` }, body: JSON.stringify({ title: "no" }) });
  ok("MCP: a bearer token is taken on its endpoint only", onHttp.status === 401);
  const me = (await tool("whoami")).answer;
  check("MCP: whoami says the order the app asks for", me?.transports, identity.transports);
  ok("MCP: …and so does the first describe", typeof (await tool("describe")).answer?.conventions?.transports === "string");
  check("MCP: whoami says the app and the caller", [me?.app?.id, me?.credentialId, me?.principal], [appId, "cred_local", "owner"]);

  check("MCP: describe is the answer HTTP gives", (await tool("describe", { path: "planning/tasks" })).answer, (await call("GET", "/api/_a2app/describe/planning/tasks")).json);
  check("MCP: describe takes a next move as written", (await tool("describe", { path: "describe/planning" })).answer?.level, "module");
  check("MCP: describe cannot be walked out of", (await tool("describe", { path: "../../ops/clear-done" })).answer?.code, "unknown_module");
  check("MCP: describe finds", (await tool("describe", { find: "triage" })).answer?.level, "find");
  const guarded = await tool("create_record", { entity: "tasks", fields: { title: "x".repeat(201), nope: 1 } });
  ok("MCP: the guard reports every violation", guarded.isError === true && guarded.answer?.violations?.length === 2);
  const typo = await tool("list_records", { entity: "tasks", perpage: 2 });
  check("MCP: an argument a tool does not take is refused", [typo.isError, typo.answer?.code], [true, "usage"]);
  const mcpKey = `mcp-${run}`;
  const added = await tool("create_record", { entity: "tasks", fields: { title: `MCP ${run}` }, idempotencyKey: mcpKey });
  check("MCP: create_record", [added.isError, added.answer?.title], [false, `MCP ${run}`]);
  const repeat = await tool("create_record", { entity: "tasks", fields: { title: `MCP ${run}` }, idempotencyKey: mcpKey });
  check("MCP: a replayed key is refused, naming the record", [repeat.answer?.code, repeat.answer?.id], ["duplicate_request", added.answer?.id]);
  check("MCP: …and over HTTP, where the key is the same key", code(await call("POST", "/api/collections/tasks/records", { body: { title: `MCP ${run}` }, headers: { "idempotency-key": mcpKey } })), "duplicate_request");
  check("MCP: get_record", (await tool("get_record", { entity: "tasks", id: added.answer?.id })).answer?.title, `MCP ${run}`);
  ok("MCP: list_records", ((await tool("list_records", { entity: "tasks", perPage: 1 })).answer?.items ?? []).length === 1);
  check("MCP: update_record", (await tool("update_record", { entity: "tasks", id: added.answer?.id, fields: { title: `MCP2 ${run}` } })).answer?.title, `MCP2 ${run}`);
  check("MCP: delete_record", (await tool("delete_record", { entity: "tasks", id: added.answer?.id })).isError, false);
  check("MCP: …is gone over HTTP", (await call("GET", `/api/collections/tasks/records/${added.answer?.id}`)).status, 404);

  check("MCP: …nor under an encoded name, which is another name", (await tool("query_operation", { operation: "clear%2Ddone" })).isError, true);
  // The same id with its first letter escaped is another id, and nobody's.
  const escaped = `%${created.json?.id.charCodeAt(0).toString(16).toUpperCase()}${created.json?.id.slice(1)}`;
  check("MCP: an id is what it says, not what it would decode to", (await tool("get_record", { entity: "tasks", id: escaped })).isError, true);
  check("MCP: query_operation refuses an operation that changes things", (await tool("query_operation", { operation: "clear-done" })).answer?.code, "not_read_only");
  const overHttp = (await call("POST", "/api/ops/clear-done", { body: {} })).json;
  const wants = await tool("run_operation", { operation: "clear-done" });
  check("MCP: a destructive operation asks, with HTTP's key", [wants.isError, wants.answer?.code, wants.answer?.approvalKey], [true, "approval_required", overHttp?.approvalKey]);
  const byHeader = await tool("run_operation", { operation: "clear-done" }, { headers: { "x-a2app-approval": wants.answer?.approvalKey } });
  check("MCP: an approval sent as a header is not one", byHeader.answer?.code, "approval_required");
  check("MCP: the approved call runs", (await tool("run_operation", { operation: "clear-done", approval: wants.answer?.approvalKey })).answer?.ok, true);
  const job = (await tool("run_operation", { operation: "request-triage", args: { task: created.json?.id } })).answer;
  const jobId = job?.queued ?? job?.result?.queued;
  check("MCP: tasks claim", (await tool("tasks", { action: "claim", id: jobId })).answer?.status, "working");
  check("MCP: tasks progress", (await tool("tasks", { action: "progress", id: jobId, step: "reading", percent: 40 })).answer?.progress, { step: "reading", percent: 40 });
  check("MCP: tasks complete", (await tool("tasks", { action: "complete", id: jobId, status: "completed", result: {} })).answer?.status, "completed");
  check("MCP: a task id that would leave its place does not", (await tool("tasks", { action: "get", id: `${jobId}/credential` })).answer?.code, "task_not_found");
} else {
  skipped.push("MCP: it publishes no mcpUrl");
}

/* -------------------------------------------------------------- report */

if (failures.length > 0) {
  console.log(`starter conformance against ${base}: ${failures.length} FAILED, ${passed} passed\n`);
  for (const f of failures) console.log(`  [FAIL] ${f}\n`);
  process.exit(1);
}
// Not "all": what an app does not serve was not checked, and the last line is
// the one that gets read.
if (skipped.length > 0) console.log(`starter conformance against ${base}: ${passed} checks passed, NOT CHECKED (spec/v0_2/transports.md): ${skipped.join("; ")}`);
else console.log(`starter conformance against ${base}: all ${passed} checks passed`);
