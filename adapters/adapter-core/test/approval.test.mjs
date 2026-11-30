/**
 * Approvals (spec/v0_2/approvals.md): what a key covers, who it works for, and
 * when it ends.
 *
 * The case this exists for: an agent asks to clear what is done, the person
 * marks one more thing done and approves, and both go. An approval covers what
 * the person was shown, so a call that would now do something else does not run.
 * The other half matters as much: an approval survives everything that does not
 * change what the call would do, or a busy app could never approve anything.
 *
 * Standard library only, run directly.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize, createA2App, fitPreview, MemoryBinding, OperationError } from "../dist/index.js";

const failures = [];
let passed = 0;
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) passed += 1;
  else failures.push(`${label}\n    expected: ${w}\n    actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

const dir = mkdtempSync(join(tmpdir(), "a2app-approval-"));
let clock = Date.parse("2026-11-30T10:00:00Z");

const OPERATIONS = [
  { name: "wipe", destructive: true, module: "desk", params: { reason: { type: "string" } } },
  { name: "clear-done", destructive: true, preview: "list-done", module: "desk", params: { tag: { type: "string" }, why: { type: "string" } } },
  { name: "list-done", destructive: false, readOnly: true, module: "desk", params: { tag: { type: "string" } } },
  { name: "touch", destructive: false, module: "desk", params: {} },
];

function build({ operations = OPERATIONS, storePath, preview, authMode = "none", audit = [] } = {}) {
  const ran = [];
  const binding = new MemoryBinding({
    appId: "approval_test",
    appName: "Approval Test",
    authMode,
    entities: {
      tasks: {
        module: "desk",
        fields: [{ name: "title", type: "string" }, { name: "done", type: "boolean" }, { name: "tag", type: "string" }],
        seed: [{ id: "a", title: "A", done: true, tag: "x" }, { id: "b", title: "B", done: false, tag: "x" }, { id: "c", title: "C", done: false, tag: "y" }],
      },
    },
    operations: {
      wipe: (args) => (ran.push(["wipe", args]), { wiped: true }),
      "clear-done": (args, ctx) => (ran.push(["clear-done", args, ctx.principal]), { cleared: true }),
      "list-done": preview ?? (async (args) => {
        const { items } = await binding.listRecords("tasks", {});
        return { tasks: items.filter((t) => t.done && (!args.tag || t.tag === args.tag)).map((t) => ({ id: t.id, title: t.title })).sort((p, q) => (p.id < q.id ? -1 : 1)) };
      }),
      touch: () => ({ ok: true }),
    },
  });
  const app = createA2App(binding, {
    modules: [{ name: "desk" }],
    operations,
    credentials: [
      { token: "T1", credentialId: "c1", agentName: "one", principal: "owner", scopes: ["*"] },
      { token: "T2", credentialId: "c2", agentName: "two", principal: "owner", scopes: ["*"] },
      { token: "T3", credentialId: "c3", agentName: "three", principal: "owner", scopes: ["op:clear-done", "op:wipe"] },
    ],
    ...(storePath ? { storePath } : {}),
    now: () => new Date(clock),
    rateLimits: { data: 0, ops: 0 },
    audit: (e) => audit.push(e),
  });
  const send = async (method, path, body, headers = {}) => app.handle({ method, path, query: {}, headers: { host: "127.0.0.1", "x-a2app-token": "T1", ...headers }, ...(body !== undefined ? { body } : {}) });
  const op = async (name, args = {}, key, token = "T1") => {
    const r = await send("POST", `/api/ops/${name}`, args, { "x-a2app-token": token, ...(key ? { "x-a2app-approval": key } : {}) });
    return { status: r.status, ...r.json };
  };
  const set = (id, fields) => send("PATCH", `/api/collections/tasks/records/${id}`, fields);
  return { app, op, set, send, ran };
}

try {
  /* ------------------------------------------------- without a preview */
  {
    const { op, set, ran } = build();
    const first = await op("wipe", { reason: "spring" });
    check("asking: 428, with why", [first.status, first.code, first.reason], [428, "approval_required", "asked"]);
    check("the key is what it always was: sha256 of the call", first.approvalKey, createHash("sha256").update(canonicalize({ operation: "wipe", args: { reason: "spring" } })).digest("hex"));
    ok("nothing is previewed", !("preview" in first) && !("previewOperation" in first));
    await set("b", { done: true });
    check("a change to the data does not end it: there is nothing to hold it to", (await op("wipe", { reason: "spring" }, first.approvalKey)).result, { wiped: true });
    check("…once", [(await op("wipe", { reason: "spring" }, first.approvalKey)).reason, ran.length], ["spent", 1]);
    check("other arguments are another call", (await op("wipe", { reason: "else" }, first.approvalKey)).reason, "mismatch");
    check("a key that is not one", (await op("wipe", {}, "nope")).reason, "mismatch");
    check("bad arguments are refused before anyone is asked", (await op("wipe", { nope: 1 })).code, "unknown_field");
  }

  /* ------------------------------------------------------ for one caller */
  {
    const { op, ran } = build();
    const asked = await op("wipe");
    const other = await op("wipe", {}, asked.approvalKey, "T2");
    check("another credential's key does not run it", [other.status, other.reason, ran.length], [428, "spent", 0]);
    check("…and the one that asked still can", (await op("wipe", {}, asked.approvalKey)).result, { wiped: true });
    check("the other was given one of its own", (await op("wipe", {}, other.approvalKey, "T2")).result, { wiped: true });
  }

  /* -------------------------------------------- a refusal is not a dead end */
  {
    const { op } = build();
    const asked = await op("wipe");
    clock += 10 * 60_000 + 1;
    const late = await op("wipe", {}, asked.approvalKey);
    check("a key expires", [late.status, late.reason], [428, "spent"]);
    check("…and the refusal carries one that works", (await op("wipe", {}, late.approvalKey)).result, { wiped: true });
    const again = await op("wipe");
    clock += 9 * 60_000;
    await op("wipe");
    clock += 9 * 60_000;
    check("asking again restarts the ten minutes", (await op("wipe", {}, again.approvalKey)).result, { wiped: true });
  }

  /* ---------------------------------------------------- across a restart */
  {
    const storePath = join(dir, "state.json");
    const asked = await build({ storePath }).op("clear-done");
    check("a key outlives a restart, for the same data", (await build({ storePath }).op("clear-done", {}, asked.approvalKey)).result, { cleared: true });
  }

  /* ------------------------------------------------------- with a preview */
  {
    const { op, set, send, ran } = build();
    const asked = await op("clear-done", { why: "tidy" });
    check("the 428 says what it would do", [asked.status, asked.reason, asked.preview, asked.previewOperation], [428, "asked", { tasks: [{ id: "a", title: "A" }] }, "list-done"]);
    ok("…and the message points at it", asked.message.includes("`preview`"));

    // The case this exists for.
    await set("b", { done: true });
    const changed = await op("clear-done", { why: "tidy" }, asked.approvalKey);
    check("one more done: nothing runs", [changed.status, changed.code, changed.reason, ran.length], [428, "approval_required", "changed", 0]);
    check("…and the new list is shown", changed.preview.tasks.map((t) => t.id), ["a", "b"]);
    ok("…with another key", changed.approvalKey !== asked.approvalKey);
    check("the old key is spent, not waiting for the list to change back", (await set("b", { done: false }), (await op("clear-done", { why: "tidy" }, asked.approvalKey)).reason), "spent");
    await set("b", { done: true });
    check("approved again, it runs as the caller, with its own arguments", (await op("clear-done", { why: "tidy" }, (await op("clear-done", { why: "tidy" })).approvalKey)).result, { cleared: true });
    check("…those", ran, [["clear-done", { why: "tidy" }, "owner"]]);

    // Everything that does not change what it would do leaves it standing.
    const standing = await op("clear-done");
    await set("c", { title: "renamed, not done" });
    await send("POST", "/api/collections/tasks/records", { title: "new, not done" });
    await op("touch");
    await op("wipe");
    check("unrelated writes do not end an approval", (await op("clear-done", {}, standing.approvalKey)).result, { cleared: true });

    // A record in the list that changes is a change: the person saw its title.
    const named = await op("clear-done");
    await set("a", { title: "A, edited" });
    check("a listed record that changes does", (await op("clear-done", {}, named.approvalKey)).reason, "changed");

    // The preview is run with the call's own arguments.
    const tagged = await op("clear-done", { tag: "x" });
    check("the preview takes the call's arguments", tagged.preview.tasks.map((t) => t.id), ["a", "b"]);
    await set("c", { done: true });
    check("…so a change outside them does not end it", (await op("clear-done", { tag: "x" }, tagged.approvalKey)).result, { cleared: true });
    const narrow = await op("clear-done", { tag: "x" });
    check("a key for one set of arguments is not for another", (await op("clear-done", { tag: "y" }, narrow.approvalKey)).reason, "mismatch");
    check("another caller's key is not this one's", (await op("clear-done", { tag: "x" }, narrow.approvalKey, "T2")).reason, "spent");
    const scoped = await op("clear-done", { tag: "x" }, undefined, "T3");
    check("the destructive operation's scope is enough to be shown", scoped.preview?.tasks.length, 2);
    check("…though not to run the preview by itself", (await op("list-done", {}, undefined, "T3")).code, "insufficient_scope");
  }

  /* ----------------------------------------- what is shown, and what is kept */
  {
    const audit = [];
    const { op } = build({ audit });
    await op("clear-done");
    check("asking is not an audited run of the preview", audit.filter((e) => e.target === "op:list-done"), []);

    const many = Array.from({ length: 400 }, (_, i) => ({ id: `t${String(i).padStart(3, "0")}`, title: `Task number ${i}` }));
    let list = many;
    const big = build({ preview: () => ({ tasks: list, total: list.length }) });
    const asked = await big.op("clear-done");
    ok("a long preview is cut to the describe budget", JSON.stringify(asked.preview).length <= 2000 && asked.preview.total === 400);
    check("…saying how many were left out", asked.preview.tasks.length + asked.previewOmitted, 400);
    list = [...many.slice(0, 399), { id: "t399", title: "changed past the cut" }];
    check("…and the key covers what was cut too", (await big.op("clear-done", {}, asked.approvalKey)).reason, "changed");

    check("fitPreview: an array", (({ preview, omitted }) => [preview.length > 0, preview.length + omitted])(fitPreview(many)), [true, 400]);
    check("fitPreview: what can't be cut is left out", fitPreview({ text: "x".repeat(5000) }), { preview: null, omitted: 1 });
    check("fitPreview: what fits is as it was", fitPreview({ a: [1] }), { preview: { a: [1] }, omitted: 0 });

    // Not JSON's own values: what is shown is what is held.
    const odd = build({ preview: () => ({ at: new Date(0), gone: undefined, n: Number.NaN }) });
    const first = await odd.op("clear-done");
    check("a preview is plain JSON", first.preview, { at: "1970-01-01T00:00:00.000Z", n: null });
    check("…and compares as what it was shown as", (await odd.op("clear-done", {}, first.approvalKey)).result, { cleared: true });
    check("a preview that answers nothing", (await build({ preview: () => undefined }).op("clear-done")).preview, null);

    let n = 0;
    const moving = build({ preview: () => ({ now: ++n }) });
    check("a preview that moves by itself never matches, and never runs", (await moving.op("clear-done", {}, (await moving.op("clear-done")).approvalKey)).reason, "changed");
  }

  /* -------------------------------------------------- a preview that fails */
  {
    let broken = new OperationError("upstream_down", "The list is not available.", 503, { retry: true });
    const { op, ran } = build({ preview: () => { throw broken; } });
    const refused = await op("clear-done");
    check("the operation's own error is the answer", [refused.status, refused.code, refused.retry, "approvalKey" in refused], [503, "upstream_down", true, false]);
    broken = new Error("boom");
    check("a crash refuses it too", [(await op("clear-done")).status, (await op("clear-done")).code, ran.length], [500, "operation_failed", 0]);
  }

  /* ------------------------------------------------------- the declaration */
  {
    const { app } = build();
    const root = (await app.handle({ method: "GET", path: "/api/_a2app/describe/desk", query: {}, headers: { host: "127.0.0.1", "x-a2app-token": "T1" } })).json;
    ok("the module still lists it", root.operations.some((o) => o.name === "clear-done"));
    const without = build({ operations: OPERATIONS.map(({ preview, ...o }) => o) }).app.identity().schemaVersion;
    ok("a preview is part of schemaVersion", app.identity().schemaVersion !== without);

    const bad = (change) => {
      try {
        build({ operations: OPERATIONS.map((o) => ({ ...o, ...(change[o.name] ?? {}) })) });
        return "started";
      } catch (e) {
        return e.message.split("\n").slice(1).join(" ").trim();
      }
    };
    for (const [why, change, says] of [
      ["it is not declared", { "clear-done": { preview: "nope" } }, /names "nope", which is not declared/],
      ["it changes things", { "list-done": { readOnly: false } }, /must be readOnly and not destructive/],
      ["it is not a name", { "clear-done": { preview: { path: "x" } } }, /is the name of a read-only operation/],
      ["nothing is destroyed", { touch: { preview: "list-done", params: { tag: { type: "string" } } } }, /is for a destructive operation/],
      ["it takes what the call does not", { "list-done": { params: { since: { type: "datetime" } } } }, /takes "since", which clear-done does not/],
      ["it takes it as something else", { "list-done": { params: { tag: { type: "number" } } } }, /takes "tag" as number, clear-done as string/],
      ["it requires what the call leaves out", { "list-done": { params: { tag: { type: "string", required: true } } } }, /requires "tag", which clear-done leaves optional/],
    ]) {
      ok(`an app does not start when ${why}`, says.test(bad(change)));
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`approval: ${failures.length} check(s) FAILED (${passed} passed)\n`);
  for (const f of failures) console.error(`  [FAIL] ${f}\n`);
  process.exit(1);
}
console.log(`approval: all ${passed} checks passed`);
