/**
 * The walk, as an agent uses it (A2APP-SPEC 4.1): the manual, a module that shows
 * each operation as the line that calls it, `--help` on an operation, the root
 * read as every other level is (its cut said, its `--all` honoured, its footer
 * runnable), arguments read as their declared types, many calls in one, and a
 * destructive call that answers with the link a person approves it at.
 *
 * Runs the built CLI against a real adapter (adapter-core). Standard library only.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createA2App, createA2AppServer, MemoryBinding } from "@a2app/adapter-core";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..", "..", "..");
const failures = [];
let passed = 0;
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) passed++;
  else failures.push(`  [FAIL] ${label}\n    expected: ${w}\n    actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

function cli(args, home, env = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [resolve(here, "..", "dist", "a2app.js"), ...args], {
      env: { ...process.env, A2APP_HOME: home, A2APP_TOOLKITS_DIR: join(REPO, "toolkits"), A2APP_APP: "", ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

const home = mkdtempSync(join(tmpdir(), "a2app-walk-home-"));
const dir = mkdtempSync(join(tmpdir(), "a2app-walk-app-"));
const manualPath = join(dir, "AGENT_APP.md");
writeFileSync(manualPath, "# Shop\n\nTake orders at the counter; stock the shelves at night.\n");

const calls = [];
// Wide enough that the root cuts its list: forty modules of long names.
const many = Array.from({ length: 120 }, (_, i) => ({ name: `aisle-${String(i).padStart(3, "0")}-with-a-long-name`, summary: "x".repeat(60) }));
const app = createA2App(
  new MemoryBinding({
    appId: "shop_walk",
    appName: "Shop",
    adapterVersion: "0.0.1",
    authMode: "none",
    entities: { items: { module: "counter", fields: [{ name: "name", type: "string", required: true }], seed: [] } },
    operations: {
      sell: (args) => (calls.push(["sell", args]), { sold: args }),
      clear: () => (calls.push(["clear"]), { cleared: true }),
    },
  }),
  {
    modules: [{ name: "counter", summary: "the till" }, ...many],
    operations: [
      {
        name: "sell",
        description: "Sell some of an item.",
        destructive: false,
        module: "counter",
        params: {
          item: { type: "string", required: true, description: "The item's name, as on its label." },
          qty: { type: "number", required: true, description: "How many." },
          phone: { type: "string", description: "The buyer's phone, kept as typed." },
          gift: { type: "boolean" },
        },
      },
      { name: "clear", description: "Clear the counter.", destructive: true, module: "counter", params: {} },
    ],
    credentials: [{ token: "agent-token", credentialId: "cred_agent", agentName: "agent", principal: "owner", scopes: ["*"] }],
    allowedOrigins: ["http://shop.test"],
    manualPath,
  },
);
const server = createA2AppServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}`;
const env = { A2APP_TOKEN: "agent-token" };

try {
  /* arriving */
  const manual = await cli([url, "manual"], home, env);
  ok("`manual` prints the app's manual", manual.code === 0 && manual.stdout.includes("Take orders at the counter"));
  const root = await cli([url], home, env);
  ok("the root names the manual first", root.stdout.includes(`→ a2app ${url} manual`));
  ok("a cut root says it was cut", /… \d+ more \(add --all\)/.test(root.stdout));
  ok("…and offers a line that runs", root.stdout.includes(`→ a2app ${url} --all`) && !root.stdout.includes("describe?all=true"));
  const all = await cli([url, "--all"], home, env);
  ok("--all at the root lists every module", all.code === 0 && all.stdout.includes("aisle-119-with-a-long-name") && !/more \(add --all\)/.test(all.stdout));

  /* a module, and one operation */
  const module = await cli([url, "counter"], home, env);
  ok("a module shows each operation with its parameters", module.stdout.includes(`a2app ${url} counter sell --item <string> --qty <number> [--phone <string>] [--gift <boolean>]`));
  ok("…and which need a person", module.stdout.includes("clear   needs a person's approval"));
  const help = await cli([url, "counter", "sell", "--help"], home, env);
  ok("--help after an operation shows it in full", help.code === 0 && help.stdout.includes("PARAMETERS") && help.stdout.includes("The item's name, as on its label."));

  /* calling */
  calls.length = 0;
  const sold = await cli([url, "counter", "sell", "--item", "tea", "--qty", "2", "--phone", "0123456789", "--gift", "true"], home, env);
  check("arguments arrive as their declared types", [sold.code, calls[0]?.[1]], [0, { item: "tea", qty: 2, phone: "0123456789", gift: true }]);
  calls.length = 0;
  const batch = await cli([url, "counter", "sell", "--qty", "1", "--items", '[{"item":"tea"},{"item":"cake","qty":3}]'], home, env);
  check("--items runs the operation once per item, the other flags under each", [batch.code, calls.map((c) => c[1])], [0, [{ qty: 1, item: "tea" }, { qty: 3, item: "cake" }]]);
  const badItems = await cli([url, "counter", "sell", "--items", "not json"], home, env);
  ok("--items that is not a list says how to write one", badItems.code !== 0 && badItems.stderr.includes("--items is not valid JSON"));

  /* a person approves */
  calls.length = 0;
  const asked = await cli([url, "counter", "clear"], home, env);
  ok("a destructive call answers with the link a person approves it at", asked.code === 1 && asked.stdout.includes("Send the person this link to approve it: ") && asked.stdout.includes("/_a2app/account#approval=apr_"));
  ok("…and says nothing ran, and what to do after", asked.stdout.includes("Nothing has run yet") && asked.stdout.includes("Run the same command again"));
  check("…and nothing ran", calls.length, 0);
  const id = /#approval=(apr_[0-9a-f]+)/.exec(asked.stdout)?.[1];
  const decided = await fetch(`${url}/api/_a2app/approvals/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://shop.test" },
    body: JSON.stringify({ approve: true }),
  });
  check("the person's approval runs it", [decided.status, calls.length], [200, 1]);
  const collected = await cli([url, "counter", "clear"], home, env);
  ok("the same command then gives the result", collected.code === 0 && collected.stdout.includes('"cleared":true'));
} finally {
  await new Promise((r) => server.close(r));
}

if (failures.length) {
  console.log(`walk: ${failures.length} check(s) FAILED (${passed} passed)\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(`walk: all ${passed} checks passed`);
