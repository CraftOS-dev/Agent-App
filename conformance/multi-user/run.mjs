#!/usr/bin/env node
/**
 * Multi-user conformance (spec/v0_2/auth.md), black-box: run against any app
 * served as `authMode: multi-user`, on any stack.
 *
 *   node conformance/multi-user/run.mjs --base http://127.0.0.1:8091 --token <.agent-token>
 *
 * It needs only HTTP and the app's admin credential. What to check with it works
 * out from the app's describe and from what a member may do, taking a starter's
 * names (entity `tasks`, operation `request-triage`) where the app has them. Its
 * first line says what it took; any of it can be named instead, and `none`
 * leaves its checks out:
 *
 *   --entity <name>      an entity members write, owned by its creator (`ownedBy`)
 *   --field <name>       the text field of it to write
 *   --fields <json>      values for its other fields, where a type does not say
 *                        enough (a string that must be an e-mail address: "$n"
 *                        in one is different in each record)
 *   --queue-op <name>    an operation whose runner queues a task: describe does
 *                        not say which does (`--op` is the same)
 *   --queue-args <json>  its arguments, where describe does not say them;
 *                        "$record" stands for the record made here
 *
 * IT WRITES. It makes two people, an owner and a member, whose passwords nobody is
 * told, and leaves them behind with their records, tasks and credentials (and
 * deactivated, unless that leaves the app without an owner): run it against a
 * scratch app, or a copy. It runs no destructive operation. Logins are unique
 * per run, so it can be run more than once against one app.
 *
 * What an app does not have is not checked, and the last line says what that was.
 */
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { request as requestTls } from "node:https";
import { arg, enc, filler, isStarter, jsonArg, namedOp, readModel, refusedByRule, subjects, usage, withRecord } from "../subject.mjs";

const base = (arg("base") ?? "").replace(/\/+$/, "");
const admin = arg("token");
if (!base || !admin) usage("usage: run.mjs --base <app URL> --token <admin credential>  (what it checks with can be named: see the top of this file)");

const failures = [];
const skipped = [];
let passed = 0;
/** JSON with object keys sorted: a server's key order is not behaviour. */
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

/** One request. `as` is a token, a session cookie `{ cookie }`, or nothing. */
async function call(method, path, { as, body, origin = true, headers = {} } = {}) {
  const h = { "content-type": "application/json", ...headers };
  if (typeof as === "string") h["x-a2app-token"] = as;
  else if (as?.cookie) h.cookie = as.cookie;
  if (origin && as?.cookie) h.origin = base;
  const res = await fetch(base + path, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON: the account page */
  }
  return { status: res.status, json, text, headers: res.headers };
}
const code = (r) => r.json?.code ?? null;
/** The refusal code for a request naming another Host (fetch cannot set one). */
const foreignHost = () =>
  new Promise((done) => {
    const u = new URL(base);
    const req = (u.protocol === "https:" ? requestTls : request)({ host: u.hostname, port: u.port, path: "/api/_a2app/whoami", headers: { host: "evil.example", "x-a2app-token": admin } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        try {
          done(JSON.parse(body).code ?? null);
        } catch {
          done(null);
        }
      });
    });
    req.on("error", () => done(null));
    req.end();
  });
const items = (r) => r.json?.items ?? [];
const cookieOf = (r) => r.headers.get("set-cookie")?.split(";")[0] ?? null;

const run = randomBytes(3).toString("hex");
// Two accounts it leaves in the app, so nothing anyone could know.
const password = randomBytes(18).toString("base64url");

/* ----------------------------------------------- what this app is checked with */

