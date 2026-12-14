#!/usr/bin/env node
/**
 * Conformance from outside: the protocol behaviours every adapter shares with
 * the reference (adapter-core), checked over HTTP against a running app on any
 * stack, in either auth mode, with its admin credential.
 *
 *   node conformance/starter/run.mjs --base http://127.0.0.1:8091 --token <.agent-token>
 *
 * It needs nothing of the app but the protocol: it reads the app's describe and
 * works out what to check with, taking a starter's names (entity `tasks`,
 * operations `clear-done`, `count-tasks`, `request-triage`) where the app has
 * them. Its first line says what it took. Any of it can be named instead, and
 * `none` leaves its checks out:
 *
 *   --entity <name>            the entity to write
 *   --field <name>             the text field of it to write
 *   --fields <json>            values for its other fields, where a type does not
 *                              say enough (a string that must be an e-mail address:
 *                              "$n" in one is different in each record)
 *   --read-op <name>           a read-only operation that needs no arguments
 *   --record-op <name>         an operation of that entity that takes one record;
 *                              only called in ways the app must refuse
 *   --blocked-record <json>    fields that make a record of the entity one that an
 *                              operation does not apply to
 *   --queue-op <name>          an operation that queues a task: describe does not
 *                              say which does
 *   --queue-args <json>        its arguments, where describe does not say them;
 *                              "$record" stands for the record made here
 *   --destructive-op <name>    a destructive operation that needs no arguments.
 *                              IT IS RUN, several times
 *   --destructive-record <json>  fields that make a record of the entity one that
 *                              operation deletes
 *
 * IT WRITES. It leaves records behind, queues tasks, and issues a credential it
 * then revokes: run it against a scratch app, or a copy. It runs a destructive
 * operation only when one is named, or when the app is a starter (which loses
 * what is done, and nothing else).
 *
 * What an app does not have is not checked, and the last line says what that
 * was. Behaviour across a restart (persisted tasks, events and approvals) is not
 * visible from here; each stack's own tests cover it.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { request as requestTls } from "node:https";
import { arg, enc, escaped, filler, isStarter, jsonArg, namedOp, readModel, refusedByRule, requiredParams, subjects, targetOf, usage, withRecord } from "../subject.mjs";

const base = (arg("base") ?? "").replace(/\/+$/, "");
const admin = arg("token");
if (!base || !admin) usage("usage: run.mjs --base <app URL> --token <admin credential>  (what it checks with can be named: see the top of this file)");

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
/** What a check stands on: only a failure of it says anything. */
const must = (label, got, want) => {
  const before = passed;
  check(label, got, want);
  passed = before;
};
/** What was not checked, and why: never a pass, and never a failure. */
const skip = (what, why) => skipped.push(`${what}: ${why}`);

const parsed = (text) => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null; // not JSON
  }
};

async function call(method, path, { body, headers = {}, raw, token = admin } = {}) {
  const h = { "content-type": "application/json", ...(token ? { "x-a2app-token": token } : {}), ...headers };
  const res = await fetch(base + path, { method, headers: h, ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: parsed(await res.text()) };
}
const code = (r) => r.json?.code ?? null;

/** Status and code for a GET naming a foreign Host (fetch cannot set Host). */
const foreignHost = (path) =>
  new Promise((done) => {
    const u = new URL(base);
    const req = (u.protocol === "https:" ? requestTls : request)({ host: u.hostname, port: u.port, path, headers: { host: "evil.example" } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => done([res.statusCode, parsed(body)?.code ?? null]));
    });
    req.on("error", () => done([0, null]));
    req.end();
  });

const run = randomBytes(3).toString("hex");

const identity = (await call("GET", "/api/_a2app")).json;
const appId = identity?.app?.id;

/* -------------------------------------------------------- an MCP client */

