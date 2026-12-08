// Docs consistency: structure of docs/, cross-links, no placeholders,
// and every named term exists in the repo sources outside docs/.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fw = join(root, "docs", "agent-app-framework.md");
const pr = join(root, "docs", "a2app-protocol.md");

let failed = 0;
const ok = (name, cond) => {
  if (cond) console.log(`ok   ${name}`);
  else { failed++; console.log(`FAIL ${name}`); }
};

ok("framework doc exists", existsSync(fw));
ok("protocol doc exists", existsSync(pr));
if (failed) process.exit(1);

const fwText = readFileSync(fw, "utf8");
const prText = readFileSync(pr, "utf8");

// AC1: SRS layout and numbered requirements per Features section.
for (const h of ["Introduction", "Product Description", "Features", "Non-Functional Requirements",
  "Data Requirements", "External Interfaces", "Out of Scope"]) {
  ok(`framework has heading "${h}"`, new RegExp(`^## ${h}\\s*$`, "m").test(fwText));
}
const features = fwText.split(/^## Features\s*$/m)[1].split(/^## /m)[0];
const sections = features.split(/^### /m).slice(1);
ok("features has sections", sections.length > 0);
for (const s of sections) {
  ok(`feature section "${s.split("\n")[0]}" has a numbered ID`, /^- F-[A-Z]+-\d+:/m.test(s));
}
ok("framework has numbered N- requirements", /^- N-\d+:/m.test(fwText));

// AC2: protocol topics by heading.
const headings = prText.split("\n").filter((l) => /^#{1,3} /.test(l)).join("\n");
for (const t of ["Transports", "MCP", "HTTP", "Modules and operations", "Data verbs", "Auth",
  "Approvals", "account page"]) {
  ok(`protocol has heading mentioning "${t}"`, headings.includes(t));
}
ok("protocol mentions /_a2app/account", prText.includes("/_a2app/account"));

// AC4: links and placeholders.
for (const [name, text, file] of [["framework", fwText, fw], ["protocol", prText, pr]]) {
  ok(`${name} has no <REPLACE`, !text.includes("<REPLACE"));
  ok(`${name} has no TODO`, !text.includes("TODO"));
  for (const m of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    const link = m[1];
    if (/^[a-z]+:/i.test(link)) continue;
    ok(`${name} link resolves: ${link}`, existsSync(resolve(dirname(file), link)));
  }
}
ok("framework links to protocol", fwText.includes("a2app-protocol.md"));
ok("protocol links to framework", prText.includes("agent-app-framework.md"));

// AC3: named terms exist in repo sources outside docs/.
const skip = new Set(["node_modules", ".git", "dist", ".sfpp-run", ".sfpp", "docs"]);
const self = join(root, "tests", "test_docs_spec.mjs");
const files = [];
const walk = (dir) => {
  for (const e of readdirSync(dir)) {
    if (skip.has(e)) continue;
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (st.size < 2_000_000 && p !== self) files.push(p);
  }
};
walk(root);
const corpus = files.map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } }).join("\n");

const terms = [
  "a2app", "authMode", "sidecar.json", "manifest.json", "operations.json", "/_a2app/account",
  "agent-app-framework", "@a2app/adapter-core", "blueprint-sidecar", "a2app-sidecar --check",
  "transports", "mcpUrl", "/.well-known/a2app.json", "/api/_a2app/mcp/", "X-A2App-Token",
  "X-A2App-App", "X-A2App-Approval", "app_mismatch", "not_read_only", "operation_blocked",
  "duplicate_request", "approval_required", "approvalKey", "previewOperation",
  "list_records", "get_record", "create_record", "update_record", "delete_record",
  "query_operation", "run_operation", "whoami", "/api/ops/", "/api/collections/",
  "/api/_a2app/describe", "/api/_a2app/tasks", "/api/_a2app/auth/device", "/api/_a2app/auth/token",
  "/api/_a2app/credentials", "/api/_a2app/session", "/api/_a2app/invites",
  "ownedBy", "multi-user", "record_not_found", "credential_invalid", "credential_revoked",
  "token_expired", "principal_inactive", "insufficient_scope", "sign_in_required", "signInUrl",
  "accountUrl", "verificationUri", "A2APP_PUBLIC_URL", "A2APP_HOST", "A2APP_FRAME_ANCESTORS",
  ".agent-token", "appliesWhen", "readOnly", "destructive", "idempotent", "upstream/",
  "scaffold", "validate", "bridge start", "catalogue", "tasks next", "--find",
];
for (const t of terms) ok(`repo contains term "${t}"`, corpus.includes(t));

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