const model = await readModel((path) => call("GET", path, { as: admin }));
failures.push(...model.problems);
const starter = isStarter(model);
const given = jsonArg("fields", {});
const fill = filler({ model, run, given, send: call });
const queueOp = namedOp(model, "queue-op", "op") ?? (arg("queue-op") ?? arg("op") ? null : (model.operations.get("request-triage") ?? null));
const queueGiven = jsonArg("queue-args", {});
if (queueOp?.destructive) usage(`--queue-op ${queueOp.name}: it is destructive`);
// Any entity is as good as another to a stranger; the one to write is chosen
// below, when there is a member to ask what members may do.
const any = subjects(model, { given })[0] ?? [...model.entities.values()][0];

/* -------------------------------------------------------------- identity */

const identity = await call("GET", "/api/_a2app");
check("identity: protocol 0.2", identity.json?.protocol, "0.2");
const accountUrl = identity.json?.accountUrl ?? "/_a2app/account";
const page = await call("GET", accountUrl);
ok("the account page is served", page.status === 200 && (page.headers.get("content-type") ?? "").startsWith("text/html"));
// Embeddable by the app itself and by harness pages on this machine (its
// defaults), and by nothing it was not told about.
const ancestors = /frame-ancestors ([^;]+)/.exec(page.headers.get("content-security-policy") ?? "")?.[1]?.trim().split(/\s+/) ?? [];
// An owner may set others (A2APP_FRAME_ANCESTORS), which is not seen from here:
// only a starter is known to be on the defaults.
ok(`…saying who may embed it: itself${starter ? ", and harness pages on this machine" : ""}`, ["'self'", ...(starter ? ["http://127.0.0.1:*", "http://localhost:*"] : [])].every((s) => ancestors.includes(s)));
check("a foreign Host is refused", await foreignHost(), "forbidden_host");

/* ------------------------------------------------- nobody without sign-in */

if (any) check("a stranger cannot read records", (await call("GET", any.records)).status, 401);
else skip("a stranger reading records", "describe lists no entity");
check("a stranger is asked to sign in", code(await call("GET", "/api/_a2app/session")), "sign_in_required");
const adminWho = (await call("GET", "/api/_a2app/whoami", { as: admin })).json;
check("the admin credential acts as the owner", [adminWho?.principal, adminWho?.role], ["owner", "owner"]);

/* ---------------------------------------------------- invites and sign-in */

async function join(role, name) {
  const invite = await call("POST", "/api/_a2app/invites", { as: admin, body: { role } });
  const login = `${name.toLowerCase()}-${run}`;
  const accepted = await call("POST", `/api/_a2app/invites/${invite.json?.code}`, { as: {}, body: { name, login, password }, headers: { origin: base } });
  return { invite, accepted, login, id: accepted.json?.id, session: { cookie: cookieOf(accepted) } };
}
const alice = await join("owner", "Alice");
check("an invite is issued", [alice.invite.status, alice.invite.json?.role], [201, "owner"]);
ok("…with a link to the account page", alice.invite.json?.url?.includes(`${accountUrl}#setup/`));
check("accepting it makes the account", [alice.accepted.status, alice.accepted.json?.role], [201, "owner"]);
const setCookie = alice.accepted.headers.get("set-cookie") ?? "";
// Over https the cookie must work inside a harness page that embeds the app
// (SameSite=None; Secure; Partitioned); on loopback http it stays Lax.
const attrs = setCookie.split(";").map((a) => a.trim().toLowerCase());
const secure = attrs.includes("secure");
ok(
  "…and signs them in with an HttpOnly cookie: Lax on http, partitioned on https",
  attrs.includes("httponly") && (secure ? attrs.includes("samesite=none") && attrs.includes("partitioned") : attrs.includes("samesite=lax")),
);
check("an invite works once", code(await call("POST", `/api/_a2app/invites/${alice.invite.json?.code}`, { body: { name: "X", login: `x-${run}`, password }, headers: { origin: base } })), "invite_invalid");

