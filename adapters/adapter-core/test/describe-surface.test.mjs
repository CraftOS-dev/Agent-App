/**
 * What an agent reads before it acts (A2APP-SPEC 3): each operation's
 * parameters where the operation is found, one operation in full, the app's
 * manual, an operation outside the caller's grant shown with the reason, and a
 * whoami that does not list every scope of an app the caller holds whole.
 *
 * Standard library only, run directly.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createA2App, createA2AppServer, MemoryBinding } from "../dist/index.js";

const failures = [];
let passed = 0;
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) passed++;
  else failures.push(`  [FAIL] ${label}\n         got:  ${g}\n         want: ${w}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

const FULL = "a2app_full";
const NARROW = "a2app_narrow";
const dir = mkdtempSync(join(tmpdir(), "a2app-describe-"));
const manualPath = join(dir, "AGENT_APP.md");
writeFileSync(manualPath, "# Desk\n\nWhat this app is for, and how to do the common jobs.\n");

function build(config = {}) {
  return createA2App(
    new MemoryBinding({
      appId: "desk_app",
      appName: "Desk",
      adapterVersion: "0.9.9",
      authMode: "none",
      entities: {
        notes: { module: "desk", summary: "what people wrote", fields: [{ name: "title", type: "string", required: true }], seed: [] },
      },
      operations: { tidy: () => ({ tidied: 1 }), file: () => ({ filed: true }), archive: () => ({ archived: true }) },
    }),
    {
      modules: [{ name: "desk", summary: "notes" }],
      operations: [
        {
          name: "tidy",
          description: "Tidy the desk.",
          destructive: false,
          module: "desk",
          params: {
            mode: { type: "enum", values: ["quick", "deep"], required: true, description: "How hard to tidy." },
            note: { type: "ref", entity: "notes", description: "Only this note." },
          },
        },
        { name: "file", description: "File a note away.", destructive: false, module: "desk", params: { label: { type: "string" } } },
        { name: "archive", description: "Archive a note.", destructive: true, module: "desk", entity: "notes", params: { note: { type: "ref", entity: "notes", required: true } } },
      ],
      credentials: [
        { token: FULL, credentialId: "cred_full", agentName: "full", principal: "owner", scopes: ["*"] },
        { token: NARROW, credentialId: "cred_narrow", agentName: "narrow", principal: "owner", scopes: ["op:tidy", "data:notes:read"] },
      ],
      manualPath,
      ...config,
    },
  );
}

const server = createA2AppServer(build());
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (path, token = FULL) => {
  const res = await fetch(base + path, { headers: { "x-a2app-token": token } });
  return { status: res.status, json: await res.json() };
};

/* the module screen */
const module = (await get("/api/_a2app/describe/desk")).json;
const tidy = module.operations.find((o) => o.name === "tidy");
check("a module shows each operation as the line that calls it", tidy?.signature, "--mode <quick|deep> [--note <ref:notes>]");
check("…an operation with no parameters shows an empty one", module.operations.find((o) => o.name === "file")?.signature, "[--label <string>]");
check("…and moves to one operation in full", module.next.includes("describe/desk/{operation}"), true);
const narrowModule = (await get("/api/_a2app/describe/desk", NARROW)).json;
check("an operation outside the grant stays, with the reason", narrowModule.operations.find((o) => o.name === "file")?.blocked, "not in your grant (op:file): ask the person for it");
check("…and one inside it carries no reason", narrowModule.operations.find((o) => o.name === "tidy")?.blocked, undefined);
const allNames = (await get("/api/_a2app/describe/desk?all=true")).json;
check("?all=true is names only", allNames.operations.map((o) => Object.keys(o).sort()), [["destructive", "name"], ["destructive", "name"]]);

/* one operation */
const op = (await get("/api/_a2app/describe/desk/tidy")).json;
check("an operation opens as its own level", [op.level, op.path, op.name, op.description], ["operation", "desk/tidy", "tidy", "Tidy the desk."]);
check("…with every parameter in full", op.params.mode, { type: "enum", values: ["quick", "deep"], required: true, description: "How hard to tidy." });
check("…its signature, and where it runs", [op.signature, op.next[0]], ["--mode <quick|deep> [--note <ref:notes>]", "desk tidy"]);
const entityOp = (await get("/api/_a2app/describe/desk/archive")).json;
check("an entity's operation opens too, and points to its record", [entityOp.level, entityOp.entity, entityOp.next[0]], ["operation", "notes", "describe/desk/notes/{id}"]);
check("an entity is still an entity", (await get("/api/_a2app/describe/desk/notes")).json.level, "entity");
check("a name that is neither says so", (await get("/api/_a2app/describe/desk/nope")).json.code, "unknown_entity");

/* the manual */
const root = (await get("/api/_a2app/describe")).json;
check("the root names the manual first", root.next[0], "describe/manual");
const manual = (await get("/api/_a2app/describe/manual")).json;
check("the manual is the app's AGENT_APP.md, whole", [manual.level, manual.text?.startsWith("# Desk"), manual.chars > 0], ["manual", true, true]);
check("the conventions say how to do many in one call", typeof root.conventions.many, "string");

/* whoami */
check("whoami writes everything as *", (await get("/api/_a2app/whoami")).json.scopes, ["*"]);
check("…and lists a narrower grant", (await get("/api/_a2app/whoami", NARROW)).json.scopes, ["data:notes:read", "op:tidy"]);

await new Promise((r) => server.close(r));

/* a manual longer than its budget */
const longPath = join(dir, "LONG.md");
writeFileSync(longPath, `# Desk\n\nIntro.\n\n## Modules\n\n- desk\n\n## Conventions\n\n${"Keep it tidy. ".repeat(700)}\n\n## Work the app asks for\n\n${"Do the job well. ".repeat(400)}\n`);
const long = createA2AppServer(build({ manualPath: longPath }));
await new Promise((r) => long.listen(0, "127.0.0.1", r));
const longBase = `http://127.0.0.1:${long.address().port}`;
const cut = await (await fetch(longBase + "/api/_a2app/describe/manual", { headers: { "x-a2app-token": FULL } })).json();
check("a manual over its budget is cut at a section, and says so", [cut.text.endsWith("Keep it tidy."), cut.truncated > 0, cut.chars > 12000, cut.next[0]], [true, true, true, "describe/manual?all=true"]);
ok("…within the budget", cut.text.length <= 12000);
const whole = await (await fetch(longBase + "/api/_a2app/describe/manual?all=true", { headers: { "x-a2app-token": FULL } })).json();
check("?all=true returns it whole", [whole.text.length, whole.truncated], [whole.chars, undefined]);
await new Promise((r) => long.close(r));

/* no manual, and a module that would hide it */
const bare = createA2AppServer(build({ manualPath: join(dir, "missing.md") }));
await new Promise((r) => bare.listen(0, "127.0.0.1", r));
const bareBase = `http://127.0.0.1:${bare.address().port}`;
const bareRoot = await (await fetch(bareBase + "/api/_a2app/describe", { headers: { "x-a2app-token": FULL } })).json();
check("an app with no manual names none", bareRoot.next.includes("describe/manual"), false);
await new Promise((r) => bare.close(r));
let refused = "";
try {
  build({ modules: [{ name: "desk" }, { name: "manual" }] });
} catch (e) {
  refused = String(e.message);
}
ok("a module may not be named manual", refused.includes('may not be named "manual"'));

if (failures.length) {
  console.log(`describe surface: ${failures.length} check(s) FAILED (${passed} passed)\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(`describe surface: all ${passed} checks passed`);
