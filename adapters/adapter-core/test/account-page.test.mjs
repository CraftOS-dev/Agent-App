/**
 * The account page against the adapter it talks to: a person gives an agent
 * read-only access, by approving its sign-in and by creating a token. The page
 * is the one every starter ships (toolkits/blueprint-react-node/template, held
 * to its copies by that kit's own test); its script runs here on as much of a
 * DOM as it uses, and its requests are answered by a real adapter.
 */
import { readFileSync } from "node:fs";
import { createA2App, MemoryBinding } from "../dist/index.js";

const failures = [];
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) failures.push(`${label}\n    expected: ${w}\n    actual:   ${g}`);
};
const ok = (label, cond) => check(label, Boolean(cond), true);

const HOST = "127.0.0.1:9973";
const ORIGIN = `http://${HOST}`;
const ADMIN = "admin-token-page";

/* ----------------------------------------------------------------- the app */

const entity = (module) => ({ module, fields: [{ name: "title", type: "string", required: true }], seed: [] });
// More than a module's screen holds, so what it lists is cut unless asked for whole.
const shelves = Array.from({ length: 200 }, (_, i) => `shelf_with_a_long_name_${String(i).padStart(3, "0")}`);
const app = createA2App(
  new MemoryBinding({
    appId: "page",
    appName: "Page",
    authMode: "multi-user",
    entities: { notes: entity("desk"), drafts: entity("desk"), ...Object.fromEntries(shelves.map((name) => [name, entity("store room")])) },
  }),
  {
    modules: [{ name: "desk" }, { name: "store room" }, { name: "tools" }],
    operations: [{ name: "tidy", description: "Tidy up.", destructive: false, module: "tools", params: {} }],
    operationRunners: { tidy: () => ({}) },
    permissionsOf: (p) => (p.role === "owner" ? ["*"] : ["data:notes:read", "data:notes:write", "op:tidy"]),
    allowedOrigins: [ORIGIN],
    credentials: [{ token: ADMIN, credentialId: "cred_local", agentName: "local", principal: "owner", scopes: ["*"], admin: true }],
  },
);
const everyRead = ["drafts", "notes", ...shelves].map((name) => `data:${name}:read`).sort();

async function call(method, path, headers = {}, body) {
  const url = new URL(path, ORIGIN);
  return app.handle({ method, path: decodeURIComponent(url.pathname), query: Object.fromEntries(url.searchParams), headers: { host: HOST, ...headers }, body });
}

async function join(role, login) {
  const invite = (await call("POST", "/api/_a2app/invites", { "x-a2app-token": ADMIN }, { role })).json;
  const signup = await call("POST", `/api/_a2app/invites/${invite.code}`, { origin: ORIGIN }, { name: login, login, password: "a long enough password" });
  return { origin: ORIGIN, cookie: signup.headers["set-cookie"].split(";")[0] };
}

/* ------------------------------------------------------------- the browser */