const bob = await join("member", "Bob");
check("a member joins", bob.accepted.json?.role, "member");
const dup = await call("POST", "/api/_a2app/invites", { as: admin, body: { role: "member" } });
check("a login is taken once", code(await call("POST", `/api/_a2app/invites/${dup.json?.code}`, { body: { name: "Bob 2", login: bob.login, password }, headers: { origin: base } })), "login_taken");

check("the session says who is signed in", (await call("GET", "/api/_a2app/session", { as: bob.session })).json?.id, bob.id);
check("a wrong password is refused", code(await call("POST", "/api/_a2app/session", { body: { login: bob.login, password: "not the password" }, headers: { origin: base } })), "sign_in_failed");
const signIn = await call("POST", "/api/_a2app/session", { body: { login: bob.login, password }, headers: { origin: base } });
check("the right one signs in", [signIn.status, signIn.json?.id], [200, bob.id]);
const bobAgain = { cookie: cookieOf(signIn) };
check("signing out ends that session", (await call("DELETE", "/api/_a2app/session", { as: bobAgain })).status, 200);
check("…for good", code(await call("GET", "/api/_a2app/session", { as: bobAgain })), "sign_in_required");

/* ------------------------------------------------------------ ownership */

/** whoami's scopes by name: it writes having every one the app declares as `*`. */
const named = (scopes) =>
  scopes?.includes("*")
    ? [...[...model.entities.keys()].flatMap((e) => [`data:${e}:read`, `data:${e}:write`]), ...[...model.operations.keys()].map((o) => `op:${o}`)]
    : (scopes ?? []);
/** What someone may do now (auth.md §3): an app may narrow what members may. */
const reach = async (who) => named((await call("GET", "/api/_a2app/whoami", { as: who })).json?.scopes);
const bobMay = await reach(bob.session);
const aliceMay = await reach(alice.session);
const both = (scope) => bobMay.includes(scope) && aliceMay.includes(scope);

// The first entity both may write that takes a record made of its declared
// types, those people own their records in first. One that wants more than its
// types say is named where it is not used.
const candidates = subjects(model, { given, may: both, prefer: (e) => e.ownedBy !== undefined }).filter((e) => !starter || arg("entity") !== undefined || e.name === "tasks");
let subject = null;
let aliceRec;
let bobRec;
let refused = null;
let wanted = candidates;
for (const e of candidates) {
  const of = async (person, label) => call("POST", e.records, { as: person.session, body: await fill.record(e, label, person.session) });
  [aliceRec, bobRec] = [await of(alice, "Alice's"), await of(bob, "Bob's")];
  const no = [aliceRec, bobRec].find((r) => r.status >= 300);
  if (no) {
    if (refusedByRule(no)) {
      refused ??= no;
      continue;
    }
    [refused, wanted] = [no, [e]];
    break;
  }
  subject = e;
  break;
}
const owns = subject !== null && subject.ownedBy !== undefined;
const recordOf = (r) => `${subject.records}/${enc(r.json?.id)}`;

console.log(
  `checking with: ${subject ? `entity "${subject.name}" of module "${subject.module}" (${subject.text ? `text "${subject.text}"` : "no text field"}${owns ? `, owned by "${subject.ownedBy}"` : ", owned by nobody"})` : "no entity"}; ` +
    `queues a task: ${queueOp ? `"${queueOp.name}"` : "none"}`,
);

/** Whose records of the two made here this caller lists, however many it has. */
const whose = async (as) => {
  const ids = new Set();
  for (let page = 1; page <= 200; page++) {
    const rows = items(await call("GET", `${subject.records}?page=${page}&perPage=100`, { as }));
    const before = ids.size;
    for (const row of rows) ids.add(row.id);
    if (ids.size === before) break;
  }
  return [["Alice's", aliceRec], ["Bob's", bobRec]].filter(([, r]) => ids.has(r.json?.id)).map(([name]) => name);
};

