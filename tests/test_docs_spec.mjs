import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fw = join(root, "docs/agent-app-framework.md");
const pr = join(root, "docs/a2app-protocol.md");

test("framework doc has SRS layout and numbered requirements", () => {
  assert.ok(existsSync(fw));
  const t = readFileSync(fw, "utf8");
  for (const h of ["Introduction", "Product Description", "Features", "Non-Functional Requirements", "Data Requirements", "External Interfaces", "Out of Scope"]) {
    assert.match(t, new RegExp(`^## ${h}$`, "m"), h);
  }
  const features = t.split(/^## Features$/m)[1].split(/^## /m)[0];
  const sections = features.split(/^### /m).slice(1);
  assert.ok(sections.length > 0);
  for (const s of sections) assert.match(s, /^- F-[A-Z]+-\d+:/m, s.split("\n")[0]);
});

test("protocol doc has required headings", () => {
  assert.ok(existsSync(pr));
  const t = readFileSync(pr, "utf8");
  for (const h of ["Transports", "Modules and operations", "Data verbs and entities", "Auth", "Approvals", "Account page"]) {
    assert.match(t, new RegExp(`^## ${h}$`, "m"), h);
  }
  assert.match(t, /MCP/);
  assert.match(t, /HTTP/);
});

test("docs link to each other and have no placeholders", () => {
  for (const [f, other] of [[fw, "a2app-protocol.md"], [pr, "agent-app-framework.md"]]) {
    const t = readFileSync(f, "utf8");
    assert.ok(t.includes(`](${other})`));
    assert.ok(!t.includes("<REPLACE") && !t.includes("TODO"));
    assert.ok(existsSync(join(dirname(f), other)));
  }
});

function* walk(dir) {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".git" || n === "docs") continue;
    const p = join(dir, n);
    const s = statSync(p);
    if (s.isDirectory()) yield* walk(p);
    else if (s.size < 2_000_000) yield p;
  }
}

test("named terms exist in repo sources outside docs/", () => {
  const terms = [
    "a2app", "authMode", "sidecar.json", "manifest.json", "operations.json", "/_a2app/account",
    "/.well-known/a2app.json", "/api/_a2app/describe", "/api/_a2app/whoami", "/api/_a2app/tasks",
    "/api/_a2app/mcp", "/api/collections", "/api/ops", "approval_required", "approvalKey",
    "x-a2app-approval", "X-A2App-Token", "idempotency-key", "not_multi_user", "multi-user",
    "list_records", "get_record", "create_record", "update_record", "delete_record",
    "query_operation", "run_operation", "/api/_a2app/session", "/api/_a2app/invites",
    "/api/_a2app/users", "/api/_a2app/credentials",
  ];
  const missing = new Set(terms);
  for (const f of walk(root)) {
    let c;
    try { c = readFileSync(f, "utf8"); } catch { continue; }
    for (const t of [...missing]) if (c.includes(t)) missing.delete(t);
    if (!missing.size) break;
  }
  assert.deepEqual([...missing], []);
});