const VERSION = "2026-07-28";
let rpcId = 0;
const mcp = async (method, params = {}, { headers = {}, url = identity?.mcpUrl, token = admin } = {}) => {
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
  return { status: res.status, json: parsed(text), text };
};
const legacy = async (body, version = "2025-11-25", headers = {}) => {
  const res = await fetch(base + identity.mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "mcp-protocol-version": version, authorization: `Bearer ${admin}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: parsed(text) };
};
const tool = async (name, args = {}, opts) => {
  const r = await mcp("tools/call", { name, arguments: args }, opts);
  const result = r.json?.result;
  return { status: r.status, isError: result?.isError, answer: parsed(result?.content?.[0]?.text), json: r.json };
};

/* ----------------------------------------------- what this app is checked with */

const model = await readModel((path) => call("GET", path));
failures.push(...model.problems);
// Held to what every starter has, over and above the protocol.
const starter = isStarter(model);

const given = jsonArg("fields", {});
const fill = filler({ model, run, given, send: (method, path, { body }) => call(method, path, { body }) });
// A starter's own entity, or none: that another will do is no excuse for it.
const candidates = subjects(model, { given }).filter((e) => !starter || arg("entity") !== undefined || e.name === "tasks");

/** A named operation that says it needs arguments cannot be called without. */
const withoutArguments = (op, flag) => (op && requiredParams(op).length > 0 ? usage(`--${flag} ${op.name}: it needs ${requiredParams(op).map(([n]) => n).join(", ")}`) : op);
/** …and one that asks for approval does not run when it is called. */
const runsAtOnce = (op, flag) => (op?.destructive ? usage(`--${flag} ${op.name}: it is destructive`) : op);

/**
 * A read-only operation that needs no arguments. A module's screen says neither
 * of the two, so the app is asked with an argument nothing declares: that is
 * refused whatever the operation, and only a read-only one gets as far as the
 * argument (with no credential where anyone may read, else through MCP's
 * query_operation), with no other complaint if it needs none.
 */
async function pickReadOp() {
  const flag = withoutArguments(runsAtOnce(namedOp(model, "read-op"), "read-op"), "read-op");
  if (flag !== undefined) return flag;
  const usual = model.operations.get("count-tasks");
  if (starter && usual && !usual.destructive) return usual;
  const strange = { [`undeclared-${run}`]: 1 };
  const anyoneReads = identity?.authMode === "none";
  const ask = async (op) =>
    anyoneReads
      ? (await call("POST", `/api/ops/${enc(op.name)}`, { body: strange, token: null })).json
      : typeof identity?.mcpUrl === "string"
        ? (await tool("query_operation", { operation: op.name, args: strange })).answer
        : null;
  // One that is known to change things must not get that far: where it does,
  // the ones that don't cannot be told from it, and none is run.
  const changes = [...model.operations.values()].find((o) => !o.destructive && o.readOnly === false);
  const refusal = changes ? await ask(changes) : null;
  if (refusal) {
    const want = anyoneReads ? "agent_token_required" : "not_read_only";
    must("an operation that changes things is refused a caller that may only read", refusal.code, want);
    if (refusal.code !== want) return null;
  }
  for (const op of [...model.operations.values()].sort((a, b) => Number(b.name === "count-tasks") - Number(a.name === "count-tasks"))) {
    if (op.destructive || op.readOnly === false || requiredParams(op).length > 0) continue;
    if (op.readOnly === undefined) {
      const asked = await ask(op);
      if (asked?.ok === true) must(`an undeclared parameter of ${op.name} is refused`, "it ran", "unknown_field");
      if (asked?.code !== "unknown_field" || (asked.violations ?? []).some((v) => v.code === "missing_required")) continue;
    }
    // It may still depend on something not here (an app behind it, a setting).
    if ((await call("POST", `/api/ops/${enc(op.name)}`, { body: {} })).status === 200) return op;
  }
  return null;
}

/** Never one nobody named: an app that does not ask first would run it. */
function pickDestructiveOp() {
  const flag = withoutArguments(namedOp(model, "destructive-op"), "destructive-op");
  if (flag === undefined) return starter ? model.operations.get("clear-done") : null;
  if (flag && !flag.destructive) usage(`--destructive-op ${flag.name}: it is not declared destructive`);
  return flag;
}

const readOp = await pickReadOp();
const destructiveOp = pickDestructiveOp();
const queueOp = runsAtOnce(namedOp(model, "queue-op"), "queue-op") ?? (arg("queue-op") === undefined ? (model.operations.get("request-triage") ?? null) : null);
const queueGiven = jsonArg("queue-args", {});
// Says no to a call that does not fit it, so never one that would do harm if it didn't.
const recordOpOf = (entity) => {
  const takesOne = (o) => o && o.entity === entity?.name && !o.destructive && targetOf(o, entity.name) !== null && requiredParams(o).length === 1;
  const flag = namedOp(model, "record-op");
  if (flag && entity && !takesOne(flag)) usage(`--record-op ${flag.name}: it is not an operation of ${entity.name} that takes one record and nothing else, and it must not be destructive`);
  return flag !== undefined ? flag : ([queueOp, ...model.operations.values()].find(takesOne) ?? null);
};
const destructiveRecord = jsonArg("destructive-record", starter && destructiveOp?.name === "clear-done" ? { status: "done" } : undefined);

/* -------------------------------------------------------- identity, Host */

check("identity: protocol 0.2", identity?.protocol, "0.2");
// Not the protocol's: the framework's own View uses it.
const tellsData = starter || identity?.dataVersion !== undefined;
if (tellsData) ok("identity publishes dataVersion", typeof identity?.dataVersion === "string");
else skip("dataVersion", "identity publishes none");
for (const path of ["/", "/api/_a2app", "/_a2app/account", "/no-such-page"]) {
  check(`a foreign Host is refused on ${path}`, await foreignHost(path), [403, "forbidden_host"]);
}
const viewers = await call("GET", "/api/_a2app/viewers");
if (starter || viewers.status !== 404) ok("the viewers count is served", viewers.status === 200 && typeof viewers.json?.viewers === "number" && typeof viewers.json?.ttlMs === "number");
else skip("the viewers count", "it serves none");

/* -------------------------------------------------------- records: guard */

// The first entity that takes a record made of its declared types. One that
// wants more than they say (an address that must be one) is not a failure of
// the app while another will do, and is named where it is not.
let subject = null;
let created = null;
let refused = null;
let wanted = candidates;
for (const e of candidates) {
  const body = await fill.record(e, "Parity");
  const before = (await call("GET", "/api/_a2app")).json?.dataVersion;
  const r = await call("POST", e.records, { body });
  if (r.status >= 300) {
    if (refusedByRule(r)) {
      refused ??= r;
      continue;
    }
    [refused, wanted] = [r, [e]];
    break;
  }
  [subject, created] = [e, r];
  ok("a record is created", typeof r.json?.id === "string");
  if (tellsData) ok("…and dataVersion moves", (await call("GET", "/api/_a2app")).json?.dataVersion !== before);
  break;
}
if (!subject && refused) {
  failures.push(`a record is created\n    expected: ${wanted.map((e) => e.name).join(" or ")} takes one made of its declared field types (--fields gives values they do not say)\n    actual:   ${refused.status} ${JSON.stringify(refused.json)?.slice(0, 300)}`);
}
for (const e of subject ? candidates.slice(0, candidates.indexOf(subject)) : []) skip(`records of ${e.name}`, "it refused one made of its declared field types (--fields)");

/** One record of the subject; `at` is where the record `r` answered is. */
const add = async (label, more = {}) => call("POST", subject.records, { body: { ...(await fill.record(subject, label)), ...more } });
const at = (r) => `${subject.records}/${enc(r.json?.id)}`;
/** The record the later checks look at: a destructive operation of an app
 *  nobody here knows may have taken it. */
const kept = async () => {
  if (!starter && subject && (await call("GET", at(created))).status === 404) created = await add("Parity");
  return created?.json?.id;
};
/** A name nothing declares. */
const nope = `nope_${run}`;
/** Text one longer than the field says it takes; a starter's title takes 200,
 *  though not every stack's describe says so. */
const tooLong = subject?.capped
  ? { [subject.capped]: "x".repeat(subject.fields[subject.capped].max + 1) }
  : starter && subject?.text === "title"
    ? { title: "x".repeat(201) }
    : null;
const recordOp = subject ? recordOpOf(subject) : null;

console.log(
  `checking with: ${subject ? `entity "${subject.name}" of module "${subject.module}" (${subject.text ? `text "${subject.text}"` : "no text field"})` : "no entity"}; ` +
    [["read-only", readOp], ["takes a record", recordOp], ["destructive", destructiveOp], ["queues a task", queueOp]].map(([what, op]) => `${what}: ${op ? `"${op.name}"` : "none"}`).join(", "),
);

if (subject) {
  if (subject.required) {
    check("a required field left out is missing_required", code(await call("POST", subject.records, { body: {} })), "missing_required");
    check("…and blanked on update too", code(await call("PATCH", at(created), { body: { [subject.required]: "" } })), "missing_required");
  } else skip("a required field, and a body that is not an object", `${subject.name} has no required field to write`);
  if (tooLong) check("text past its max is refused", (await add("t", tooLong)).status, 400);
  else skip("text past its max", `no text field of ${subject.name} has a max`);
  check("an undeclared field is unknown_field", code(await add("t", { [nope]: 1 })), "unknown_field");
  // Read as one with no fields, which is refused where a field is required.
  if (subject.required) check("a body that is not an object is refused", (await call("POST", subject.records, { raw: "[]" })).status, 400);

  /* -------------------------------------------------- records: idempotency */

  const key = `idem-${run}`;
  const once = await fill.record(subject, "Idem");
  await call("POST", subject.records, { body: once, headers: { "idempotency-key": key } });
  check("a repeated create is duplicate_request", code(await call("POST", subject.records, { body: once, headers: { "idempotency-key": key } })), "duplicate_request");
  const change = await fill.change(subject, "Patched");
  await call("PATCH", at(created), { body: change, headers: { "idempotency-key": `${key}-p` } });
  check("…and so is a repeated update", code(await call("PATCH", at(created), { body: change, headers: { "idempotency-key": `${key}-p` } })), "duplicate_request");

  /* ----------------------------------------------------- records: reading */

  const badFilter = await call("GET", `${subject.records}?filter=${enc(`${subject.text ?? "id"} ~~ 'x'`)}`);
  ok("a filter it cannot honour is invalid_filter, naming it", code(badFilter) === "invalid_filter" && typeof badFilter.json?.got === "string");
  check("an escaped id is decoded, then not found", code(await call("GET", `${subject.records}/no%20such`)), "record_not_found");
} else if (candidates.length === 0) {
  skip("records", arg("entity") === "none" ? "left out" : model.entities.size > 0 ? "no entity this credential can write" : "describe lists no entity");
}

/* ----------------------------------------------------------- operations */

if (readOp) check("an escaped operation name is decoded", (await call("POST", `/api/ops/${escaped(readOp.name)}`, { body: {} })).status, 200);
else skip("running an operation", "no read-only one that needs no arguments (--read-op)");
if (recordOp) {
  const target = targetOf(recordOp, subject.name);
  check("a required parameter is enforced", (await call("POST", `/api/ops/${enc(recordOp.name)}`, { body: {} })).status, 400);
  check("an undeclared parameter is refused", (await call("POST", `/api/ops/${enc(recordOp.name)}`, { body: { [target]: created.json?.id, extra: 1 } })).status, 400);
} else {
  skip("a required parameter", "no operation that takes one record of the entity (--record-op)");
  if (readOp) check("an undeclared parameter is refused", (await call("POST", `/api/ops/${enc(readOp.name)}`, { body: { [nope]: 1 } })).status, 400);
  else skip("an undeclared parameter", "no operation to call with one");
}

// What a record's screen says does not apply to it is refused however it is called.
// One that should have been refused runs, so never a destructive one, and only on
// a record made here.
const blockedOn = async () => {
  const fields = jsonArg("blocked-record", starter ? { status: "done" } : undefined);
  const made = fields ? await add("Blocked", fields) : created;
  const screen = (await call("GET", `${subject.screen}/${enc(made.json?.id)}`)).json;
  const row = (screen?.operations ?? []).find((o) => o.available === false && !o.destructive && typeof o.targetParam === "string" && requiredParams(model.operations.get(o.name)).length === 1);
  return row ? { row, id: made.json.id, args: { [row.targetParam]: made.json.id } } : null;
};
const blocked = subject ? await blockedOn() : null;
if (blocked) {
  const { row, id, args } = blocked;
  const path = `/api/ops/${enc(row.name)}`;
  const refused = await call("POST", path, { body: args });
  check("an operation that does not apply to its record is refused", [refused.status, code(refused), refused.json?.operation, refused.json?.record], [409, "operation_blocked", row.name, id]);
  ok("…with the reason the record's screen gives", String(refused.json?.message).includes(row.blocked));
  if (typeof identity?.mcpUrl === "string") {
    const overMcp = await tool("run_operation", { operation: row.name, args });
    check("…and over MCP", [overMcp.isError, overMcp.answer], [true, refused.json]);
  }
  // A reason says what the record holds.
  const unseeing = (await call("POST", "/api/_a2app/credentials", { body: { agentName: `unseeing ${run}`, scopes: [`op:${row.name}`], expiresIn: 600 } })).json;
  const told = await call("POST", path, { body: args, headers: { "x-a2app-token": unseeing?.token ?? "" } });
  check("…and not why, to a caller that cannot read it", [code(told), String(told.json?.message).includes(row.blocked)], ["operation_blocked", false]);
  await call("DELETE", `/api/_a2app/credentials/${enc(unseeing?.credential?.credentialId)}`);
} else {
  skip("an operation that does not apply", subject ? "no operation that takes one record is blocked on it (--blocked-record)" : "no record was made");
}

if (destructiveOp) {
  const op = `/api/ops/${enc(destructiveOp.name)}`;
  // An agent asks and a person decides (spec/v0_2/approvals.md). This runner
  // calls with the admin credential, the host's tools acting for the person, so
  // it mints an agent's to ask with and decides with its own.
  const minted = (await call("POST", "/api/_a2app/credentials", { body: { agentName: `asking agent ${run}`, scopes: ["*"], expiresIn: 3600 } })).json;
  const agentToken = minted?.token ?? "";
  const invoke = () => call("POST", op, { body: {}, token: agentToken });
  const decide = (id, approve) => call("POST", `/api/_a2app/approvals/${enc(id)}`, { body: { approve } });
  const asked = await invoke();
  const request = asked.json?.approval;
  const previews = asked.json?.previewOperation !== undefined;
  check("an agent's destructive call waits for a person", [asked.status, code(asked), request?.status], [428, "approval_required", "pending"]);
  ok("…with the link the person decides it at", typeof request?.url === "string" && request.url.endsWith(`#approval=${request.id}`));
  check("…and no key: nothing the agent holds approves it", asked.json?.approvalKey, undefined);
  if (destructiveOp.preview !== undefined) must("the preview describe names is the one the request carries", asked.json?.previewOperation, destructiveOp.preview);
  check("asking again finds the same request", (await invoke()).json?.approval?.id, request?.id);
  check("an agent cannot decide it", code(await call("POST", `/api/_a2app/approvals/${enc(request?.id)}`, { body: { approve: true }, token: agentToken })), "not_a_person");
  if (asked.status === 428 && previews && !starter) {
    // What a starter's says is checked below; any app's is its own operation's answer.
    const answer = (await call("POST", `/api/ops/${enc(asked.json?.previewOperation)}`, { body: {} })).json;
    if (asked.json?.previewOmitted === undefined) check("a preview is the answer of the operation it names", asked.json?.preview, answer?.result);
    else skip("a preview's answer", "it is cut to the budget");
  } else if (asked.status === 428 && !previews) {
    skip("previews", `${destructiveOp.name} names none (spec/v0_2/approvals.md)`);
  }
  check("a person declines", (await decide(request?.id, false)).json?.approval?.status, "declined");
  check("…and the agent is told so", code(await invoke()), "approval_declined");

  const none = previews ? (await invoke()).json : null;
  const first = previews && subject && destructiveRecord ? await add("One", destructiveRecord) : null;
  if (first && (starter || first.status < 300)) {
    const has = (r, id) => JSON.stringify(r?.preview ?? null).includes(typeof id === "string" ? JSON.stringify(id).slice(1, -1) : "no id");
    // A starter's preview lists ids; another app's need not, but it must move.
    const shows = (r, id, before) => has(r, id) || (!starter && canonical([r?.preview, r?.previewOmitted]) !== canonical([before?.preview, before?.previewOmitted]));
    const one = first.json?.id;
    // The request open since before that record was made no longer says what the call would do.
    const stale = await decide(none?.approval?.id, true);
    check("when what it would do changes, approving runs nothing", [stale.json?.approval?.status, (await call("GET", `${subject.records}/${enc(one)}`)).status], ["changed", 200]);
    const shown = (await invoke()).json;
    ok("…and asked again, it shows what it would do now", shows(shown, one, none));
    if (starter) await add("Unrelated");
    else skip("an unrelated write", `${destructiveOp.name} may take any record of ${subject.name}`);
    check("approved as it now is, it runs", (await decide(shown?.approval?.id, true)).json?.approval?.status, "done");
    check("…which ran", (await call("GET", `${subject.records}/${enc(one)}`)).status, 404);
    check("…and the agent collects the result", (await invoke()).status, 200);
  } else if (previews) {
    skip("what an approval covers", first ? `--destructive-record made no record (${first.status} ${code(first)})` : "name a record the operation deletes (--destructive-record)");
  }
  const asking = (await invoke()).json?.approval?.id;
  check("a person approves, which runs it", (await decide(asking, true)).json?.approval?.status, "done");
  check("…and the agent's same call collects the result", (await invoke()).status, 200);
  check("a person's own call runs without asking", (await call("POST", op, { body: {} })).status, 200);
  await call("DELETE", `/api/_a2app/credentials/${enc(minted?.credential?.credentialId)}`);
} else {
  const declared = [...model.operations.values()].filter((o) => o.destructive).map((o) => o.name);
  skip("approvals", declared.length > 0 ? `no destructive operation is named (--destructive-op runs one: ${declared.join(", ")})` : "it declares no destructive operation");
}
if (readOp) {
  const opKey = `op-${run}`;
  const again = () => call("POST", `/api/ops/${enc(readOp.name)}`, { body: {}, headers: { "idempotency-key": opKey } });
  await again();
  check("a repeated operation is duplicate_request", code(await again()), "duplicate_request");
}

/* --------------------------------------------------------------- describe */

if (subject) {
  const declared = Object.fromEntries(subject.operations.map((o) => [o.name, targetOf(o, subject.name)]).filter(([, t]) => t !== null));
  const shown = (await call("GET", `${subject.screen}/${enc(await kept())}`)).json;
  const named = Object.fromEntries((shown?.operations ?? []).filter((o) => typeof o.targetParam === "string").map((o) => [o.name, o.targetParam]));
  must("describe answers for a record", shown?.level, "record");
  if (starter || Object.keys(named).length > 0) check("a record's operations name the parameter that takes the record", named, declared);
  else skip("the parameter that takes a record", Object.keys(declared).length > 0 ? "a record's screen names none" : `no operation of ${subject.name} takes one`);
}

// What a module's `access` says is what the caller may do there: everything,
// nothing that changes anything, or something between.
if (subject) {
  const of = (root) => (root?.modules ?? []).find((m) => m.name === subject.module)?.access;
  const accessWith = async (scopes) => {
    const made = (await call("POST", "/api/_a2app/credentials", { body: { agentName: `access ${run}`, scopes, expiresIn: 600 } })).json;
    const root = (await call("GET", "/api/_a2app/describe", { headers: { "x-a2app-token": made?.token ?? "" } })).json;
    await call("DELETE", `/api/_a2app/credentials/${enc(made?.credential?.credentialId)}`);
    return of(root);
  };
  const reads = [`data:${subject.name}:read`];
  const here = (op) => op && op.module === subject.module;
  // A module of one entity and nothing else is had in full by writing it.
  const alone = [...model.entities.values()].filter((e) => e.module === subject.module).length === 1 && ![...model.operations.values()].some(here);
  check("a module the caller has in full is full", await accessWith(["*"]), "full");
  check("…one it only reads is read-only", await accessWith(reads), "read-only");
  if (here(readOp)) check("…and still is with a read-only operation", await accessWith([...reads, `op:${readOp.name}`]), "read-only");
  check("…one whose records it writes, and no operation, is partial", await accessWith([...reads, `data:${subject.name}:write`]), alone ? "full" : "partial");
  const changer = [queueOp, destructiveOp].find(here);
  if (changer) check("…and so is one where an operation is all it may change", await accessWith([...reads, `op:${changer.name}`]), "partial");
  check("…and the app's own credential has it in full", of((await call("GET", "/api/_a2app/describe")).json), "full");
}

/* ------------------------------------------------------------ tasks, events */

const queueArgs = async () => {
  const record = await kept();
  return { ...(await fill.args(queueOp, subject, record)), ...withRecord(queueGiven, record) };
};
// A starter's answer says which task it queued; any app's queue does.
const submitted = async () => ((await call("GET", "/api/_a2app/tasks?status=submitted")).json?.tasks ?? []).map((t) => t.id);
const queuedBy = async (send) => {
  const before = await submitted();
  const r = await send();
  const said = r?.queued ?? r?.result?.queued;
  return typeof said === "string" ? said : (await submitted()).find((id) => !before.includes(id));
};
if (queueOp) {
  const body = await queueArgs();
  const taskId = await queuedBy(async () => (await call("POST", `/api/ops/${enc(queueOp.name)}`, { body })).json);
  const task = (await call("GET", `/api/_a2app/tasks/${enc(taskId)}`)).json;
  check("a task names its app", task?.app, appId);
  check("…and starts with no progress", starter || !task?.id ? task?.progress : { step: task?.progress?.step ?? null, percent: task?.progress?.percent ?? 0 }, { step: null, percent: 0 });
  const other = await call("POST", `/api/_a2app/tasks/${enc(taskId)}/claim`, { body: { agent: "someone-else" } });
  // The protocol has no word for it: an app may also claim it for who asked.
  if (starter || other.status >= 300) check("claiming as someone else is principal_mismatch", code(other), "principal_mismatch");
  else check("claiming as someone else claims for who asked", other.json?.claim?.credentialId, "cred_local");
  await call("POST", `/api/_a2app/tasks/${enc(taskId)}/claim`, { body: {} });
  await call("POST", `/api/_a2app/tasks/${enc(taskId)}/complete`, { body: { status: "completed", result: {} } });
  check("a finished task cannot be canceled", code(await call("POST", `/api/_a2app/tasks/${enc(taskId)}/cancel`, { body: {} })), "task_not_claimable");
} else {
  skip("tasks", "no operation that queues one is named (--queue-op)");
}
const events = (await call("GET", "/api/_a2app/events")).json?.events ?? [];
if ((starter && queueOp) || events.length > 0) {
  ok("events name their app", events.length > 0 && events.every((e) => e.app === appId));
  const fromStart = (await call("GET", "/api/_a2app/events")).json;
  const junk = await call("GET", "/api/_a2app/events?since=abc");
  const fromJunk = junk.json;
  // Refusing it loses no event either.
  if (!starter && junk.status === 400) skip("a cursor that is not one", "it is refused");
  else check("a cursor that is not one reads from the beginning", [fromJunk?.events?.length, fromJunk?.nextCursor], [fromStart?.events?.length, fromStart?.nextCursor]);
} else {
  skip("events", "it has none");
}

/* ------------------------------------------------ transports: the app named */

const naming = (id, path = "/api/_a2app/whoami") => call("GET", path, { headers: { "x-a2app-app": id } });
if (Array.isArray(identity?.transports)) {
  const refused = await naming("someone-else");
  check("a call that names another app is refused", [refused.status, code(refused), refused.json?.expected, refused.json?.actual], [409, "app_mismatch", "someone-else", appId]);
  check("…one that names this app is answered", (await naming(appId)).status, 200);
  check("…and identity answers whatever is named", (await naming("someone-else", "/api/_a2app")).json?.app?.id, appId);
  // A credential that gives less than the owner's is told so, and the order is
  // not what it is told (spec/v0_2/transports.md §4).
  if (subject) {
    const narrow = (await call("POST", "/api/_a2app/credentials", { body: { agentName: `narrow ${run}`, scopes: [`data:${subject.name}:read`], expiresIn: 600 } })).json;
    const as = { headers: { "x-a2app-token": narrow?.token ?? "" } };
    const said = async (opts) => (await call("GET", "/api/_a2app/describe", opts)).json?.conventions?.transports;
    check("a credential with less than the owner's is limited, and the owner's is not", [(await call("GET", "/api/_a2app/whoami", as)).json?.limited, (await call("GET", "/api/_a2app/whoami")).json?.limited], [true, false]);
    ok("…and is told to stay with it, not the order", typeof (await said(as)) === "string" && (await said(as)) !== (await said()));
    await call("DELETE", `/api/_a2app/credentials/${enc(narrow?.credential?.credentialId)}`);
  }
} else {
  skip("naming the app", "it publishes no transports (spec/v0_2/transports.md)");
}

/* -------------------------------------------------------- transports: MCP */

if (typeof identity?.mcpUrl === "string") {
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
  const doomed = { entity: subject?.name ?? "none", id: (await kept()) ?? "none" };
  const forged = await mcp("tools/call", { name: "delete_record", arguments: doomed }, { headers: { "mcp-name": "describe" } });
  check("MCP: a header that names another tool", [forged.status, forged.json?.error?.code], [400, -32020]);
  const missing = await mcp("resources/list");
  check("MCP: an unknown method", [missing.status, missing.json?.error?.code], [404, -32601]);
  check("MCP: an unknown tool", (await mcp("tools/call", { name: "nope" })).json?.error?.code, -32602);
  const got = await fetch(base + identity.mcpUrl, { method: "GET", headers: { "x-a2app-token": admin } });
  check("MCP: POST only", got.status, 405);

  const elsewhere = await mcp("tools/call", { name: "delete_record", arguments: doomed }, { url: identity.mcpUrl.replace(/[^/]+$/, "someone-else") });
  check("MCP: an address for another app is refused", [elsewhere.status, elsewhere.json?.error?.data?.code], [409, "app_mismatch"]);
  if (subject) check("MCP: …and did nothing", (await call("GET", at(created))).status, 200);

  const stranger = await mcp("tools/list", {}, { token: "a2a_not_ours" });
  check("MCP: a credential it never issued is 401", [stranger.status, stranger.json?.code], [401, "credential_invalid"]);
  const foreign = await mcp("tools/list", {}, { headers: { origin: "http://evil.example" } });
  check("MCP: a page from elsewhere is refused", [foreign.status, foreign.json?.code], [403, "forbidden_origin"]);
  if (subject) {
    const fields = await fill.record(subject, "no");
    const bare = await tool("create_record", { entity: subject.name, fields }, { token: null });
    check("MCP: a write with no credential is refused", identity.authMode === "multi-user" ? [bare.status, bare.json?.code] : [bare.isError, bare.answer?.code], identity.authMode === "multi-user" ? [401, "agent_token_required"] : [true, "agent_token_required"]);
    const onHttp = await call("POST", subject.records, { body: fields, token: null, headers: { authorization: `Bearer ${admin}` } });
    ok("MCP: a bearer token is taken on its endpoint only", onHttp.status === 401);
  }
  const me = (await tool("whoami")).answer;
  check("MCP: whoami says the order the app asks for", me?.transports, identity.transports);
  ok("MCP: …and so does the first describe", typeof (await tool("describe")).answer?.conventions?.transports === "string");
  check("MCP: whoami says the app and the caller", [me?.app?.id, me?.credentialId, me?.principal], [appId, "cred_local", "owner"]);

  const module = subject?.module ?? model.modules[0] ?? "";
  const walk = subject ? `${enc(module)}/${enc(subject.name)}` : enc(module);
  check("MCP: describe is the answer HTTP gives", (await tool("describe", { path: walk })).answer, (await call("GET", `/api/_a2app/describe/${walk}`)).json);
  check("MCP: describe takes a next move as written", (await tool("describe", { path: `describe/${module}` })).answer?.level, "module");
  check("MCP: describe cannot be walked out of", (await tool("describe", { path: "../whoami" })).answer?.code, "unknown_module");
  check("MCP: describe finds", (await tool("describe", { find: (queueOp ?? subject ?? readOp)?.name ?? module })).answer?.level, "find");
  const typo = await tool("list_records", { entity: subject?.name ?? "none", perpage: 2 });
  check("MCP: an argument a tool does not take is refused", [typo.isError, typo.answer?.code], [true, "usage"]);

  if (subject) {
    const { name: entity, text } = subject;
    // Two things wrong with it, and nothing else.
    const guarded = await tool("create_record", { entity, fields: { ...(await fill.record(subject, "t")), ...(tooLong ?? (text ? { [text]: 5 } : { [`${nope}_too`]: 1 })), [nope]: 1 } });
    ok("MCP: the guard reports every violation", guarded.isError === true && guarded.answer?.violations?.length === 2);
    const mcpKey = `mcp-${run}`;
    const fields = await fill.record(subject, "MCP");
    /** What was written, in an answer: the text, or where there is none, which record. */
    const wrote = (r, like) => (text ? r.answer?.[text] : r.answer?.id) === (text ? like[text] : like.id);
    const added = await tool("create_record", { entity, fields, idempotencyKey: mcpKey });
    check("MCP: create_record", [added.isError, wrote(added, { ...fields, id: added.answer?.id ?? null })], [false, true]);
    const repeat = await tool("create_record", { entity, fields, idempotencyKey: mcpKey });
    check("MCP: a replayed key is refused, naming the record", [repeat.answer?.code, repeat.answer?.id], ["duplicate_request", added.answer?.id]);
    check("MCP: …and over HTTP, where the key is the same key", code(await call("POST", subject.records, { body: fields, headers: { "idempotency-key": mcpKey } })), "duplicate_request");
    const record = { entity, id: added.answer?.id };
    ok("MCP: get_record", wrote(await tool("get_record", record), { ...fields, id: record.id ?? null }));
    check("MCP: an id is what it says, not what it would decode to", (await tool("get_record", { ...record, id: escaped(String(record.id)) })).isError, true);
    ok("MCP: list_records", ((await tool("list_records", { entity, perPage: 1 })).answer?.items ?? []).length === 1);
    const change = await fill.change(subject, "MCP2");
    ok("MCP: update_record", wrote(await tool("update_record", { ...record, fields: change }), { ...change, id: record.id ?? null }));
    check("MCP: delete_record", (await tool("delete_record", record)).isError, false);
    check("MCP: …is gone over HTTP", (await call("GET", `${subject.records}/${enc(record.id)}`)).status, 404);
  } else {
    skip("MCP: records", "no record was made");
  }

  // One that changes things: with an argument nothing declares when it is not
  // the one that may be run, so that nothing it is refused by runs it.
  const changer = destructiveOp ?? [queueOp, ...model.operations.values()].find((o) => o && !o.destructive && o.readOnly === false);
  if (changer) {
    const args = changer === destructiveOp ? {} : { [nope]: 1 };
    check("MCP: …nor under an encoded name, which is another name", (await tool("query_operation", { operation: escaped(changer.name), args })).isError, true);
    check("MCP: query_operation refuses an operation that changes things", (await tool("query_operation", { operation: changer.name, args })).answer?.code, "not_read_only");
  } else {
    skip("MCP: query_operation", "no operation that describe says changes things");
  }
  if (destructiveOp) {
    const operation = destructiveOp.name;
    const minted = (await call("POST", "/api/_a2app/credentials", { body: { agentName: `mcp agent ${run}`, scopes: ["*"], expiresIn: 3600 } })).json;
    const asAgent = { token: minted?.token ?? "" };
    const wants = await tool("run_operation", { operation }, asAgent);
    check("MCP: a destructive operation waits for a person, with the link", [wants.isError, wants.answer?.code, typeof wants.answer?.approval?.url], [true, "approval_required", "string"]);
    check("MCP: …the request HTTP sees", (await call("GET", `/api/_a2app/approvals/${enc(wants.answer?.approval?.id)}`, { token: minted?.token })).json?.approval?.status, "pending");
    await call("POST", `/api/_a2app/approvals/${enc(wants.answer?.approval?.id)}`, { body: { approve: true } });
    check("MCP: approved by the person, the same call collects the result", (await tool("run_operation", { operation }, asAgent)).answer?.ok, true);
    await call("DELETE", `/api/_a2app/credentials/${enc(minted?.credential?.credentialId)}`);
  }
  let jobId;
  if (queueOp) {
    const args = await queueArgs();
    jobId = await queuedBy(async () => (await tool("run_operation", { operation: queueOp.name, args })).answer);
    check("MCP: tasks claim", (await tool("tasks", { action: "claim", id: jobId })).answer?.status, "working");
    check("MCP: tasks progress", (await tool("tasks", { action: "progress", id: jobId, step: "reading", percent: 40 })).answer?.progress, { step: "reading", percent: 40 });
    check("MCP: tasks complete", (await tool("tasks", { action: "complete", id: jobId, status: "completed", result: {} })).answer?.status, "completed");
  }
  check("MCP: a task id that would leave its place does not", (await tool("tasks", { action: "get", id: `${jobId ?? "none"}/credential` })).answer?.code, "task_not_found");
} else {
  skip("MCP", "it publishes no mcpUrl (spec/v0_2/transports.md)");
}

/* -------------------------------------------------------------- report */

const unchecked = skipped.length > 0 ? `NOT CHECKED: ${skipped.join("; ")}` : "";
if (failures.length > 0) {
  console.log(`starter conformance against ${base}: ${failures.length} FAILED, ${passed} passed${unchecked && `, ${unchecked}`}\n`);
  for (const f of failures) console.log(`  [FAIL] ${f}\n`);
  process.exit(1);
}
// Not "all": what an app does not serve was not checked, and the last line is
// the one that gets read.
if (unchecked) console.log(`starter conformance against ${base}: ${passed} checks passed, ${unchecked}`);
else console.log(`starter conformance against ${base}: all ${passed} checks passed`);