if (subject) ok("people create records", aliceRec.status < 300 && bobRec.status < 300);
else if (refused) {
  failures.push(`people create records\n    expected: ${wanted.map((e) => e.name).join(" or ")} takes one made of its declared field types (--fields gives values they do not say)\n    actual:   ${refused.status} ${JSON.stringify(refused.json)?.slice(0, 300)}`);
} else skip("people creating records", model.entities.size > 0 ? "no entity a member may write" : "describe lists no entity");
for (const e of subject ? candidates.slice(0, candidates.indexOf(subject)) : []) skip(`records of ${e.name}`, "it refused one made of its declared field types (--fields)");
const elsewhere = subject ? [subject.records, await fill.record(subject, "csrf", bob.session)] : ["/api/_a2app/credentials", { agentName: "csrf" }];
check("a signed-in change needs the app's own Origin", code(await call("POST", elsewhere[0], { as: bob.session, origin: false, body: elsewhere[1] })), "forbidden_origin");
if (owns) {
  must("a person reads their own record", [(await call("GET", recordOf(aliceRec), { as: alice.session })).status, (await call("GET", recordOf(bobRec), { as: bob.session })).status], [200, 200]);
  check("a member sees only their own records", await whose(bob.session), ["Bob's"]);
  check("…and not anyone else's, even by id", (await call("GET", recordOf(aliceRec), { as: bob.session })).status, 404);
  check("…nor changes them", (await call("PATCH", recordOf(aliceRec), { as: bob.session, body: await fill.change(subject, "mine now", bob.session) })).status, 404);
  check("an owner sees everyone's", await whose(alice.session), ["Alice's", "Bob's"]);
} else {
  const declared = [...model.entities.values()].filter((e) => e.ownedBy !== undefined).map((e) => e.name);
  skip("whose records people see", subject ? `${subject.name} declares no ownedBy` : declared.length > 0 ? `no one it could be asked of (declared on ${declared.join(", ")})` : "no entity declares ownedBy");
}

/* --------------------------------------------------------------- people */

ok("an owner lists people", (await call("GET", "/api/_a2app/users", { as: alice.session })).json?.users?.some((u) => u.id === bob.id));
check("a member cannot", code(await call("GET", "/api/_a2app/users", { as: bob.session })), "not_a_manager");

/* ---------------------------------------------------------- credentials */

/** Two things Bob may do, the first of which an agent is given: reading and
 *  writing the entity where there is one. */
const scopes = subject ? [`data:${subject.name}:read`, `data:${subject.name}:write`] : bobMay.length > 0 ? bobMay.slice(0, 2) : ["*"];
const less = scopes.slice(0, 1);
const holds = less[0] === "*" ? bobMay : less;
const issued = await call("POST", "/api/_a2app/credentials", { as: bob.session, body: { agentName: "suite", scopes: less, expiresIn: 3600 } });
check("a person issues a credential", [issued.status, issued.json?.credential?.principal], [201, bob.id]);
const bobToken = issued.json?.token;
ok("…a 256-bit a2a_ token", /^a2a_[A-Za-z0-9_-]{43}$/.test(bobToken ?? ""));
const who = (await call("GET", "/api/_a2app/whoami", { as: bobToken })).json;
check("it acts as that person, with what it was given", [who?.principal, who?.principalName, who?.role, named(who?.scopes)], [bob.id, "Bob", "member", holds]);
if (owns) check("…seeing what they see", await whose(bobToken), ["Bob's"]);
// Something it was not given, and where it is not the entity above, in a way
// that would be refused of anyone.
const beyond = [
  ...(subject ? [[subject.records, await fill.record(subject, "x", bob.session)]] : []),
  ...[...model.entities.values()].filter((e) => !holds.includes(`data:${e.name}:write`)).map((e) => [e.records, { [`nope_${run}`]: 1 }]),
  ...[...model.operations.values()].filter((o) => !o.destructive && !holds.includes(`op:${o.name}`)).map((o) => [`/api/ops/${enc(o.name)}`, { [`nope_${run}`]: 1 }]),
][0];
if (beyond) check("…and no more than it was given", code(await call("POST", beyond[0], { as: bobToken, body: beyond[1] })), "insufficient_scope");
else skip("a credential going past its scopes", "there is nothing it was not given");
const listed = (await call("GET", "/api/_a2app/credentials", { as: bob.session })).json?.credentials ?? [];
ok("people list their credentials", listed.some((c) => c.credentialId === issued.json?.credential?.credentialId));
ok("…never their tokens", !JSON.stringify(listed).includes(bobToken));
check("an agent's credential manages nothing", code(await call("GET", "/api/_a2app/credentials", { as: bobToken })), "not_a_manager");
check("an unknown token is refused", code(await call("GET", "/api/_a2app/whoami", { as: `a2a_${"x".repeat(43)}` })), "credential_invalid");

