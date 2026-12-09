// Docs consistency: structure of docs/, and that the terms they name exist in the repo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fw = join(root, "docs/agent-app-framework.md");
const proto = join(root, "docs/a2app-protocol.md");

test("docs exist", () => {
  assert.ok(existsSync(fw));
  assert.ok(existsSync(proto));
});

test("framework doc follows the SRS layout", () => {
  const t = readFileSync(fw, "utf8");
  for (const h of ["Introduction", "Product Description", "Features", "Non-Functional Requirements", "Data Requirements", "External Interfaces", "Out of Scope"]) {
    assert.match(t, new RegExp(`^## ${h}$`, "m"), h);
  }
  const features = t.split(/^## Features$/m)[1].split(/^## /m)[0];
  const sections = features.split(/^### /m).slice(1);
  assert.ok(sections.length > 0);
  for (const s of sections) assert.match(s, /^- F-[A-Z]+-\d+:/m, s.split("\n")[0]);
});

test("protocol doc has the required topics", () => {
  const t = readFileSync(proto, "utf8");
  for (const h of ["Transports", "Modules and operations", "Data verbs and entities", "Auth", "Approvals", "Account page"]) {
    assert.match(t, new RegExp(`^## ${h}$`, "m"), h);
  }
  assert.match(t, /\bMCP\b/);
  assert.match(t, /\bHTTP\b/);
});

test("docs link to each other, with no placeholders", () => {
  const f = readFileSync(fw, "utf8");
  const p = readFileSync(proto, "utf8");
  assert.ok(f.includes("](a2app-protocol.md)"));
  assert.ok(p.includes("](agent-app-framework.md)"));
  for (const t of [f, p]) {
    assert.ok(!t.includes("<REPLACE"));
    assert.ok(!t.includes("TODO"));
  }
});

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "docs") continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (s.size < 2_000_000) out.push(p);
  }
  return out;
}

test("named terms exist in the repo outside docs/", () => {
  const terms = [
    "a2app", "authMode", "sidecar.json", "manifest.json", "operations.json", "a2app.toolkit.json",
    "/_a2app/account", "/.well-known/a2app.json", "/api/_a2app", "/api/ops", "/api/collections",
    "/api/_a2app/mcp", "/api/_a2app/describe", "/api/_a2app/whoami", "/api/_a2app/context",
    "/api/_a2app/events", "/api/_a2app/tasks", "/api/_a2app/credentials", "/api/_a2app/auth/device",
    "/api/_a2app/auth/token", "/api/_a2app/session", "/api/_a2app/invites", "/api/_a2app/users",
    "X-A2App-Token", "A2APP_TOKEN", "approval_required", "approvalKey", "not_multi_user", "not_found",
    "multi-user", "transports", "destructive", "2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26",
    "@a2app/reverse-proxy", "AGENT_APP.md",
  ];
  const text = walk(root, []).map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } }).join("\n");
  for (const term of terms) assert.ok(text.includes(term), `missing from repo: ${term}`);
});