class Node {
  constructor(tag, text = "") {
    Object.assign(this, { tag, text, attrs: {}, children: [], listeners: {}, value: "" });
  }
  setAttribute(name, value) {
    this.attrs[name] = value;
    if (name === "value") this.value = value;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(text) {
    this.text = text;
    this.children = [];
  }
  /** Every node at and under this one, in order. */
  all() {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
}

class FormData {
  constructor(form) {
    this.nodes = form.all();
  }
  get(name) {
    const field = this.nodes.find((n) => n.attrs.name === name);
    if (field?.tag !== "select") return field?.value ?? null;
    const options = field.all().filter((n) => n.tag === "option");
    return (options.find((o) => "selected" in o.attrs) ?? options[0]).value;
  }
}

const html = readFileSync(new URL("../../../toolkits/blueprint-react-node/template/a2app-account.html", import.meta.url), "utf8");
const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
const settle = () => new Promise((r) => setTimeout(r, 20));

/** The page opened at `hash` by a signed-in person. `broken` is a path that fails. */
async function open(person, hash = "", broken = null) {
  const root = new Node("main");
  const window = { addEventListener() {} };
  window.parent = window;
  const fetch = async (path, { method, body }) => {
    const reply = broken !== null && path.startsWith(broken) ? { status: 503, json: { message: "Out of order." } } : await call(method, path, { "sec-fetch-site": "same-origin", ...person }, body && JSON.parse(body));
    return { status: reply.status, ok: reply.status < 300, json: async () => reply.json };
  };
  new Function("document", "window", "location", "history", "Node", "FormData", "fetch", script)(
    { getElementById: () => root, createElement: (tag) => new Node(tag), createTextNode: (text) => new Node("#text", text) },
    window, { hash, pathname: "/_a2app/account", origin: ORIGIN }, {}, Node, FormData, fetch,
  );
  await settle();
  const find = (tag, test) => root.all().find((n) => n.tag === tag && test(n));
  return {
    text: () => root.textContent,
    async approve() {
      await find("button", (n) => n.textContent === "Approve").listeners.click();
      await settle();
    },
    async createToken(agentName) {
      find("input", (n) => n.attrs.name === "agentName").value = agentName;
      await find("form", (n) => n.textContent.includes("Create access token")).listeners.submit({ preventDefault() {} });
      await settle();
    },
  };
}

/* ------------------------------------------------- approving a sign-in */

const ask = async (scopes) => (await call("POST", "/api/_a2app/auth/device", {}, { agentName: "Agent", ...(scopes ? { scopes } : {}) })).json;
/** What the agent is given once the person has approved on the page. */
async function redeem(asked, page) {
  const confirmation = /this confirmation code:([A-Z]{4}-[A-Z]{4})/.exec(page.text())?.[1];
  return (await call("POST", "/api/_a2app/auth/token", {}, { deviceCode: asked.deviceCode, confirmation })).json;
}

const owner = await join("owner", "olive");
const member = await join("member", "bob");
check("(whoami writes an owner's reach as `*`)", (await call("GET", "/api/_a2app/whoami", owner)).json.scopes, ["*"]);

{
  const asked = await ask();
  const page = await open(owner, `#approve/${asked.userCode}`);
  await page.approve();
  ok("someone with every permission approves an agent that only reads", page.text().includes("Approved."));
  check("…and it reads everything there is, and changes nothing", (await redeem(asked, page)).credential?.scopes?.sort(), everyRead);
}
{
  const asked = await ask();
  const page = await open(member, `#approve/${asked.userCode}`);
  await page.approve();
  check("someone who may do less gives what they may read", (await redeem(asked, page)).credential?.scopes, ["data:notes:read"]);
}
{
  const asked = await ask(["data:drafts:read", "data:drafts:write", "op:tidy"]);
  const page = await open(owner, `#approve/${asked.userCode}`);
  await page.approve();
  check("an agent that asked for less gets the reading part of it", (await redeem(asked, page)).credential?.scopes, ["data:drafts:read"]);
}
{
  const asked = await ask(["op:tidy"]);
  const page = await open(owner, `#approve/${asked.userCode}`);
  await page.approve();
  ok("one that asked to read nothing is not approved to only read", page.text().includes("There is nothing to read that it asked for."));
}
for (const broken of ["/api/_a2app/whoami", "/api/_a2app/describe", "/api/_a2app/describe/store%20room"]) {
  const asked = await ask();
  const page = await open(owner, `#approve/${asked.userCode}`, broken);
  await page.approve();
  ok(`what there is to read not being known (${broken}) is said`, page.text().includes("Out of order."));
  check("…and approves nothing", (await redeem(asked, page)).code, "authorization_pending");
}

/* --------------------------------------------------- creating a token */

for (const [who, person, want] of [["with every permission", owner, everyRead], ["who may do less", member, ["data:notes:read"]]]) {
  const page = await open(person);
  await page.createToken("Laptop");
  ok(`someone ${who} creates a token that only reads`, page.text().includes("Copy this token now"));
  const { credentials } = (await call("GET", "/api/_a2app/credentials", person)).json;
  check("…everything they may read", credentials.find((c) => c.agentName === "Laptop")?.scopes?.sort(), want);
}

if (failures.length > 0) {
  console.error(`✗ account page: ${failures.length} failure(s)\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log("✓ account page: read-only access, approved and created");