const wide = (await call("POST", "/api/_a2app/credentials", { as: bob.session, body: { agentName: "wide" } })).json?.token;
await call("PATCH", `/api/_a2app/users/${bob.id}`, { as: alice.session, body: { active: false } });
check("deactivating a person stops their agents", code(await call("GET", "/api/_a2app/whoami", { as: wide })), "principal_inactive");
await call("PATCH", `/api/_a2app/users/${bob.id}`, { as: alice.session, body: { active: true } });
check("…and reactivating restores them", (await call("GET", "/api/_a2app/whoami", { as: wide })).status, 200);

check("a person revokes their credential", (await call("DELETE", `/api/_a2app/credentials/${issued.json?.credential?.credentialId}`, { as: bob.session })).status, 200);
check("…and it stops working", code(await call("GET", "/api/_a2app/whoami", { as: bobToken })), "credential_revoked");

/* ------------------------------------------------------ device sign-in */

const started = await call("POST", "/api/_a2app/auth/device", { body: { agentName: "suite device", scopes } });
ok("an agent asks to sign in", started.status === 200 && /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(started.json?.userCode ?? ""));
ok("…with a link to approve it", started.json?.verificationUriComplete?.endsWith(`${accountUrl}#approve/${started.json?.userCode}`));
const poll = (deviceCode, confirmation) =>
  call("POST", "/api/_a2app/auth/token", { body: confirmation === undefined ? { deviceCode } : { deviceCode, confirmation } });
check("polling waits for the person", code(await poll(started.json?.deviceCode)), "authorization_pending");
check("…and says to slow down when too fast", code(await poll(started.json?.deviceCode)), "slow_down");
const review = (await call("GET", `/api/_a2app/auth/device/${started.json?.userCode}`, { as: bob.session })).json;
check("the person reviews the request: who, when, and that no agent waits on their computer", [review?.agentName, typeof review?.requestedAt, review?.loopback], ["suite device", "string", false]);
const approval = (await call("POST", `/api/_a2app/auth/device/${started.json?.userCode}`, { as: bob.session, body: { approve: true, scopes: less } })).json;
check("…and approves it, narrowing it", approval?.status, "approved");
if (scopes.length < 2) skip("narrowing a request", "a member may do too little to narrow");
ok("…getting a confirmation code for their agent, with nowhere to send it", /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(approval?.confirmation ?? "") && approval?.redirect === null);
check("approval alone hands nothing over", code(await poll(started.json?.deviceCode)), "confirmation_required");
check("…nor does a wrong confirmation code", code(await poll(started.json?.deviceCode, "BBBB-BBBB")), "confirmation_invalid");
const got = await poll(started.json?.deviceCode, approval?.confirmation);
check("the agent holding the code receives a credential for that person", [got.json?.credential?.principal, got.json?.credential?.scopes], [bob.id, less]);
check("…once", code(await poll(started.json?.deviceCode, approval?.confirmation)), "expired_token");

