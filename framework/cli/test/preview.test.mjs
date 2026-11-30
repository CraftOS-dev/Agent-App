/**
 * Previews of destructive operations (spec/v0_2/approvals.md) as the framework
 * sees them: what the gate refuses, and what an agent is shown on the CLI before
 * the line that would run the call.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateOperations } from "../dist/lib/frameworkFiles.js";

const here = dirname(fileURLToPath(import.meta.url));
const failures = [];
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) failures.push(`${label}\n    expected: ${w}\n    actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

const dir = mkdtempSync(join(tmpdir(), "a2app-preview-"));
const home = mkdtempSync(join(tmpdir(), "a2app-preview-home-"));
try {
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ modules: [{ name: "desk" }] }));
  const problems = (operations) => {
    writeFileSync(join(dir, "operations.json"), JSON.stringify({ operations }));
    return validateOperations(dir).map((p) => p.message);
  };
  const clear = { name: "clear-done", destructive: true, module: "desk", params: {}, preview: "list-done" };
  const list = { name: "list-done", destructive: false, readOnly: true, module: "desk", params: {} };
  check("the gate passes a preview that is one", problems([clear, list]), []);
  check("an app with none is as it was", problems([{ ...clear, preview: undefined }, list]), []);
  for (const [why, operations, says] of [
    ["is not declared", [clear], /names "list-done", which is not declared/],
    ["changes things", [clear, { ...list, readOnly: false }], /must be readOnly/],
    ["is on an operation nobody approves", [{ ...clear, destructive: false }, list], /for a destructive operation/],
    ["takes other params", [clear, { ...list, params: { since: { type: "datetime" } } }], /takes "since", which clear-done does not/],
    ["is not a name", [{ ...clear, preview: 1 }, list], /name of a read-only operation/],
  ]) {
    const found = problems(operations);
    ok(`the gate refuses one that ${why}: ${JSON.stringify(found)}`, found.length === 1 && says.test(found[0]));
  }

  /* what the CLI shows */
  let reply = {};
  const server = createServer((req, res) => {
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/.well-known/a2app.json") return send(200, { a2app: true, protocol: "0.2", adapterVersion: "0", app: { id: "p", name: "P" }, schemaVersion: "s", serverNow: "", serverTzOffsetMinutes: 0, authMode: "none", accountUrl: "/x", transports: ["cli", "http"] });
    if (req.url === "/api/_a2app/describe") return send(200, { level: "root", app: { id: "p", name: "P" }, modules: [{ name: "desk", entities: 0, operations: 1, access: "full" }], conventions: {}, next: ["describe/desk"] });
    if (req.url === "/api/_a2app/describe/desk") return send(200, { level: "module", path: "desk", entities: [], operations: [{ name: "clear-done", destructive: true }], next: ["desk clear-done"] });
    if (req.url === "/api/ops/clear-done") return send(428, { a2app: true, ok: false, code: "approval_required", message: "needs approval", approvalKey: "k123", ...reply });
    return send(404, {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const ask = () =>
    new Promise((done) => {
      const child = spawn(process.execPath, [resolve(here, "..", "dist", "a2app.js"), url, "desk", "clear-done"], { env: { ...process.env, A2APP_HOME: home, A2APP_TOKEN: "t" }, windowsHide: true });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => done({ code, out }));
    });
  try {
    const plain = await ask();
    ok("with no preview the CLI says what it did", plain.code === 1 && plain.out.includes("--approve k123") && !plain.out.includes("What it would do"));
    reply = { reason: "asked", preview: { tasks: [{ id: "a", title: "Book the venue" }] }, previewOperation: "list-done", previewOmitted: 7 };
    const shown = await ask();
    ok("with one it shows what would go, before the line that runs it", shown.out.includes("Book the venue") && shown.out.includes("and 7 more") && shown.out.includes("list-done"));
    ok("…and still the line itself", shown.code === 1 && shown.out.includes("--approve k123"));
  } finally {
    await new Promise((r) => server.close(r));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`preview: ${failures.length} check(s) FAILED\n`);
  for (const f of failures) console.error(`  [FAIL] ${f}\n`);
  process.exit(1);
}
console.log("preview: all checks passed");
