/**
 * End to end, against a real PocketBase.
 *
 * The hooks only run inside `pocketbase serve` (Goja, not Node), so `node
 * --check` and the rules self-test cannot tell whether they work. This scaffolds
 * a fresh app with the real CLI, checks that the pipeline's install finds the
 * binary in place, boots the app with the launcher the pipeline uses, and
 * drives it over HTTP and through the `a2app` CLI: access from foreign
 * origins and programs, who is calling (protocol 0.2: the admin credential,
 * delegated credentials held to their scopes, device sign-in approved by the
 * View and confirmed by the agent, whose records), operations, a person's
 * approval of an agent's destructive call and its preview, many calls in one,
 * what an agent reads before it acts (signatures, one operation, the manual,
 * what is outside its grant), the MCP endpoint (in both auth modes) and the app a call names,
 * idempotency (operations and record writes), the task queue (claim contention, progress, completion, who
 * asked, the task's own credential and the one task it reaches, asking again
 * once a task is done), one open run per record, a runner that
 * throws, writes paused while operations.js cannot load, a restart, a rotated
 * .agent-token, and declarations the app must not start on.
 * The multi-user side is conformance/multi-user/run.mjs.
 *
 *   POCKETBASE_BIN=/path/to/pocketbase node test/e2e.mjs
 *
 * Needs the PocketBase binary the blueprint pins (v0.39.7, what `node
 * pb-serve.mjs --fetch` downloads) and a built CLI (`pnpm -r build`). Without
 * POCKETBASE_BIN it says so and exits 0, so the workspace test run stays green
 * on machines that do not have one. E2E_SLOW=1 also waits out a claim (60 s) to
 * check that an abandoned task goes back to the queue. Nothing here uses the
 * network.
 *
 * Standard library only, run directly — no test runner.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const binary = process.env.POCKETBASE_BIN;
if (!binary) {
  console.log("pocketbase e2e: skipped (set POCKETBASE_BIN to a PocketBase 0.39.7 binary to run it)");
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..", "..");
const AGENT_APP = join(repo, "framework", "cli", "dist", "agent-app.js");
const A2APP = join(repo, "framework", "cli", "dist", "a2app.js");
if (!existsSync(AGENT_APP)) {
  console.error("pocketbase e2e: build the CLI first (pnpm -r build)");
  process.exit(1);
}

const failures = [];
let passed = 0;
const check = (label, got, want) => {
  // A server's key order is not behaviour, and PocketBase sorts the keys.
  const g = JSON.stringify(sorted(got));
  const w = JSON.stringify(sorted(want));
  if (g === w) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}\n         expected: ${w}\n         actual:   ${g}`);
  }
};
const ok = (label, cond) => check(label, Boolean(cond), true);

const work = mkdtempSync(join(tmpdir(), "a2app-pb-e2e-"));
const home = join(work, "home");
const dir = join(work, "app");
const env = { ...process.env, A2APP_HOME: home };
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const own = { Origin: base };
let server = null;

try {
  execFileSync(process.execPath, [AGENT_APP, dir, "scaffold", "--blueprint", "blueprint-pocketbase-react"], { env, stdio: "pipe" });
  copyFileSync(binary, join(dir, "pb", process.platform === "win32" ? "pocketbase.exe" : "pocketbase"));
  const token = readFileSync(join(dir, ".agent-token"), "utf8").trim();
  const agent = { "X-A2App-Token": token };
  // A URL operates the app as a remote one, with the credential from the
  // environment: the port here is not the manifest's.
  const a2app = (...args) => cli(A2APP, [base, ...args], { ...env, A2APP_TOKEN: token });
  const records = `${base}/api/collections/tasks/records`;

  // App-owned additions. `explode` is for the rollback check: it writes a
  // record, queues a task, then throws. `purge` is destructive with a preview
  // that does what a check asks of it, and `ghost` has no runner.
  const ops = JSON.parse(readFileSync(join(dir, "operations.json"), "utf8"));
  ops.operations.push({ name: "explode", description: "Write, queue, then throw.", destructive: false, module: "planning", params: {} });
  ops.operations.push(
    { name: "purge", description: "Destroy.", destructive: true, preview: "purge-list", module: "planning", params: { mode: { type: "string" }, why: { type: "string" } } },
    { name: "purge-list", description: "What purge would destroy.", destructive: false, readOnly: true, module: "planning", params: { mode: { type: "string" } } },
    { name: "wipe", description: "Destroy, with no preview.", destructive: true, module: "planning", params: { why: { type: "string" } } },
    { name: "ghost", description: "Destroy, with no runner.", destructive: true, module: "planning", params: {} },
  );
  const opsJson = JSON.stringify(ops, null, 2);
  writeFileSync(join(dir, "operations.json"), opsJson);
  const manifestFile = join(dir, "manifest.json");
  const manifestText = readFileSync(manifestFile, "utf8");
  const appId = JSON.parse(manifestText).id;
  // A built View, whose page PocketBase answers with where no route matches.
  mkdirSync(join(dir, "pb", "pb_public"), { recursive: true });
  writeFileSync(join(dir, "pb", "pb_public", "index.html"), "<!doctype html><title>the View</title>");
  // …and, for the idempotency checks, an app's own record hooks: one that writes
  // through `$app` before a record is saved, one that refuses at the statement
  // itself, one that looks after it, and a unique index.
  writeFileSync(
    join(dir, "pb", "pb_hooks", "e2e.pb.js"),
    `onRecordCreate((e) => {
      if (e.record.getString("title") === "hooked") {
        const rec = new Record($app.findCollectionByNameOrId("tasks"));
        rec.set("title", "by a hook");
        $app.save(rec);
        require(\`\${__hooks}/_a2app_impl.js\`).trigger("task.needs_triage", { task: rec.id }, "triage");
      }
      e.next();
    }, "tasks");
    onRecordCreateExecute((e) => {
      if (e.record.getString("title") === "refused late") throw new BadRequestError("Refused late.", { title: new ValidationError("too_late", "Too late.") });
      e.next();
    }, "tasks");
    onRecordAfterCreateSuccess((e) => {
      if (e.record.getString("title") === "seen after") {
        e.record.set("notes", "after " + e.app.isTransactional());
        e.app.save(e.record);
      }
      e.next();
    }, "tasks");`,
  );
  writeFileSync(
    join(dir, "pb", "pb_migrations", "1759622500_e2e.js"),
    `migrate((app) => {
      const tasks = app.findCollectionByNameOrId("tasks");
      tasks.addIndex("idx_e2e_notes", true, "notes", "notes != ''");
      app.save(tasks);
    }, () => {});`,
  );
  const opsJs = join(dir, "pb", "pb_hooks", "operations.js");
  const opsSource = readFileSync(opsJs, "utf8").replace(
    "  runners: {",
    `  runners: {
    explode: (_args, _ctx, a2app) => {
      const col = a2app.app.findCollectionByNameOrId("tasks");
      const rec = new Record(col);
      rec.set("title", "should be rolled back");
      rec.set("status", "todo");
      a2app.app.save(rec);
      a2app.trigger("task.needs_triage", { task: rec.id }, "triage");
      throw new Error("boom");
    },
    "purge-list": (args, ctx, a2app) => {
      if (args.mode === "refuse") throw a2app.error(503, "upstream_down", "The list is not available.", { retry: true });
      if (args.mode === "boom") throw new Error("boom");
      if (args.mode === "moving") return { now: Date.now() + Math.random() };
      if (args.mode === "long") return { rows: new Array(400).fill(0).map((_, i) => ({ id: "row-" + i })), total: 400 };
      if (args.mode === "write") {
        const rec = new Record(a2app.app.findCollectionByNameOrId("tasks"));
        rec.set("title", "written by a preview");
        a2app.app.save(rec);
      }
      return { mode: args.mode || null, as: ctx.principal };
    },
    purge: (args, ctx) => ({ purged: true, args: args, as: ctx.principal }),
    wipe: (args) => ({ wiped: true, args: args }),`,
  );
  writeFileSync(opsJs, opsSource);

  console.log("install");
  {
    // The pipeline's install starts with `node pb-serve.mjs --fetch`. With the
    // pinned binary already in place it must download nothing, so the network
    // is switched off for this run: an attempt to download fails the check.
    const offline = `data:text/javascript,${encodeURIComponent("globalThis.fetch = () => Promise.reject(new Error('the network is off in this test'));")}`;
    const fetched = await cli(join(dir, "pb-serve.mjs"), ["--fetch"], env, ["--import", offline]);
    check("with the pinned PocketBase in place, install's fetch downloads nothing", [fetched.code, fetched.stderr.trim()], [0, ""]);

    // Anything else at that path is replaced, judged by its SHA-256 and never
    // run: a binary that came inside a package must not be executed to ask its
    // version. Offline, the replacement fails instead of downloading.
    const bin = join(dir, "pb", process.platform === "win32" ? "pocketbase.exe" : "pocketbase");
    const pinned = readFileSync(bin);
    writeFileSync(bin, "not the pinned binary");
    const planted = await cli(join(dir, "pb-serve.mjs"), ["--fetch"], env, ["--import", offline]);
    ok("a binary that is not the pinned one is not kept", planted.code !== 0 && /could not download/.test(planted.stderr));
    writeFileSync(bin, pinned);
  }

  await start();

  console.log("access");
  {
    const foreign = await http("GET", records, { headers: { Origin: "http://evil.example" } });
    check("a foreign origin cannot list records", [foreign.status, foreign.json?.code], [403, "forbidden_origin"]);
    ok("…and gets no CORS grant", !foreign.headers.get("access-control-allow-origin"));
    const planted = await http("POST", records, { headers: { Origin: "http://evil.example" }, json: { title: "planted", status: "todo" } });
    check("a foreign origin cannot create one", planted.status, 403);
    const rebound = await rawGet(`/api/collections/tasks/records`, { Host: `evil.example:${port}` });
    check("a rebound Host is refused", [rebound.status, rebound.json?.code], [403, "forbidden_host"]);
    const anon = await http("POST", records, { json: { title: "anon", status: "todo" } });
    check("a program cannot write without the agent token", [anon.status, anon.json?.code], [401, "agent_token_required"]);
    const wrong = await http("POST", records, { headers: { "X-A2App-Token": "nope" }, json: { title: "x", status: "todo" } });
    check("…or with a wrong one", wrong.status, 401);
    const realtime = await http("GET", `${base}/api/realtime`, { headers: { Origin: "http://evil.example" }, timeoutMs: 1500 });
    check("a foreign origin cannot open realtime", realtime.status, 403);
    const firstId = (await http("GET", records)).json.items[0].id;
    check("a program cannot PATCH without the token", (await http("PATCH", `${records}/${firstId}`, { json: { title: "x" } })).status, 401);
    check("…or DELETE", (await http("DELETE", `${records}/${firstId}`)).status, 401);
    check("a wrong token is refused even for a read", (await http("GET", records, { headers: { "X-A2App-Token": "nope" } })).status, 401);
    check("a foreign origin cannot fetch files", (await http("GET", `${base}/api/files/tasks/${firstId}/x.png`, { headers: { Origin: "http://evil.example" } })).status, 403);
    check("batch writes need the token", (await http("POST", `${base}/api/batch`, { json: { requests: [] } })).status, 401);
    check("identity answers no rebound Host", (await rawGet("/api/_a2app", { Host: `evil.example:${port}` })).status, 403);
    check("…nor does describe", (await rawGet("/api/_a2app/describe", { Host: `evil.example:${port}` })).status, 403);
    const su = JSON.parse(readFileSync(join(dir, ".superuser"), "utf8"));
    const login = await http("POST", `${base}/api/collections/_superusers/auth-with-password`, { json: { identity: su.email, password: su.password } });
    check("the superuser can sign in (an auth route)", login.status, 200);
    const asOwner = await http("POST", records, { headers: { Authorization: login.json?.token }, json: { title: "by the owner", status: "todo" } });
    check("…and write without the agent token (the dashboard)", asOwner.status, 200);
    await http("DELETE", `${records}/${asOwner.json?.id}`, { headers: { Authorization: login.json?.token } });
    check("a program can read", (await http("GET", records)).status, 200);
    check("the View (own origin) can write", (await http("POST", records, { headers: own, json: { title: "from the view", status: "todo" } })).status, 200);
    check("the agent token can write", (await http("POST", records, { headers: agent, json: { title: "from the agent", status: "todo" } })).status, 200);
  }

  console.log("who is calling");
  {
    const id = (await http("GET", `${base}/api/_a2app`)).json;
    check("identity speaks 0.2 and names its mode and account page", [id?.protocol, id?.authMode, id?.accountUrl], ["0.2", "none", "/_a2app/account"]);
    const page = await http("GET", `${base}/_a2app/account`);
    check("the account page is served", [page.status, page.headers.get("content-type")?.split(";")[0]], [200, "text/html"]);
    const asAgent = (await http("GET", `${base}/api/_a2app/whoami`, { headers: agent })).json;
    check(
      "the agent token is the admin credential, acting as the owner",
      [asAgent?.credentialId, asAgent?.principal, asAgent?.principalName, asAgent?.role, asAgent?.expiresAt, asAgent?.scopes],
      ["cred_local", "owner", "Owner", "owner", null, ["*"]],
    );
    const asView = (await http("GET", `${base}/api/_a2app/whoami`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json;
    check("the View is the owner", [asView?.credentialId, asView?.principal, asView?.role], ["ui", "owner", "owner"]);
    check("an anonymous program may read and run read-only operations", (await http("GET", `${base}/api/_a2app/whoami`)).json?.scopes, ["data:tasks:read", "op:count-tasks", "op:list-done", "op:purge-list"]);
    check("a wrong token is told it is not this app's", (await http("GET", records, { headers: { "X-A2App-Token": "nope" } })).json?.code, "credential_invalid");
    check("a single-user app has no accounts", (await http("GET", `${base}/api/_a2app/session`)).json?.code, "not_multi_user");
    check("…nor invites", (await http("POST", `${base}/api/_a2app/invites`, { headers: agent, json: { role: "member" } })).json?.code, "not_multi_user");

    const someId = (await http("GET", records)).json.items[0].id;
    const issued = await http("POST", `${base}/api/_a2app/credentials`, { headers: own, json: { agentName: "e2e reader", scopes: ["data:tasks:read"], expiresIn: 3600 } });
    check("the View issues a credential", [issued.status, issued.json?.credential?.principal, /^a2a_[A-Za-z0-9_-]{43}$/.test(issued.json?.token ?? "")], [201, "owner", true]);
    const reader = { "X-A2App-Token": issued.json?.token };
    check("it reads", (await http("GET", records, { headers: reader })).status, 200);
    check("…writes nothing it was not given", (await http("POST", records, { headers: reader, json: { title: "x", status: "todo" } })).json?.code, "insufficient_scope");
    check("…runs no operation it was not given", (await http("POST", `${base}/api/ops/complete-task`, { headers: reader, json: { task: someId } })).json?.code, "insufficient_scope");
    check("…and opens no realtime stream", (await http("GET", `${base}/api/realtime`, { headers: reader, timeoutMs: 1500 })).status, 403);
    check("an agent's credential manages nothing", (await http("GET", `${base}/api/_a2app/credentials`, { headers: reader })).json?.code, "not_a_manager");
    const listed = (await http("GET", `${base}/api/_a2app/credentials`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json?.credentials ?? [];
    ok("the View lists it, never its token", listed.some((c) => c.credentialId === issued.json?.credential?.credentialId) && !JSON.stringify(listed).includes(issued.json?.token));
    ok("…and never the admin credential", !listed.some((c) => c.credentialId === "cred_local"));
    check("the View revokes it", (await http("DELETE", `${base}/api/_a2app/credentials/${issued.json?.credential?.credentialId}`, { headers: own })).status, 200);
    check("…and it stops working", (await http("GET", records, { headers: reader })).json?.code, "credential_revoked");

    const view = { "Sec-Fetch-Site": "same-origin" };
    const poll = (deviceCode, confirmation) => http("POST", `${base}/api/_a2app/auth/token`, { json: confirmation === undefined ? { deviceCode } : { deviceCode, confirmation } });
    const started = (await http("POST", `${base}/api/_a2app/auth/device`, { json: { agentName: "e2e device", scopes: ["data:tasks:read"] } })).json;
    ok("an agent asks to sign in", /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(started?.userCode ?? ""));
    ok("…with a link to approve it", started?.verificationUriComplete === `${base}/_a2app/account#approve/${started?.userCode}`);
    check("…and is told to wait", (await poll(started?.deviceCode)).json?.code, "authorization_pending");
    const review = (await http("GET", `${base}/api/_a2app/auth/device/${started?.userCode}`, { headers: view })).json;
    ok("the View sees when it was asked, and that no agent waits on this computer", Date.parse(review?.requestedAt) <= Date.now() && review?.loopback === false);
    const approval = (await http("POST", `${base}/api/_a2app/auth/device/${started?.userCode}`, { headers: own, json: { approve: true } })).json;
    check("the View approves it", approval?.status, "approved");
    ok("…and is given a confirmation code, with nowhere to send it", /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(approval?.confirmation ?? "") && approval?.redirect === null);
    check("approval alone hands nothing over, at once", (await poll(started?.deviceCode)).json?.code, "confirmation_required");
    check("…nor does a wrong code", (await poll(started?.deviceCode, "BBBB-BBBB")).json?.code, "confirmation_invalid");
    const got = await poll(started?.deviceCode, approval?.confirmation?.replace("-", "").toLowerCase());
    check("the agent with the code (any case, any dash) receives a credential for the owner", [got.status, got.json?.credential?.principal, got.json?.credential?.scopes], [200, "owner", ["data:tasks:read"]]);
    check("…once", (await poll(started?.deviceCode, approval?.confirmation)).json?.code, "expired_token");

    const guessed = (await http("POST", `${base}/api/_a2app/auth/device`, { json: {} })).json;
    await http("POST", `${base}/api/_a2app/auth/device/${guessed?.userCode}`, { headers: own, json: { approve: true } });
    for (let i = 0; i < 4; i++) await poll(guessed?.deviceCode, "BBBB-BBBB");
    check("five wrong confirmation codes void the request", (await poll(guessed?.deviceCode, "BBBB-BBBB")).json?.code, "access_denied");
    check("…for good", (await poll(guessed?.deviceCode)).json?.code, "expired_token");

    check("a loopback port must be a real one", (await http("POST", `${base}/api/_a2app/auth/device`, { json: { loopbackPort: 80 } })).json?.code, "usage");
    const local = (await http("POST", `${base}/api/_a2app/auth/device`, { json: { agentName: "e2e local", loopbackPort: 53682 } })).json;
    check("an agent on this computer is shown as such", (await http("GET", `${base}/api/_a2app/auth/device/${local?.userCode}`, { headers: view })).json?.loopback, true);
    const sent = (await http("POST", `${base}/api/_a2app/auth/device/${local?.userCode}`, { headers: own, json: { approve: true } })).json;
    check("approval sends the browser back to the agent's port, with the code", sent?.redirect, `http://127.0.0.1:53682/a2app/callback?confirmation=${sent?.confirmation}`);
    check("…which completes the sign-in", (await poll(local?.deviceCode, sent?.confirmation)).status, 200);

    const created = await http("POST", records, { headers: agent, json: { title: "owned", status: "todo" } });
    check("a record is its creator's: here, the owner's", created.json?.owner, "owner");
    const reowned = await http("PATCH", `${records}/${created.json?.id}`, { headers: own, json: { owner: "someone" } });
    ok("…and whose it is is not a client's to write", reowned.status === 400 && /read_only_field/.test(reowned.json?.message ?? ""));
    const described = (await http("GET", `${base}/api/_a2app/describe/planning/tasks`)).json;
    check("describe says so", [described?.ownedBy, described?.fields?.owner?.readOnly], ["owner", true]);
    // A fresh database names itself "Acme" in PocketBase's settings; the app's
    // name is the manifest's, on the root screen as in its identity.
    const root = (await http("GET", `${base}/api/_a2app/describe`)).json;
    const identity = (await http("GET", `${base}/api/_a2app`)).json;
    check("the root screen names the app as its identity does", root?.app, identity?.app);
    await http("DELETE", `${records}/${created.json?.id}`, { headers: agent });
  }

  const welcome = (await http("GET", `${records}?filter=${encodeURIComponent('title ~ "Welcome"')}`)).json.items[0];
  const second = (await http("GET", `${records}?filter=${encodeURIComponent('title = "from the agent"')}`)).json.items[0];

  console.log("operations");
  {
    const count = await http("POST", `${base}/api/ops/count-tasks`, { json: {} });
    check("a read-only operation answers without a credential", [count.status, count.json?.result?.count], [200, 3]);
    const anonWrite = await http("POST", `${base}/api/ops/complete-task`, { json: { task: welcome.id } });
    check("a writing operation needs a credential", anonWrite.status, 401);
    const badArgs = await http("POST", `${base}/api/ops/complete-task`, { headers: agent, json: {} });
    check("missing arguments are refused before anything runs", badArgs.status, 400);
    const explode = await http("POST", `${base}/api/ops/explode`, { headers: agent, json: {} });
    check("a runner that throws is operation_failed", [explode.status, explode.json?.code], [500, "operation_failed"]);
    const after = await http("GET", `${records}?filter=${encodeURIComponent('title = "should be rolled back"')}`);
    check("…and what it wrote is rolled back", after.json.items.length, 0);
    check("…including the task it queued", (await tasks()).length, 0);
  }

  // An agent asks and a person decides (spec/v0_2/approvals.md). The admin
  // credential is the person's own tools, so the agent here holds a credential
  // the View issued, and the View (or the admin credential) decides.
  const issuedAsker = await http("POST", `${base}/api/_a2app/credentials`, { headers: own, json: { agentName: "asking agent", scopes: ["*"] } });
  const asker = { "X-A2App-Token": issuedAsker.json?.token };
  const op = async (name, args = {}, headers = asker) => {
    const r = await http("POST", `${base}/api/ops/${name}`, { headers, json: args });
    return { status: r.status, ...r.json };
  };
  const decide = async (id, approve, headers = own) => {
    const r = await http("POST", `${base}/api/_a2app/approvals/${encodeURIComponent(id ?? "none")}`, { headers, json: { approve } });
    return { status: r.status, ...r.json };
  };
  const approvalOf = async (id, headers = own) => {
    const r = await http("GET", `${base}/api/_a2app/approvals/${encodeURIComponent(id ?? "none")}`, { headers });
    return { status: r.status, ...r.json };
  };
  const task = async (title, status) => (await http("POST", records, { headers: agent, json: { title, status } })).json?.id;
  let survivor;
  let keyedBefore;

  console.log("approval");
  {
    const asked = await op("wipe", { why: "spring" });
    const id = asked.approval?.id;
    check("an agent's destructive call waits for a person", [asked.status, asked.code, asked.operation, asked.approval?.status, "approvalKey" in asked], [428, "approval_required", "wipe", "pending", false]);
    ok("…with the link where the person decides it", typeof id === "string" && id.startsWith("apr_") && asked.approval?.url === `${base}/_a2app/account#approval=${id}`);
    check("…saying what to do", asked.message, `"wipe" needs a person's approval before it runs. Send the person this link to approve it: ${asked.approval?.url} Once they approve, it runs: make the same call again to get its result.`);
    ok("…for a day", Math.abs(Date.parse(asked.approval?.expiresAt) - Date.now() - 86_400_000) < 120_000);
    check("…and previews nothing it has no preview for", ["preview" in asked, "previewOperation" in asked], [false, false]);
    check("asking again finds the same request", (await op("wipe", { why: "spring" })).approval?.id, id);
    const keyed = await http("POST", `${base}/api/ops/wipe`, { headers: { ...asker, "X-A2App-Approval": "anything" }, json: { why: "spring" } });
    check("an approval key sent with the call is nothing", [keyed.status, keyed.json?.approval?.id], [428, id]);
    const other = await op("wipe", { why: "else" });
    ok("other arguments are another request", typeof other.approval?.id === "string" && other.approval.id !== id);
    check("an agent cannot decide it", [(await decide(id, true, asker)).status, (await decide(id, true, asker)).code], [403, "not_a_person"]);
    check("…and sees its own requests", ((await http("GET", `${base}/api/_a2app/approvals`, { headers: asker })).json?.approvals ?? []).map((a) => a.id).sort(), [id, other.approval?.id].sort());
    const second = await http("POST", `${base}/api/_a2app/credentials`, { headers: own, json: { agentName: "another agent", scopes: ["*"] } });
    const another = { "X-A2App-Token": second.json?.token };
    check("another agent does not see it", [(await approvalOf(id, another)).code, (await http("GET", `${base}/api/_a2app/approvals`, { headers: another })).json?.approvals], ["approval_not_found", []]);
    check("…nor does a program with no credential", (await http("GET", `${base}/api/_a2app/approvals`)).json?.code, "agent_token_required");
    const shown = await approvalOf(id);
    check("the View reads it: what was asked, by whom", [shown.approval?.operation, shown.approval?.args, shown.approval?.agentName, shown.approval?.principal, shown.approval?.status], ["wipe", { why: "spring" }, "asking agent", "owner", "pending"]);
    ok("…and lists what waits for the person", ((await http("GET", `${base}/api/_a2app/approvals?status=pending`, { headers: own })).json?.approvals ?? []).some((a) => a.id === id));
    check("a decision is approve: true or false", (await decide(id, "yes")).code, "usage");
    const approved = await decide(id, true);
    check("the person approves, and it runs as the agent, with what it sent", [approved.status, approved.approval?.status, approved.approval?.result, approved.approval?.decidedBy, typeof approved.approval?.decidedAt], [200, "done", { wiped: true, args: { why: "spring" } }, "Owner", "string"]);
    check("a decided request is not decided again", [(await decide(id, false)).status, (await decide(id, false)).code], [409, "approval_decided"]);
    const collect = await op("wipe", { why: "spring" });
    check("the agent's same call collects the result", [collect.status, collect.ok, collect.result, collect.approval?.status, collect.approval?.id], [200, true, { wiped: true, args: { why: "spring" } }, "done", id]);
    const anew = await op("wipe", { why: "spring" });
    check("…once: the next one asks anew", [anew.status, anew.approval?.status, anew.approval?.id !== id], [428, "pending", true]);
    check("a person declines", (await decide(other.approval?.id, false, agent)).approval?.status, "declined");
    const declined = await op("wipe", { why: "else" });
    check("…and the agent is told so, and it did not run", [declined.status, declined.code, declined.message, declined.approval?.status], [403, "approval_declined", 'Owner declined "wipe". It did not run.', "declined"]);
    check("…once", (await op("wipe", { why: "else" })).status, 428);
    check("the View's own call runs without asking", (await op("wipe", { why: "own" }, own)).result, { wiped: true, args: { why: "own" } });
    check("…and so does the admin credential's", (await op("wipe", { why: "own" }, agent)).result, { wiped: true, args: { why: "own" } });
    check("bad arguments are refused before anyone is asked", (await op("wipe", { nope: 1 })).code, "unknown_field");
    const ghost = await op("ghost");
    check("an operation with no runner is 501 before anyone is asked", [ghost.status, ghost.code], [501, "not_implemented"]);
    const late = await op("wipe", { why: "late" }, another);
    await http("DELETE", `${base}/api/_a2app/credentials/${second.json?.credential?.credentialId}`, { headers: own });
    const ended = await decide(late.approval?.id, true);
    check("a credential that ended before the approval runs nothing", [ended.approval?.status, ended.approval?.error?.code], ["failed", "credential_revoked"]);

    const one = await task("one", "done");
    const first = await op("clear-done");
    check("a preview shows what the call would do", [first.status, first.preview, first.previewOperation, "previewOmitted" in first], [428, { tasks: [{ id: one, title: "one" }] }, "list-done", false]);
    const two = await task("two", "done");
    const stale = await decide(first.approval?.id, true);
    check("one more done: approving runs nothing", [stale.approval?.status, (await http("GET", `${records}/${one}`)).status], ["changed", 200]);
    check("…and the request shows what it would do now, by id", stale.approval?.preview?.tasks?.map((t) => t.id), [one, two].sort());
    const fresh = await op("clear-done");
    check("asked again, it is a new request showing both", [fresh.status, fresh.approval?.id !== first.approval?.id, fresh.preview?.tasks?.length], [428, true, 2]);
    await http("PATCH", `${records}/${await task("unrelated", "todo")}`, { headers: agent, json: { title: "unrelated, renamed" } });
    const ran = await decide(fresh.approval?.id, true);
    check("unrelated writes do not end a request: approved, it runs", [ran.approval?.status, ran.approval?.result], ["done", { removed: 2 }]);
    check("…which ran", [(await http("GET", `${records}/${one}`)).status, (await http("GET", `${records}/${two}`)).status], [404, 404]);
    check("…and the agent collects it", (await op("clear-done")).result, { removed: 2 });
    survivor = await op("clear-done");

    const withArgs = await op("purge", { mode: "x", why: "y" });
    check("the preview takes the call's own arguments, run as the agent", withArgs.preview, { mode: "x", as: "owner" });
    check("…and approved, the call takes all of them, as the agent", (await decide(withArgs.approval?.id, true)).approval?.result, { purged: true, args: { mode: "x", why: "y" }, as: "owner" });
    const narrow = await http("POST", `${base}/api/_a2app/credentials`, { headers: own, json: { agentName: "narrow", scopes: ["op:purge"] } });
    const purger = { "X-A2App-Token": narrow.json?.token };
    check("the destructive operation's scope is enough to be shown", (await op("purge", {}, purger)).preview, { mode: null, as: "owner" });
    check("…though not to run the preview by itself", (await op("purge-list", {}, purger)).code, "insufficient_scope");
    const refused = await op("purge", { mode: "refuse" });
    check("a preview that refuses is the answer, and nobody is asked", [refused.status, refused.code, refused.retry, "approval" in refused], [503, "upstream_down", true, false]);
    const crashed = await op("purge", { mode: "boom" });
    check("…and one that throws", [crashed.status, crashed.code, /preview of "purge"/.test(crashed.message)], [500, "operation_failed", true]);
    const moving = await op("purge", { mode: "moving" });
    check("a preview that moves by itself never matches", (await decide(moving.approval?.id, true)).approval?.status, "changed");
    const long = await op("purge", { mode: "long" });
    ok("a long preview is cut to the describe budget", JSON.stringify(long.preview).length <= 5000 && long.preview?.total === 400 && long.preview.rows.length + long.previewOmitted === 400);
    check("a preview that writes is shown", (await op("purge", { mode: "write" })).preview?.mode, "write");
    check("…and what it wrote is rolled back", (await http("GET", `${records}?filter=${encodeURIComponent('title = "written by a preview"')}`)).json?.items?.length, 0);
  }

  console.log("many in one call");
  {
    const counted = await http("POST", `${base}/api/ops/count-tasks`, { json: { items: [{}, {}] } });
    check("items run an operation once each, in one call", [counted.status, counted.json?.ok, counted.json?.operation, counted.json?.results?.length, "result" in (counted.json ?? {})], [200, true, "count-tasks", 2, false]);
    const a = await task("batch a", "todo");
    const b = await task("batch b", "todo");
    const c = await task("batch c", "todo");
    const both = await http("POST", `${base}/api/ops/complete-task`, { headers: agent, json: { items: [{ task: a }, { task: b }] } });
    check("…each item its own call", [both.status, both.json?.results?.map((r) => r.task)], [200, [a, b]]);
    const unchecked = await http("POST", `${base}/api/ops/complete-task`, { headers: agent, json: { items: [{ task: c }, {}] } });
    check("every item is checked before any runs", [unchecked.status, unchecked.json?.code, unchecked.json?.item, /^Item 1: /.test(unchecked.json?.message ?? ""), unchecked.json?.violations?.[0]?.item], [400, "missing_required", 1, true, 1]);
    check("…so none ran", (await http("GET", `${records}/${c}`)).json?.status, "todo");
    const blocked = await http("POST", `${base}/api/ops/complete-task`, { headers: agent, json: { items: [{ task: c }, { task: a }] } });
    check("an item its record refuses stops them all, naming it", [blocked.status, blocked.json?.code, blocked.json?.item, blocked.json?.record, /^Item 1: /.test(blocked.json?.message ?? ""), (await http("GET", `${records}/${c}`)).json?.status], [409, "operation_blocked", 1, a, true, "todo"]);
    const bad = [await http("POST", `${base}/api/ops/count-tasks`, { json: { items: "two" } }), await http("POST", `${base}/api/ops/count-tasks`, { json: { items: [] } }), await http("POST", `${base}/api/ops/count-tasks`, { json: { items: [1] } })];
    check("items that are not a list of objects are refused", bad.map((r) => [r.status, r.json?.field]), [[400, "items"], [400, "items"], [400, "items"]]);
    const partial = await http("POST", `${base}/api/ops/purge-list`, { json: { items: [{ mode: "x" }, { mode: "refuse" }, { mode: "y" }] } });
    check("the first item that fails stops the rest, saying what ran", [partial.status, partial.json?.code, partial.json?.item, partial.json?.operation, partial.json?.results, /^Item 1: /.test(partial.json?.message ?? ""), partial.json?.retry], [503, "upstream_down", 1, "purge-list", [{ mode: "x", as: "owner" }], true, true]);
    const twice = [0, 1].map(() => ({ ...agent, "Idempotency-Key": "batch-key-1" }));
    const keyedRuns = [];
    for (const headers of twice) keyedRuns.push((await http("POST", `${base}/api/ops/count-tasks`, { headers, json: { items: [{}, {}] } })).json?.code ?? "ran");
    check("an idempotency key covers the whole batch", keyedRuns, ["ran", "duplicate_request"]);
    const asked = await op("wipe", { items: [{ why: "a" }, { why: "b" }] });
    check("a destructive batch is one request", [asked.status, asked.approval?.status], [428, "pending"]);
    check("…whose arguments are the batch", (await approvalOf(asked.approval?.id)).approval?.args, { items: [{ why: "a" }, { why: "b" }] });
    check("approving runs every item", (await decide(asked.approval?.id, true)).approval?.result, [{ wiped: true, args: { why: "a" } }, { wiped: true, args: { why: "b" } }]);
    const got = await op("wipe", { items: [{ why: "a" }, { why: "b" }] });
    check("…and the agent collects the results", [got.status, got.results?.length, "result" in got], [200, 2, false]);
    check("a batch's preview is one answer per item", (await op("purge", { items: [{ mode: "x" }, { mode: "y" }] })).preview, [{ mode: "x", as: "owner" }, { mode: "y", as: "owner" }]);
    // Done tasks would change what the request opened before this section
    // (`survivor`) would do.
    for (const id of [a, b, c]) await http("DELETE", `${records}/${id}`, { headers: agent });
  }

  console.log("what an agent reads before it acts");
  {
    const describe = async (path, headers = agent) => (await http("GET", `${base}/api/_a2app/describe${path}`, { headers })).json;
    const planning = await describe("/planning");
    const row = (level, name) => (level?.operations ?? []).find((o) => o.name === name);
    check("a module shows each of its own operations as the line that calls it", [row(planning, "purge")?.signature, row(planning, "clear-done")?.signature, row(planning, "clear-done")?.destructive, row(planning, "list-done")?.readOnly], ["[--mode <string>] [--why <string>]", "", true, true]);
    check("…in the reference's shape", Object.keys(row(planning, "clear-done") ?? {}).sort(), ["destructive", "name", "signature", "summary"]);
    check("…and the moves to an entity and to one operation in full", planning?.next, ["describe/planning/{entity}", "describe/planning/{operation}"]);
    ok("…within the describe budget", JSON.stringify(planning).length <= 5000 && planning?.truncated === undefined);
    const narrowed = await http("POST", `${base}/api/_a2app/credentials`, { headers: own, json: { agentName: "narrow reader", scopes: ["data:tasks:read", "op:count-tasks"] } });
    const narrow = { "X-A2App-Token": narrowed.json?.token };
    const seen = await describe("/planning", narrow);
    check("an operation outside the grant stays, with the reason", [row(seen, "clear-done")?.blocked, row(seen, "count-tasks")?.blocked], ["not in your grant (op:clear-done): ask the person for it", undefined]);
    check("?all=true is names only", (await describe("/planning?all=true")).operations?.map((o) => Object.keys(o).sort()), Array(8).fill(["destructive", "name"]));
    const clear = await describe("/planning/clear-done");
    check("an operation opens as its own level", [clear?.level, clear?.path, clear?.name, clear?.description, clear?.destructive, clear?.preview, clear?.signature, clear?.next], ["operation", "planning/clear-done", "clear-done", "Delete every task whose status is done.", true, "list-done", "", ["planning clear-done", "describe/planning"]]);
    const complete = await describe("/planning/complete-task");
    check("an entity's operation opens too, and points at its record", [complete?.entity, complete?.params?.task, complete?.signature, complete?.appliesWhen, complete?.next?.[0]], ["tasks", { type: "ref", entity: "tasks", required: true }, "--task <ref:tasks>", { field: "status", ne: "done" }, "describe/planning/tasks/{id}"]);
    check("…with the reason when it is outside the grant", (await describe("/planning/complete-task", narrow))?.blocked, "not in your grant (op:complete-task): ask the person for it");
    check("an entity is still an entity", (await describe("/planning/tasks"))?.level, "entity");
    const nope = await http("GET", `${base}/api/_a2app/describe/planning/nope`, { headers: agent });
    check("a name that is neither says so", [nope.status, nope.json?.code, nope.json?.message], [404, "unknown_entity", 'No entity or operation "nope" in module "planning".']);
    check("an entity's screen shows an operation outside the grant", ((await describe("/planning/tasks", narrow))?.operations ?? []).find((o) => o.name === "complete-task")?.blocked, "not in your grant (op:complete-task): ask the person for it");
    const recordRow = ((await describe(`/planning/tasks/${welcome.id}`, narrow))?.operations ?? []).find((o) => o.name === "request-triage");
    check("…and a record's, as not available", [recordRow?.available, recordRow?.blocked], [false, "not in your grant (op:request-triage): ask the person for it"]);

    const manualFile = join(dir, "AGENT_APP.md");
    const manualText = readFileSync(manualFile, "utf8");
    const root = await describe("");
    check("the root names the manual first", root?.next, ["describe/manual", "describe/{module}", "describe?find={term}"]);
    check("…and says how to run many in one call", typeof root?.conventions?.many, "string");
    const manual = await describe("/manual");
    check("the manual is the app's AGENT_APP.md, whole", [manual?.level, manual?.app, manual?.text, manual?.chars, manual?.next, "truncated" in (manual ?? {})], ["manual", root?.app, manualText, manualText.length, ["describe"], false]);
    check("…the same over MCP", (await tool("describe", { path: "manual" })).answer, manual);
    const before = "# Long\n\n" + "a".repeat(11_000) + "\n";
    const whole = before + "\n## Later\n\n" + "b".repeat(3000) + "\n";
    writeFileSync(manualFile, whole);
    const cut = await describe("/manual");
    check("a long manual is cut at the last section heading that fits", [cut?.text, cut?.chars, cut?.truncated, cut?.next], [before.trimEnd(), whole.length, whole.length - before.trimEnd().length, ["describe/manual?all=true", "describe"]]);
    const all = await describe("/manual?all=true");
    check("…and ?all=true returns it whole", [all?.text, "truncated" in (all ?? {}), all?.next], [whole, false, ["describe"]]);
    writeFileSync(manualFile, "  \n");
    check("an app with no manual names none", [(await describe(""))?.next?.[0], (await describe("/manual"))?.text, (await describe("/manual"))?.chars], ["describe/{module}", null, 0]);
    writeFileSync(manualFile, manualText);

    check("whoami writes everything as *", (await http("GET", `${base}/api/_a2app/whoami`, { headers: agent })).json?.scopes, ["*"]);
    check("…and lists a narrower grant", (await http("GET", `${base}/api/_a2app/whoami`, { headers: narrow })).json?.scopes, ["data:tasks:read", "op:count-tasks"]);
    await http("DELETE", `${base}/api/_a2app/credentials/${narrowed.json?.credential?.credentialId}`, { headers: own });
  }

  console.log("the app a call names");
  {
    const naming = (method, path, meant, extra = {}) => http(method, base + path, { headers: { ...agent, "X-A2App-App": meant, ...extra.headers }, json: extra.json });
    const refused = await naming("GET", "/api/_a2app/whoami", "someone-else");
    check("a call for another app is refused", [refused.status, refused.json?.code, refused.json?.expected, refused.json?.actual], [409, "app_mismatch", "someone-else", appId]);
    const native = [];
    for (const path of ["/api/collections/tasks/records", "/api/realtime", "/api/files/tasks/a/b.png"]) native.push((await naming("GET", path, "x")).json?.code);
    native.push((await naming("POST", "/api/batch", "x", { json: { requests: [] } })).json?.code);
    check("…on PocketBase's own routes too", native, Array(4).fill("app_mismatch"));
    const write = await naming("POST", "/api/collections/tasks/records", "x", { json: { title: "meant for another app" } });
    check("…and writes nothing", [write.json?.code, (await http("GET", `${records}?filter=${encodeURIComponent('title = "meant for another app"')}`)).json?.items?.length], ["app_mismatch", 0]);
    check("…operations included", (await naming("POST", "/api/ops/count-tasks", "x", { json: {} })).json?.code, "app_mismatch");
    check("after the Host check", (await rawGet("/api/_a2app/whoami", { Host: "evil.example", "X-A2App-App": "x" })).json?.code, "forbidden_host");
    check("…and before the origin's", (await naming("GET", "/api/_a2app/whoami", "x", { headers: { Origin: "http://evil.example" } })).json?.code, "app_mismatch");
    check("one that names this app is answered", (await naming("GET", "/api/_a2app/whoami", appId)).status, 200);
    check("…and identity whatever is named", (await naming("GET", "/api/_a2app", "x")).json?.app?.id, appId);
  }

  console.log("MCP");
  {
    const id = (await http("GET", `${base}/api/_a2app`)).json;
    const post = (headers, json) => http("POST", base + id.mcpUrl, { headers, json });
    check("identity publishes the order and where MCP is", [id?.transports, id?.mcpUrl], [["cli", "mcp", "http"], `/api/_a2app/mcp/${appId}`]);
    const spec = JSON.parse(readFileSync(join(repo, "spec", "v0_2", "mcp-tools.json"), "utf8"));
    const listed = (await rpc("tools/list")).json?.result;
    check("the ten tools, word for word the spec's", listed?.tools, spec);
    check("…in the stateless shape", [listed?.resultType, listed?.cacheScope, listed?._meta?.["io.modelcontextprotocol/serverInfo"]?.name], ["complete", "public", id.app.name]);
    const note = await post(agent, { jsonrpc: "2.0", method: "notifications/initialized" });
    check("a notification: 202, with no body", [note.status, note.text], [202, ""]);
    const hello = await post(agent, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    check("a handshake client, without a session", [hello.json?.result?.protocolVersion, hello.headers.get("mcp-session-id")], ["2025-06-18", null]);
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      const r = await http(method, base + id.mcpUrl, { headers: agent });
      check(`${method}: POST only`, [r.status, r.headers.get("allow"), r.json?.code], [405, "POST", "usage"]);
    }
    check("the address without an app is not the endpoint", (await http("POST", `${base}/api/_a2app/mcp`, { headers: agent, json: {} })).status, 404);

    /* the pin */
    const other = await tool("delete_record", { entity: "tasks", id: welcome.id }, { path: "/api/_a2app/mcp/someone-else" });
    check("an address for another app is refused", [other.status, other.error?.code, other.error?.data?.code, other.error?.data?.expected, other.error?.data?.actual], [409, 409, "app_mismatch", "someone-else", appId]);
    check("…and did nothing", (await http("GET", `${records}/${welcome.id}`)).status, 200);

    /* the body */
    const text = (body, headers = agent) => http("POST", base + id.mcpUrl, { headers: { ...headers, "Content-Type": "application/json" }, body });
    check("a body that is not JSON", [(await text("{")).status, (await text("{")).json?.error?.code, (await text("")).json?.error?.code], [400, -32700, -32700]);
    check("a batch", (await text('[{"jsonrpc":"2.0","id":1,"method":"ping"}]')).json?.error?.code, -32600);
    // Goja's JSON.parse would end the process on this one.
    const deep = await text("[".repeat(4_000_000), {});
    check("a body nested too deep to read", [deep.status, deep.json?.error?.code], [400, -32700]);
    check("…and the app is still there", (await http("GET", `${base}/api/_a2app`)).status, 200);
    const oversized = await new Promise((done) => {
      const req = request({ host: "127.0.0.1", port, path: id.mcpUrl, method: "POST", headers: { ...agent, "Content-Length": 6 * 1024 * 1024 } }, (res) => {
        done(res.statusCode);
        req.destroy();
      });
      req.on("error", () => done(0));
      req.flushHeaders();
    });
    check("a body past 5 MiB is refused", oversized, 413);

    /* the caller */
    const stranger = await rpc("tools/list", {}, { token: "a2a_not_ours" });
    check("a credential it never issued", [stranger.status, stranger.json?.code, stranger.headers.get("www-authenticate")], [401, "credential_invalid", 'Bearer realm="a2app", error="invalid_token"']);
    const su = JSON.parse(readFileSync(join(dir, ".superuser"), "utf8"));
    const login = await http("POST", `${base}/api/collections/_superusers/auth-with-password`, { json: { identity: su.email, password: su.password } });
    check("(the superuser signs in to PocketBase)", login.status, 200);
    const pocketbase = await rpc("tools/call", { name: "create_record", arguments: { entity: "tasks", fields: { title: "x" } } }, { token: login.json?.token });
    check("a PocketBase login is not a credential here", [pocketbase.status, pocketbase.json?.code], [401, "credential_invalid"]);
    check("…nor an agent credential a login on PocketBase's routes", (await http("POST", records, { headers: { Authorization: `Bearer ${token}` }, json: { title: "x" } })).json?.code, "agent_token_required");
    check("the credential as X-A2App-Token", (await tool("whoami", {}, { token: null, headers: agent })).answer?.credentialId, "cred_local");
    const bare = await tool("create_record", { entity: "tasks", fields: { title: "x" } }, { token: null });
    check("with no credential a read answers and a write does not", [(await tool("describe", {}, { token: null })).answer?.level, bare.status, bare.isError, bare.answer?.code], ["root", 200, true, "agent_token_required"]);
    const page = await tool("create_record", { entity: "tasks", fields: { title: "x" } }, { token: null, headers: { ...own, "Sec-Fetch-Site": "same-origin" } });
    check("the app's own page has no standing here", page.answer?.code, "agent_token_required");
    check("a page from elsewhere is refused", (await rpc("tools/list", {}, { headers: { Origin: "http://evil.example" } })).json?.code, "forbidden_origin");
    check("another host name is refused", (await rawRequest("POST", id.mcpUrl, { Host: "evil.example" }, { jsonrpc: "2.0", id: 1, method: "ping" })).json?.code, "forbidden_host");
    check("a call that names another app is refused", (await rpc("tools/list", {}, { headers: { "X-A2App-App": "someone-else" } })).json?.code, "app_mismatch");
    const me = (await tool("whoami")).answer;
    check("whoami: the app, the caller and what they see", [me?.app?.id, me?.principal, me?.schemaVersion, me?.context], [appId, "owner", id.schemaVersion, { view: null, selected: [] }]);

    /* it is the same request */
    check("describe is the answer HTTP gives", (await tool("describe", { path: "planning/tasks" })).answer, (await http("GET", `${base}/api/_a2app/describe/planning/tasks`, { headers: agent })).json);
    const guarded = await tool("create_record", { entity: "tasks", fields: { title: "x", nope: 1 } });
    const overHttp = await http("POST", records, { headers: agent, json: { title: "x", nope: 1 } });
    const untimed = (a) => ({ ...a, message: String(a?.message).replace(/Server time is \S+/, "") });
    check("PocketBase's own refusal of a record, unchanged", [guarded.isError, untimed(guarded.answer)], [true, untimed(overHttp.json)]);
    ok("…which names the rule", /unknown_field/.test(guarded.answer?.message));
    const notes = 'a "b" \\ \n é 𝔞';
    const made = await tool("create_record", { entity: "tasks", fields: { title: "över MCP", notes, status: "todo" } });
    check("create_record", [made.isError, made.answer?.title, made.answer?.notes, made.answer?.owner], [false, "över MCP", notes, "owner"]);
    check("list_records: a filter", (await tool("list_records", { entity: "tasks", filter: 'title = "över MCP"', sort: "-created", perPage: 5 })).answer?.items?.map((r) => r.id), [made.answer?.id]);
    check("update_record", (await tool("update_record", { entity: "tasks", id: made.answer?.id, fields: { title: "changed" } })).answer?.title, "changed");
    check("get_record", (await tool("get_record", { entity: "tasks", id: made.answer?.id })).answer?.title, "changed");
    const gone = await tool("delete_record", { entity: "tasks", id: made.answer?.id });
    check("delete_record", [gone.isError, gone.answer, (await http("GET", `${records}/${made.answer?.id}`)).status], [false, null, 404]);
    const reader = await http("POST", `${base}/api/_a2app/credentials`, { headers: own, json: { agentName: "mcp reader", scopes: ["data:tasks:read", "op:count-tasks"] } });
    const beyond = await tool("create_record", { entity: "tasks", fields: { title: "x" } }, { token: reader.json?.token });
    check("scopes hold", [beyond.isError, beyond.answer?.code, beyond.answer?.required], [true, "insufficient_scope", "data:tasks:write"]);

    /* no argument reaches another route */
    check("a describe path can't be walked out of", (await tool("describe", { path: "../../ops/clear-done" })).answer?.code, "unknown_module");
    const before = (await http("GET", records)).json?.totalItems;
    for (const [name, args] of [
      ["get_record", { entity: "tasks", id: ".." }],
      ["get_record", { entity: "..", id: "x" }],
      ["get_record", { entity: "tasks", id: "../../../_a2app/whoami" }],
      ["get_record", { entity: "tasks/records/x?", id: "." }],
      ["delete_record", { entity: "tasks", id: "%2e%2e" }],
      ["tasks", { action: "get", id: ".." }],
      ["run_operation", { operation: "../_a2app/auth/device" }],
      ["describe", { path: "a/b/c/d/e" }],
    ]) {
      const r = await tool(name, args);
      check(`${name} ${JSON.stringify(args)} goes nowhere`, [r.status, r.isError, r.answer !== null && typeof r.answer === "object"], [200, true, true]);
    }
    check("…and did nothing", (await http("GET", records)).json?.totalItems, before);
    // The request is made to the address the app bound, not to a Host it was sent.
    const heard = [];
    const trap = createHttpServer((req, res) => (heard.push(req.url), res.end("{}")));
    await new Promise((r) => trap.listen(0, "127.0.0.1", r));
    const lured = await rawRequest("POST", id.mcpUrl, { Host: `127.0.0.1:${trap.address().port}`, ...agent }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } });
    check("…nor does a Host header lead a call out of the app", [lured.json?.result?.isError, heard], [false, []]);
    trap.close();

    /* operations, approval and keys */
    check("query_operation runs a read-only one", (await tool("query_operation", { operation: "list-done" })).answer?.ok, true);
    check("…and no other", (await tool("query_operation", { operation: "wipe" })).answer?.code, "not_read_only");
    const kept = (await http("POST", records, { headers: agent, json: { title: "kept", status: "done" } })).json?.id;
    const hidden = await tool("query_operation", { operation: "clear%2Ddone" });
    check("…under an encoded name, which is another name, and it runs nothing", [hidden.isError, hidden.answer?.code, (await http("GET", `${records}/${kept}`)).status], [true, "unknown_operation", 200]);
    const twice = await tool("query_operation", { operation: "clear%252Ddone" });
    check("…nor encoded twice", [twice.answer?.code, (await http("GET", `${records}/${kept}`)).status], ["unknown_operation", 200]);
    await http("DELETE", `${records}/${kept}`, { headers: agent });
    const asAsker = { token: asker["X-A2App-Token"] };
    const asked = await tool("run_operation", { operation: "wipe", args: { why: "mcp" } }, asAsker);
    check("a destructive operation waits for a person, with the link", [asked.isError, asked.answer?.code, asked.answer?.approval?.url], [true, "approval_required", `${base}/_a2app/account#approval=${asked.answer?.approval?.id}`]);
    check("…the request HTTP finds", (await op("wipe", { why: "mcp" })).approval?.id, asked.answer?.approval?.id);
    check("run_operation takes no approval", (await tool("run_operation", { operation: "wipe", args: { why: "mcp" }, approval: "k" }, asAsker)).answer?.code, "usage");
    await decide(asked.answer?.approval?.id, true);
    check("approved by the person, the same call collects the result", (await tool("run_operation", { operation: "wipe", args: { why: "mcp" } }, asAsker)).answer?.result, { wiped: true, args: { why: "mcp" } });
    check("the admin credential's own call runs without asking", (await tool("run_operation", { operation: "wipe", args: { why: "own" } })).answer?.result, { wiped: true, args: { why: "own" } });
    check("a preview is shown", (await tool("run_operation", { operation: "purge" }, asAsker)).answer?.preview, { mode: null, as: "owner" });
    check("many in one call", (await tool("run_operation", { operation: "count-tasks", args: { items: [{}, {}] } })).answer?.results?.length, 2);
    const subject = await tool("create_record", { entity: "tasks", fields: { title: "to triage", status: "todo" } });
    const triage = { operation: "request-triage", args: { task: subject.answer?.id }, idempotencyKey: "mcp-1" };
    const once = await tool("run_operation", triage);
    check("an idempotency key", [once.isError, (await tool("run_operation", triage)).answer?.code], [false, "duplicate_request"]);
    const sticky = { headers: { "Idempotency-Key": "stuck" } };
    const counted = [await tool("query_operation", { operation: "count-tasks" }, sticky), await tool("query_operation", { operation: "count-tasks" }, sticky)];
    check("…sent as a header on every call is not one", counted.map((r) => r.isError), [false, false]);

    /* tasks */
    const job = once.answer?.result?.queued;
    ok("tasks list: what is waiting", (await tool("tasks", { action: "list" })).answer?.tasks?.some((t) => t.id === job));
    check("tasks claim", (await tool("tasks", { action: "claim", id: job })).answer?.status, "working");
    check("tasks progress", (await tool("tasks", { action: "progress", id: job, step: "reading", percent: 40 })).answer?.progress, { step: "reading", percent: 40 });
    check("tasks complete", (await tool("tasks", { action: "complete", id: job, status: "completed", result: { summary: "ok" } })).answer?.status, "completed");
    check("a task id that would leave its place does not", (await tool("tasks", { action: "get", id: `${job}/credential` })).answer?.code, "task_not_found");

    // Every call nests a request in a request. Far more of them at once than the
    // pool has hook runtimes (40), and none waits on another for ever.
    const many = await Promise.all(Array.from({ length: 120 }, (_, i) => (i % 2 ? tool("whoami") : tool("list_records", { entity: "tasks", perPage: 1 }))));
    check("120 calls at once are all answered", many.filter((r) => r.isError === false).length, 120);
  }

  console.log("idempotency");
  {
    const headers = { ...agent, "Idempotency-Key": "e2e-key-1" };
    const once = await http("POST", `${base}/api/ops/request-triage`, { headers, json: { task: second.id } });
    check("a keyed call runs", once.status, 200);
    const again = await http("POST", `${base}/api/ops/request-triage`, { headers, json: { task: second.id } });
    check("…and its replay is refused", [again.status, again.json?.code], [409, "duplicate_request"]);
    const boom = { ...agent, "Idempotency-Key": "e2e-key-2" };
    const thrown = [];
    for (let i = 0; i < 2; i++) thrown.push((await http("POST", `${base}/api/ops/explode`, { headers: boom, json: {} })).status);
    check("a call that threw does not use up its key", thrown, [500, 500]);
  }

  console.log("idempotent record writes");
  {
    const create = (key, json, headers = agent, at = records) => http("POST", at, { headers: key ? { ...headers, "Idempotency-Key": key } : headers, json });
    const change = (id, key, json, headers = agent) => http("PATCH", `${records}/${id}`, { headers: { ...headers, "Idempotency-Key": key }, json });
    const titled = async (title) => (await http("GET", `${records}?filter=${encodeURIComponent(`title = "${title}"`)}`)).json?.items ?? [];
    const named = (r) => [r.status, r.json?.status, r.json?.code, r.json?.id, r.json?.data?.code, r.json?.data?.id];
    const duplicateOf = (id) => [409, 409, "duplicate_request", id, "duplicate_request", id];

    const first = await create("rec-1", { title: "keyed" });
    check("a keyed create is made", [first.status, first.json?.title], [200, "keyed"]);
    ok("…and serves nothing of the key", !JSON.stringify(first.json).includes("rec-1") && !JSON.stringify(first.json).includes("keyedWrite"));
    check("its replay is refused, naming the record", named(await create("rec-1", { title: "keyed" })), duplicateOf(first.json?.id));
    check("…before the guard: whatever the body", named(await create("rec-1", { nope: 1 })), duplicateOf(first.json?.id));
    check("…under the collection's id too", named(await create("rec-1", { title: "keyed" }, agent, `${base}/api/collections/${first.json?.collectionId}/records`)), duplicateOf(first.json?.id));
    check("…so there is one", (await titled("keyed")).length, 1);
    check("another key is another write", (await create("rec-2", { title: "keyed" })).status, 200);
    check("no key is none", [(await create(null, { title: "unkeyed" })).status, (await create(null, { title: "unkeyed" })).status], [200, 200]);

    const readers = await http("POST", `${base}/api/_a2app/credentials`, { headers: own, json: { agentName: "keyed reader", scopes: ["data:tasks:read"] } });
    const reader = { "X-A2App-Token": readers.json?.token };
    check("a replay is answered only to a caller who may write", [(await create("rec-1", { title: "x" }, reader)).json?.code, (await create("rec-1", { title: "x" }, {})).json?.code], ["insufficient_scope", "agent_token_required"]);
    check("…and a refused caller uses no key", [(await create("rec-3", { title: "refused" }, reader)).status, (await create("rec-3", { title: "refused" })).status], [403, 200]);
    check("the View's own writes: keyed, and not", [(await create("rec-view", { title: "view" }, own)).status, (await create("rec-view", { title: "view" }, own)).json?.code, (await create(null, { title: "view" }, own)).status], [200, "duplicate_request", 200]);

    /* an update's key is the record's */
    const patched = await change(first.json?.id, "rec-1", { status: "doing" });
    check("the create's key is free for an update", [patched.status, patched.json?.status], [200, "doing"]);
    check("…whose replay is refused, naming the record", named(await change(first.json?.id, "rec-1", { status: "done" })), duplicateOf(first.json?.id));
    check("…and changed nothing", (await http("GET", `${records}/${first.json?.id}`)).json?.status, "doing");
    check("…while another record's is its own", (await change(welcome.id, "rec-1", { status: "todo" })).status, 200);
    const same = [await change(first.json?.id, "rec-same", { status: "doing" }), await change(first.json?.id, "rec-same", { status: "doing" })];
    check("an update that changes nothing is still a write", same.map((r) => r.status), [200, 409]);

    /* a write that fails uses no key */
    check("a write the guard refuses does not use its key", [(await create("rec-4", { title: "guarded", nope: 1 })).status, (await create("rec-4", { title: "guarded" })).status], [400, 200]);
    check("…nor one PocketBase refuses", [(await create("rec-5", { title: "" })).status, (await create("rec-5", { title: "validated" })).status], [400, 200]);
    const late = [await create("rec-6", { title: "refused late" }), await create(null, { title: "refused late" })];
    check("…nor one refused at the statement itself, which says what it says without a key", [late[0].status, late[0].json, (await create("rec-6", { title: "in time" })).status], [late[1].status, late[1].json, 200]);
    await create(null, { title: "has the notes", notes: "taken" });
    const unique = [await create("rec-7", { title: "unique", notes: "taken" }), await create(null, { title: "unique", notes: "taken" })];
    check("…nor one a unique index refuses", [unique[0].status, unique[0].json, (await create("rec-7", { title: "unique", notes: "free" })).status], [400, unique[1].json, 200]);
    check("…nor an update that fails", [(await change(welcome.id, "rec-8", { notes: "taken" })).status, (await change(welcome.id, "rec-8", { notes: "" })).status, (await change(welcome.id, "rec-8", { notes: "" })).status], [400, 200, 409]);
    check("…nor one of a record that is not there", [(await change("nosuchrecord000", "rec-9", { status: "todo" })).status, (await change("nosuchrecord000", "rec-9", { status: "todo" })).status], [404, 404]);

    /* an app's own hooks */
    check("a hook that writes through $app does not wait on a keyed write", [(await create("rec-10", { title: "hooked" })).status, (await titled("by a hook")).length], [200, 1]);
    const after = await create("rec-11", { title: "seen after" });
    check("a hook that saves the record again, after it, is not a replay", [after.status, (await titled("seen after"))[0]?.notes], [200, "after false"]);

    /* at once */
    const raced = await Promise.all(Array.from({ length: 12 }, () => create("rec-12", { title: "raced" })));
    const won = raced.filter((r) => r.status === 200);
    check("of twelve at once with one key, one is made", [won.length, (await titled("raced")).length], [1, 1]);
    check("…and the rest name it", raced.filter((r) => r.status !== 200).map(named), Array(11).fill(duplicateOf(won[0]?.json?.id)));

    /* over MCP: one key, one table */
    const made = await tool("create_record", { entity: "tasks", fields: { title: "by mcp" }, idempotencyKey: "rec-13" });
    const again = await tool("create_record", { entity: "tasks", fields: { title: "by mcp" }, idempotencyKey: "rec-13" });
    check("create_record: a replay is refused, naming the record", [made.isError, again.isError, again.answer?.code, again.answer?.id], [false, true, "duplicate_request", made.answer?.id]);
    check("…and over HTTP, where the key is the same key", named(await create("rec-13", { title: "by mcp" })), duplicateOf(made.answer?.id));
    check("…and the other way round", (await tool("create_record", { entity: "tasks", fields: { title: "keyed" }, idempotencyKey: "rec-1" })).answer?.id, first.json?.id);
    const updating = { entity: "tasks", id: made.answer?.id, fields: { status: "doing" }, idempotencyKey: "rec-14" };
    check("update_record", [(await tool("update_record", updating)).isError, (await tool("update_record", updating)).answer?.code, (await change(made.answer?.id, "rec-14", { status: "done" })).status], [false, "duplicate_request", 409]);

    /* a batch takes none */
    const su = JSON.parse(readFileSync(join(dir, ".superuser"), "utf8"));
    const login = await http("POST", `${base}/api/collections/_superusers/auth-with-password`, { json: { identity: su.email, password: su.password } });
    const asOwner = { Authorization: login.json?.token };
    check("(the owner turns PocketBase's batch on)", (await http("PATCH", `${base}/api/settings`, { headers: asOwner, json: { batch: { enabled: true, maxRequests: 50, timeout: 3 } } })).status, 200);
    const batch = (headers) =>
      http("POST", `${base}/api/batch`, { headers: { ...agent, ...headers }, json: { requests: [1, 2].map(() => ({ method: "POST", url: "/api/collections/tasks/records", headers: { "Idempotency-Key": "rec-1" }, body: { title: "batched" } })) } });
    const batches = [await batch({ "Idempotency-Key": "rec-1" }), await batch({ "Idempotency-Key": "rec-1" })];
    check("a batch is made as it was", [batches.map((r) => r.status), (await titled("batched")).length], [[200, 200], 4]);
    const halves = await http("POST", `${base}/api/batch`, { headers: agent, json: { requests: [{ method: "POST", url: "/api/collections/tasks/records", body: { title: "half" } }, { method: "POST", url: "/api/collections/tasks/records", body: { title: "half", nope: 1 } }] } });
    check("…or not at all", [halves.status, (await titled("half")).length], [400, 0]);
    check("the dashboard's writes are as they were", [(await create("rec-1", { title: "dashboard" }, asOwner)).status, (await create("rec-1", { title: "dashboard" }, asOwner)).status], [200, 200]);
    const kept = await create("rec-1", { title: "dashboard", "a2app.keyedWrite": '{"scope":"tasks","key":"planted"}' }, asOwner);
    check("a client plants no key", [kept.status, (await create("planted", { title: "not a replay" })).status], [400, 200]);
    keyedBefore = first.json?.id;
  }

  console.log("queue");
  let firstRun;
  {
    const asked = await a2app("planning", "tasks", welcome.id, "request-triage");
    const queued = firstJson(asked.stdout)?.result?.queued;
    ok("request-triage through the a2app CLI queues a task", typeof queued === "string" && queued.startsWith("tsk_"));
    firstRun = queued;
    const record = (await http("GET", `${records}/${welcome.id}`)).json;
    check("…and the record points at it", record.agentTask, queued);
    const repeat = await http("POST", `${base}/api/ops/request-triage`, { headers: agent, json: { task: welcome.id } });
    check("asking again while it is open hands back the same task", [repeat.json?.result?.queued, repeat.json?.result?.alreadyQueued], [queued, true]);
    const fromView = await http("POST", `${base}/api/ops/request-triage`, { headers: own, json: { task: welcome.id } });
    check("…from the View too", fromView.json?.result?.queued, queued);
    check("…so there is one task per record", (await tasks()).filter((t) => t.request?.payload?.task === welcome.id).length, 1);
    check("the task records who asked", (await tasks()).find((t) => t.id === queued)?.request?.principal, "owner");

    const taskCred = await http("POST", `${base}/api/_a2app/tasks/${queued}/credential`, { headers: agent, json: { agentName: "bridge:e2e" } });
    check(
      "the admin credential issues the task's own credential",
      [taskCred.status, taskCred.json?.credential?.principal, taskCred.json?.credential?.task, taskCred.json?.credential?.scopes],
      [201, "owner", queued, ["data:tasks:read", "data:tasks:write"]],
    );
    ok("…for an hour at most", Date.parse(taskCred.json?.credential?.expiresAt) <= Date.now() + 3_600_000 + 5_000);
    const taskAgent = { "X-A2App-Token": taskCred.json?.token };
    check("…which reads the records", (await http("GET", records, { headers: taskAgent })).status, 200);
    check("…and holds only what its capability declares", (await http("POST", `${base}/api/ops/complete-task`, { headers: taskAgent, json: { task: welcome.id } })).json?.code, "insufficient_scope");
    // Every caller of a single-user app is the owner and reaches every task; a
    // task credential reaches its own task only (spec/v0_2/auth.md §6.3).
    const other = (await tasks()).find((t) => t.request?.payload?.task === second.id)?.id;
    ok("another task is queued (by the idempotency check)", typeof other === "string" && other !== queued);
    check("…which the task's credential cannot read", (await http("GET", `${base}/api/_a2app/tasks/${other}`, { headers: taskAgent })).json?.code, "task_not_found");
    check("…nor claim", (await http("POST", `${base}/api/_a2app/tasks/${other}/claim`, { headers: taskAgent, json: {} })).json?.code, "task_not_found");
    check("…nor list", (await http("GET", `${base}/api/_a2app/tasks`, { headers: taskAgent })).json?.tasks?.map((t) => t.id), [queued]);
    check("…while it reads its own", (await http("GET", `${base}/api/_a2app/tasks/${queued}`, { headers: taskAgent })).json?.id, queued);

    const events = await http("GET", `${base}/api/_a2app/events`);
    ok("the trigger is in the event log", events.json?.events?.some((ev) => ev.type === "task.needs_triage" && ev.payload?.task === welcome.id));

    const claims = await Promise.all([0, 1].map(() => http("POST", `${base}/api/_a2app/tasks/${queued}/claim`, { headers: agent, json: {} })));
    check("two simultaneous claims: one wins, one is refused", claims.map((c) => c.status).sort(), [200, 409]);
    const progress = await a2app("tasks", "progress", queued, "--step", "Reading the record");
    check("progress through the CLI", firstJson(progress.stdout)?.progress?.step, "Reading the record");
    const done = await a2app("tasks", "complete", queued, "--result", JSON.stringify({ summary: "Split it into three steps." }));
    check("completion through the CLI", firstJson(done.stdout)?.status, "completed");
    check("the task's credential dies with it", (await http("GET", records, { headers: taskAgent })).json?.code, "credential_revoked");
    check("…and none is issued for a finished task", (await http("POST", `${base}/api/_a2app/tasks/${queued}/credential`, { headers: agent })).json?.code, "task_not_claimable");
    const fresh = await http("POST", `${base}/api/ops/request-triage`, { headers: agent, json: { task: welcome.id } });
    ok("once it is done, asking again queues a new run", fresh.json?.result?.queued && fresh.json.result.queued !== queued);
    const successor = (await tasks()).find((t) => t.id === fresh.json?.result?.queued);
    check("…for the same request, waiting to be taken", [successor?.request?.payload, successor?.status], [{ task: welcome.id }, "submitted"]);
  }

  console.log("app code that cannot load");
  {
    writeFileSync(opsJs, "module.exports = {{ broken");
    await restart();
    const write = await http("PATCH", `${records}/${welcome.id}`, { headers: own, json: { title: "edited" } });
    check("client writes are paused, not unguarded", write.status, 503);
    ok("…with the code", /app_code_unavailable/.test(write.json?.message ?? ""));
    ok("…saying why", /operations\.js could not be loaded/.test(write.json?.message ?? ""));
    check("reads still work", (await http("GET", records)).status, 200);
    writeFileSync(opsJs, opsSource);
    await restart();
    check("writes resume once it loads", (await http("PATCH", `${records}/${welcome.id}`, { headers: own, json: { title: "edited" } })).status, 200);
  }

  console.log("restart");
  {
    const all = await tasks();
    ok("the queue survived the restarts", all.some((t) => t.id === firstRun && t.status === "completed"));
    const open = all.find((t) => t.request?.payload?.task === welcome.id && t.status === "submitted");
    const repeat = await http("POST", `${base}/api/ops/request-triage`, { headers: agent, json: { task: welcome.id } });
    check("an open run is still recognised after a restart", repeat.json?.result?.queued, open?.id);
    check("…and so does a record's key", (await http("POST", records, { headers: { ...agent, "Idempotency-Key": "rec-1" }, json: { title: "keyed" } })).json?.id, keyedBefore);
    check("an approval request outlives a restart", (await approvalOf(survivor.approval?.id)).approval?.status, "pending");
    check("…and approved after it, it runs", (await decide(survivor.approval?.id, true)).approval?.status, "done");
    check("…and the agent collects it", (await op("clear-done")).status, 200);

    // The admin credential is the .agent-token file: a rotated file replaces it
    // at the next boot. (The next section restarts on the original again.)
    const rotated = "a2app_" + randomBytes(24).toString("hex");
    writeFileSync(join(dir, ".agent-token"), rotated + "\n");
    await restart();
    check("a rotated .agent-token retires the old one", (await http("GET", `${base}/api/_a2app/whoami`, { headers: agent })).json?.code, "credential_invalid");
    check("…and is the admin credential from the next boot", (await http("GET", `${base}/api/_a2app/whoami`, { headers: { "X-A2App-Token": rotated } })).json?.credentialId, "cred_local");
    writeFileSync(join(dir, ".agent-token"), token + "\n");
  }

  console.log("reached at a public URL");
  {
    await stop();
    const exposed = await launchOnce({ A2APP_HOST: "0.0.0.0" });
    ok("a network bind without an https public URL refuses to start", exposed.code !== 0 && /A2APP_PUBLIC_URL/.test(exposed.output));
    const clear = await launchOnce({ A2APP_PUBLIC_URL: "http://crm.example.com" });
    ok("a plain-http public name refuses to start", clear.code !== 0 && /https/.test(clear.output));

    await start({ A2APP_PUBLIC_URL: "https://crm.example.com" });
    const pub = { Host: "crm.example.com" };
    check("the public host is answered", (await rawRequest("GET", "/api/_a2app", pub)).status, 200);
    check("…and its records read", (await rawRequest("GET", "/api/collections/tasks/records", pub)).status, 200);
    const viewWrite = await rawRequest("POST", "/api/collections/tasks/records", { ...pub, Origin: "https://crm.example.com" }, { title: "from the public View", status: "todo" });
    check("the View at the public origin can write", viewWrite.status, 200);
    const cors = await http("GET", records, { headers: { Origin: "https://crm.example.com" } });
    check("CORS answers the public origin", cors.headers.get("access-control-allow-origin"), "https://crm.example.com");
    const called = await rawRequest("POST", mcpPath(), { ...pub, ...agent }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_records", arguments: { entity: "tasks" } } });
    check("MCP is answered there too, calling the app on loopback", called.json?.result?.isError, false);
    check("another host is still refused", (await rawRequest("GET", "/api/_a2app", { Host: "evil.example" })).status, 403);
    check("an http origin on the public name is not the app's", (await rawRequest("POST", "/api/collections/tasks/records", { ...pub, Origin: "http://crm.example.com" }, { title: "x", status: "todo" })).status, 403);
    await stop();
    await start();
  }

  console.log("what is declared");
  {
    await stop();
    const declaring = (transports) => writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(manifestText), transports }, null, 2));
    const operating = (change) => writeFileSync(join(dir, "operations.json"), JSON.stringify({ operations: ops.operations.map((o) => ({ ...o, ...(change[o.name] ?? {}) })) }));
    for (const bad of [[], ["mcp", "mcp"], ["https://evil.test/mcp"]]) {
      declaring(bad);
      const refused = await launchOnce({});
      ok(`an app that declares ${JSON.stringify(bad)} does not start`, refused.code !== 0 && /transports is an ordered list of "cli", "mcp", "http"/.test(refused.output));
    }
    writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(manifestText), modules: [...JSON.parse(manifestText).modules, { name: "manual", entities: [] }] }, null, 2));
    const hidden = await launchOnce({});
    ok("…nor one with a module named manual", hidden.code !== 0 && /a module may not be named "manual": describe\/manual is the app's manual/.test(hidden.output));
    writeFileSync(manifestFile, manifestText);
    operating({ "list-done": { readOnly: false } });
    const unsafe = await launchOnce({});
    ok("…nor one whose preview changes things", unsafe.code !== 0 && /operation clear-done: preview names "list-done", which must be readOnly and not destructive/.test(unsafe.output));
    writeFileSync(join(dir, "operations.json"), opsJson);

    declaring(["cli", "http"]);
    await start();
    const without = (await http("GET", `${base}/api/_a2app`)).json;
    check("a list without MCP: no endpoint is published", [without?.transports, "mcpUrl" in (without ?? {})], [["cli", "http"], false]);
    const unserved = await http("POST", `${base}/api/_a2app/mcp/${appId}`, { headers: agent, json: { jsonrpc: "2.0", id: 1, method: "ping" } });
    check("…and none is served", [unserved.status, unserved.json?.code], [404, "not_found"]);
    declaring(["mcp", "cli"]);
    await restart();
    check("the order is published as declared", (await http("GET", `${base}/api/_a2app`)).json?.transports, ["mcp", "cli"]);
    writeFileSync(manifestFile, manifestText);
    await restart();

    // What the launcher could not see: an edit while the app runs.
    operating({ purge: { preview: "nope" } });
    // A call nobody has asked about yet: one already waiting for a person
    // answers with its request.
    const broken = await op("purge", { why: "a preview that is gone" });
    check("a preview that stops being one while the app runs is not run without", [broken.status, broken.code], [500, "inconsistent_app_part"]);
    ok("…and describe says so", (await http("GET", `${base}/api/_a2app/describe`)).json?.problems?.includes('operation purge: preview names "nope", which is not declared'));
    writeFileSync(join(dir, "operations.json"), opsJson);
    const version = (await http("GET", `${base}/api/_a2app`)).json?.schemaVersion;
    operating({ "clear-done": { preview: undefined } });
    ok("a preview is part of schemaVersion", version !== (await http("GET", `${base}/api/_a2app`)).json?.schemaVersion);
    writeFileSync(join(dir, "operations.json"), opsJson);
  }

  console.log("MCP on an app with accounts");
  {
    await stop();
    const shared = join(work, "shared");
    execFileSync(process.execPath, [AGENT_APP, shared, "scaffold", "--blueprint", "blueprint-pocketbase-react", "--auth-mode", "multi-user"], { env, stdio: "pipe" });
    copyFileSync(binary, join(shared, "pb", process.platform === "win32" ? "pocketbase.exe" : "pocketbase"));
    await start({ A2APP_DATA_DIR: join(shared, "pb", "pb_data") }, shared);
    const admin = readFileSync(join(shared, ".agent-token"), "utf8").trim();
    const path = (await http("GET", `${base}/api/_a2app`)).json?.mcpUrl;
    const bareList = await rpc("tools/list", {}, { token: null, path });
    check("a credential is needed for everything", [bareList.status, bareList.json?.code, bareList.headers.get("www-authenticate")], [401, "agent_token_required", 'Bearer realm="a2app"']);
    const hello = await http("POST", base + path, { json: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
    const note = await http("POST", base + path, { json: { jsonrpc: "2.0", method: "notifications/initialized" } });
    check("…the handshake and a notification too", [hello.status, note.status], [401, 401]);
    const person = async (login) => {
      const invited = await http("POST", `${base}/api/_a2app/invites`, { headers: { "X-A2App-Token": admin }, json: { role: "member" } });
      const joined = await http("POST", `${base}/api/_a2app/invites/${invited.json?.code}`, { headers: own, json: { name: login, login, password: "a long enough password" } });
      return { ...own, Cookie: joined.headers.get("set-cookie")?.split(";")[0] };
    };
    const ada = await person("ada");
    const bob = await person("bob");
    check("(a session works on the app's own routes)", (await http("GET", `${base}/api/_a2app/whoami`, { headers: ada })).json?.principalName, "ada");
    const asPage = await rpc("tools/call", { name: "whoami", arguments: {} }, { token: null, headers: { ...ada, "Sec-Fetch-Site": "same-origin" }, path });
    check("a session is not a credential here", [asPage.status, asPage.json?.code], [401, "agent_token_required"]);
    const agentOf = async (who) => (await http("POST", `${base}/api/_a2app/credentials`, { headers: who, json: { agentName: "agent", scopes: ["*"] } })).json?.token;
    const adas = { token: await agentOf(ada), path };
    const bobs = { token: await agentOf(bob), path };
    const hers = await tool("create_record", { entity: "tasks", fields: { title: "ada's", status: "done" } }, adas);
    const herself = (await tool("whoami", {}, adas)).answer?.principal;
    ok("an agent writes as its person", herself && herself !== "owner" && hers.answer?.owner === herself);
    check("…and another's records are not there", [(await tool("list_records", { entity: "tasks" }, bobs)).answer?.items?.length, (await tool("get_record", { entity: "tasks", id: hers.answer?.id }, bobs)).isError], [0, true]);
    const hersAsked = (await tool("run_operation", { operation: "clear-done" }, adas)).answer;
    const hisAsked = (await tool("run_operation", { operation: "clear-done" }, bobs)).answer;
    check("a preview is what this caller's call would do", [hersAsked?.preview?.tasks?.length, hisAsked?.preview?.tasks?.length], [1, 0]);
    check("a request is for the person whose agent asked", (await http("GET", `${base}/api/_a2app/approvals/${hersAsked?.approval?.id}`, { headers: bob })).json?.code, "approval_not_found");
    check("…who decides it, and it runs as theirs", (await http("POST", `${base}/api/_a2app/approvals/${hersAsked?.approval?.id}`, { headers: ada, json: { approve: true } })).json?.approval?.result?.removed, 1);
    check("…and their agent collects it", (await tool("run_operation", { operation: "clear-done" }, adas)).answer?.result?.removed, 1);
    await stop();
    await start();
  }

  if (process.env.E2E_SLOW === "1") {
    console.log("abandoned claim (waits 65 s)");
    const open = (await tasks()).find((t) => t.status === "submitted");
    await http("POST", `${base}/api/_a2app/tasks/${open.id}/claim`, { headers: agent, json: {} });
    await new Promise((r) => setTimeout(r, 65_000));
    const back = (await tasks()).find((t) => t.id === open.id);
    check("a claim with no heartbeat for 60 s goes back to the queue", back?.status, "submitted");
  }
} finally {
  await stop();
  // data.db can stay locked for a moment after the process is killed (Windows).
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\npocketbase e2e: ${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);

/* ----------------------------------------------------------------- helpers */

/** One stateless (2026-07-28) MCP request, with the admin credential unless told
 *  otherwise. */
function rpc(method, params = {}, { token = adminToken(), headers = {}, path = mcpPath() } = {}) {
  return http("POST", base + path, {
    headers: {
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    json: { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } },
    timeoutMs: 20_000,
  });
}

/** Call a tool: its answer, parsed. */
async function tool(name, args = {}, opts = {}) {
  const r = await rpc("tools/call", { name, arguments: args }, opts);
  const result = r.json?.result;
  return { status: r.status, isError: result?.isError, answer: result ? JSON.parse(result.content[0].text) : null, error: r.json?.error };
}

function adminToken() {
  return readFileSync(join(dir, ".agent-token"), "utf8").trim();
}

function mcpPath() {
  return `/api/_a2app/mcp/${JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).id}`;
}

/** The same JSON with its keys in order. */
function sorted(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(sorted);
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
}

function launchEnv(extra = {}) {
  const env = { ...process.env, PORT: String(port), A2APP_DATA_DIR: join(dir, "pb", "pb_data"), ...extra };
  for (const key of ["A2APP_HOST", "A2APP_PUBLIC_URL"]) if (!(key in extra)) delete env[key];
  return env;
}

/** Run the launcher with `extra` env and wait for it to exit (for a launch that must refuse). */
function launchOnce(extra) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["pb-serve.mjs"], { cwd: dir, env: launchEnv(extra), windowsHide: true });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => child.kill(), 15_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output });
    });
  });
}