const guessed = (await call("POST", "/api/_a2app/auth/device", { body: {} })).json;
await call("POST", `/api/_a2app/auth/device/${guessed?.userCode}`, { as: bob.session, body: { approve: true } });
for (let i = 0; i < 4; i++) await poll(guessed?.deviceCode, "BBBB-BBBB");
check("five wrong confirmation codes void the request", code(await poll(guessed?.deviceCode, "BBBB-BBBB")), "access_denied");

check("a loopback port must be a real one", code(await call("POST", "/api/_a2app/auth/device", { body: { loopbackPort: 80 } })), "usage");
const local = (await call("POST", "/api/_a2app/auth/device", { body: { agentName: "suite local", loopbackPort: 53682 } })).json;
check("an agent on the person's computer is shown as such", (await call("GET", `/api/_a2app/auth/device/${local?.userCode}`, { as: bob.session })).json?.loopback, true);
const sent = (await call("POST", `/api/_a2app/auth/device/${local?.userCode}`, { as: bob.session, body: { approve: true } })).json;
check("approval sends the browser back to the agent's port with the code", sent?.redirect, `http://127.0.0.1:53682/a2app/callback?confirmation=${sent?.confirmation}`);
check("…which completes the sign-in", (await poll(local?.deviceCode, sent?.confirmation)).json?.credential?.principal, bob.id);

/* -------------------------------------------------------------- tasks */

