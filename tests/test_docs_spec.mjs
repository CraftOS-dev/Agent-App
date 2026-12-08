import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FW = join(root, "docs/agent-app-framework.md");
const PR = join(root, "docs/a2app-protocol.md");
const read = (p) => readFileSync(p, "utf8");

test("AC1: framework doc has SRS headings and numbered requirements", () => {
  assert.ok(existsSync(FW));
  const t = read(FW);
  for (const h of ["Introduction", "Product Description", "Features", "Non-Functional Requirements", "Data Requirements", "External Interfaces", "Out of Scope"]) {
    assert.match(t, new RegExp(`^## ${h}$`, "m"), h);
  }
  const features = t.split(/^## Features$/m)[1].split(/^## /m)[0];
  const sections = features.split(/^### /m).slice(1);
  assert.ok(sections.length > 0);
  for (const s of sections) assert.match(s, /^- F-[A-Z]+-\d+:/m, s.split("\n")[0]);
});

test("AC2: protocol doc covers each topic by heading", () => {
  assert.ok(existsSync(PR));
  const t = read(PR);
  for (const h of ["Transports", "Modules and operations", "Data verbs and entities", "Auth", "Approvals", "Account page"]) {
    assert.match(t, new RegExp(`^## ${h}$`, "m"), h);
  }
  assert.match(t, /MCP/);
  assert.match(t, /HTTP/);
  assert.match(t, /\/_a2app\/account/);
});

function* walk(dir) {
  for (const n of readdirSync(dir)) {
    if ([".git", "node_modules", "docs", "dist"].includes(n)) continue;
    const p = join(dir, n);
    const s = statSync(p);
    if (s.isDirectory()) yield* walk(p);
    else if (s.size < 2_000_000) yield p;
  }
}

test("AC3: every named term exists in repo sources outside docs/", () => {
  const terms = [
    "a2app", "authMode", "sidecar.json", "manifest.json", "/_a2app/account", "/api/_a2app/mcp",
    "/api/ops/", "/api/collections/", "/api/_a2app/describe", "/api/_a2app/whoami", "/api/_a2app/context",
    "/api/_a2app/session", "/api/_a2app/invites", "/api/_a2app/users", "/api/_a2app/credentials",
    "/api/_a2app/auth/device", "/api/_a2app/auth/token", "X-A2App-Token", "approval_required", "approvalKey",
    "upstream_unavailable", "upstream_error", "list_records", "get_record", "create_record", "update_record",
    "delete_record", "query_operation", "run_operation", "appliesWhen", "destructive", "multi-user", "timeoutMs",
  ];
  const missing = new Set(terms);
  for (const f of walk(root)) {
    let c;
    try { c = read(f); } catch { continue; }
    for (const t of missing) if (c.includes(t)) missing.delete(t);
    if (!missing.size) break;
  }
  assert.deepEqual([...missing], []);
});

test("AC4: docs link each other and have no placeholders", () => {
  const fw = read(FW), pr = read(PR);
  assert.ok(fw.includes("(a2app-protocol.md)"));
  assert.ok(pr.includes("(agent-app-framework.md)"));
  for (const t of [fw, pr]) {
    assert.ok(!t.includes("<REPLACE"));
    assert.ok(!t.includes("TODO"));
    for (const m of t.matchAll(/\]\(([^)#]+)\)/g)) {
      if (!/^https?:/.test(m[1])) assert.ok(existsSync(join(root, "docs", m[1])), m[1]);
    }
  }
});