async function start(extra = {}, cwd = dir) {
  server = spawn(process.execPath, ["pb-serve.mjs"], {
    cwd,
    env: launchEnv(extra),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    const res = await http("GET", `${base}/api/_a2app`, { timeoutMs: 500 });
    if (res.status === 200) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`PocketBase did not come up on ${base}:\n${log}`);
}

async function stop() {
  if (!server) return;
  const pid = server.pid;
  server = null;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
    else process.kill(-pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  for (let i = 0; i < 40; i++) {
    const res = await http("GET", `${base}/api/_a2app`, { timeoutMs: 250 });
    if (res.status === 0) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`PocketBase on ${base} did not stop`);
}

async function restart() {
  await stop();
  await start();
}

async function tasks() {
  return (await http("GET", `${base}/api/_a2app/tasks`)).json?.tasks ?? [];
}

/** A request that never answers (an open realtime stream, a server that is
 *  down) comes back as status 0 rather than throwing, so it fails a check
 *  instead of ending the run. */
async function http(method, url, { headers = {}, json, body, timeoutMs = 5000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
      body: json !== undefined ? JSON.stringify(json) : body,
      signal: ctl.signal,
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
  } finally {
    clearTimeout(timer);
  }
}

/** fetch() drops a Host header (a forbidden header name), so the host checks
 *  go through node:http, which sends what it is given. */
function rawGet(path, headers) {
  return rawRequest("GET", path, headers);
}

function rawRequest(method, path, headers, json) {
  return new Promise((done, fail) => {
    const body = json === undefined ? null : JSON.stringify(json);
    const all = body === null ? headers : { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) };
    const req = request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        done({ status: res.statusCode, json: parsed });
      });
    });
    req.on("error", fail);
    req.end(body ?? undefined);
  });
}

function cli(entry, args, childEnv, nodeArgs = []) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [...nodeArgs, entry, ...args], { env: childEnv, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

function firstJson(text) {
  const at = text.indexOf("{");
  if (at === -1) return null;
  try {
    return JSON.parse(text.slice(at));
  } catch {
    return null;
  }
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