// An app may keep it from members.
const queues = queueOp !== null && both(`op:${queueOp.name}`);
if (queues) {
  const submitted = async () => (await call("GET", "/api/_a2app/tasks?status=submitted", { as: admin })).json?.tasks ?? [];
  /** The same arguments each time one person asks. */
  const argsOf = async (person, rec) => ({ ...(await fill.args(queueOp, subject, rec?.json?.id, person.session)), ...withRecord(queueGiven, rec?.json?.id) });
  const asks = new Map([[alice, await argsOf(alice, aliceRec)], [bob, await argsOf(bob, bobRec)]]);
  /** A starter's answer says which task it queued; any app's queue does. */
  const queue = async (who) => {
    const before = (await submitted()).map((t) => t.id);
    const r = await call("POST", `/api/ops/${enc(queueOp.name)}`, { as: who.session, body: asks.get(who) });
    const said = r.json?.queued ?? r.json?.result?.queued;
    return typeof said === "string" ? said : (await submitted()).find((t) => !before.includes(t.id))?.id;
  };
  const queued = await queue(bob);
  ok("a person queues agent work", typeof queued === "string");
  check("the task records who asked", (await call("GET", `/api/_a2app/tasks/${queued}`, { as: bob.session })).json?.request?.principal, bob.id);
  check("a member cannot issue a task's credential", code(await call("POST", `/api/_a2app/tasks/${queued}/credential`, { as: bob.session })), "not_a_manager");
  const taskCred = await call("POST", `/api/_a2app/tasks/${queued}/credential`, { as: admin, body: { agentName: "bridge:suite" } });
  check("the admin credential issues it, for that person and that task", [taskCred.status, taskCred.json?.credential?.principal, taskCred.json?.credential?.task], [201, bob.id, queued]);
  ok("…for an hour at most", Date.parse(taskCred.json?.credential?.expiresAt) <= Date.now() + 3_600_000 + 5_000);
  const taskToken = taskCred.json?.token;
  check("the task's agent acts as that person", (await call("GET", "/api/_a2app/whoami", { as: taskToken })).json?.principal, bob.id);
  // The app says what the agent taking a task needs, and it need not be this.
  if (owns && (starter || (await reach(taskToken)).includes(`data:${subject.name}:read`))) check("…sees what they see", await whose(taskToken), ["Bob's"]);
  else skip("what a task's agent sees", owns ? `it may not read ${subject.name}` : "whose records people see is not checked");
  await call("POST", `/api/_a2app/tasks/${queued}/claim`, { as: admin });
  check("…and closes the task", (await call("POST", `/api/_a2app/tasks/${queued}/complete`, { as: taskToken, body: { status: "completed", result: {} } })).status, 200);
  check("then its credential is dead", code(await call("GET", "/api/_a2app/whoami", { as: taskToken })), "credential_revoked");
  check("…and none is issued for the finished task", code(await call("POST", `/api/_a2app/tasks/${queued}/credential`, { as: admin })), "task_not_claimable");

  /* --------------------------------------------- who reaches a task (§6.3) */

  // A task holds who asked and what was asked and answered: an owner reaches
  // every task, a task credential its own, anyone else the tasks they asked for.
  const alices = await queue(alice);
  const bobs = await queue(bob);
  ok("two people queue work", typeof alices === "string" && typeof bobs === "string" && alices !== bobs);
  ok("once a task is finished, the same request queues a new one", bobs !== queued);
  const taskIds = async (who) => ((await call("GET", "/api/_a2app/tasks?status=submitted", { as: who })).json?.tasks ?? []).map((t) => t.id);
  const byOwner = await taskIds(alice.session);
  ok("an owner lists everyone's tasks", byOwner.includes(alices) && byOwner.includes(bobs));
  const byMember = await taskIds(bob.session);
  ok("a member lists only the tasks they asked for", byMember.includes(bobs) && !byMember.includes(alices));
  check("…another's task answers as one that does not exist", code(await call("GET", `/api/_a2app/tasks/${alices}`, { as: bob.session })), "task_not_found");
  check("…and cannot be canceled by them", code(await call("POST", `/api/_a2app/tasks/${alices}/cancel`, { as: bob.session })), "task_not_found");
  check("…nor claimed", code(await call("POST", `/api/_a2app/tasks/${alices}/claim`, { as: bob.session })), "task_not_found");
  check("an owner reads anyone's", (await call("GET", `/api/_a2app/tasks/${bobs}`, { as: alice.session })).status, 200);
  await call("POST", `/api/_a2app/tasks/${bobs}/claim`, { as: admin });
  const bobsRun = (await call("POST", `/api/_a2app/tasks/${bobs}/credential`, { as: admin })).json?.token;
  check("a task credential reaches no other task", code(await call("GET", `/api/_a2app/tasks/${alices}`, { as: bobsRun })), "task_not_found");
  check(
    "the person who asked cannot report on a run they do not hold",
    code(await call("POST", `/api/_a2app/tasks/${bobs}/complete`, { as: bob.session, body: { status: "completed", result: {} } })),
    "task_not_held",
  );
  check("…but can cancel it", (await call("POST", `/api/_a2app/tasks/${bobs}/cancel`, { as: bob.session })).status, 200);
  await call("POST", `/api/_a2app/tasks/${alices}/cancel`, { as: admin });
} else {
  skip("tasks, and who reaches them", queueOp ? `a member may not run ${queueOp.name}` : "no operation that queues one is named (--queue-op)");
}

/* ------------------------------------------------------- the people it made */

// An app's last owner cannot be, and then nobody knows the password.
for (const person of [bob, alice]) await call("PATCH", `/api/_a2app/users/${person.id}`, { as: admin, body: { active: false } });

/* -------------------------------------------------------------- report */

const unchecked = skipped.length > 0 ? `NOT CHECKED: ${skipped.join("; ")}` : "";
if (failures.length > 0) {
  console.log(`multi-user conformance against ${base}: ${failures.length} FAILED, ${passed} passed${unchecked && `, ${unchecked}`}\n`);
  for (const f of failures) console.log(`  [FAIL] ${f}\n`);
  process.exit(1);
}
// Not "all": what an app does not have was not checked, and the last line is
// the one that gets read.
if (unchecked) console.log(`multi-user conformance against ${base}: ${passed} checks passed, ${unchecked}`);
else console.log(`multi-user conformance against ${base}: all ${passed} checks passed`);
