/**
 * Operating an app without the `a2app` CLI (spec/v0_2/transports.md): over its
 * MCP server or over HTTP, in the order the app asks for.
 *
 * The plugin is the agent's transport, so the plugin follows the order. An app
 * that puts MCP or HTTP first is operated that way; any other one through the
 * CLI, and through the first of the rest when the CLI is not installed. A
 * refusal is the app's answer on all of them, so nothing here tries the next
 * transport because one said no.
 *
 * It holds what the CLI would hold, and no more: `A2APP_TOKEN` (for the app
 * `A2APP_APP` names), the credential `a2app <app> login` stored, else the app's
 * own `.agent-token`. A token is sent only after the app at that address has
 * said, without it, that it is the app expected.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runA2App, type CliResult } from "./cli.js";

/** One request, as each transport but the CLI says it. */
export interface WireCall {
  http: { method: string; path: string; query?: Record<string, string>; body?: unknown; headers?: Record<string, string> };
  mcp: { tool: string; args: Record<string, unknown> };
}

/** One request over the transport that was chosen. */
export type Send = (call: WireCall) => Promise<CliResult>;

/** One tool call. */
export interface OperateCall {
  /** the app: its directory, its registered id or name, or its address */
  dir: string;
  /** `a2app` arguments, the app first */
  argv: string[];
  /** the same without the CLI: one request, or what takes several */
  wire: WireCall | ((send: Send) => Promise<CliResult>);
}

type Transport = "cli" | "mcp" | "http";
const DEFAULT_ORDER: Transport[] = ["cli", "mcp", "http"];
const PROTOCOL = "2025-11-25";

interface App {
  baseUrl: string;
  appId: string;
  token: string | null;
  mcpUrl: string | null;
  order: Transport[];
}

const readJson = (file: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

function home(): string {
  const override = process.env["A2APP_HOME"];
  return override && override.trim() !== "" ? resolve(override) : join(homedir(), ".a2app");
}

/** One path segment: ids and names are the app's text. */
export function segment(value: string): string {
  if (value === "" || value === "." || value === "..") throw new Error(`"${value}" cannot be addressed over HTTP`);
  return encodeURIComponent(value);
}

function orderOf(declared: unknown): Transport[] {
  const list = Array.isArray(declared) ? declared.filter((t): t is Transport => DEFAULT_ORDER.includes(t as Transport)) : [];
  return list.length > 0 ? list : DEFAULT_ORDER;
}

/** The app's directory, when `dir` names one on this machine. */
function directoryOf(dir: string): string | null {
  if (/^https?:\/\//i.test(dir)) return null;
  if (existsSync(join(dir, "manifest.json")) && statSync(dir).isDirectory()) return resolve(dir);
  const apps = readJson(join(home(), "registry.json"))?.["apps"];
  if (!Array.isArray(apps)) return null;
  const byId = apps.filter((a: { id?: unknown }) => a?.id === dir);
  // A name two apps have names neither.
  const hits = byId.length > 0 ? byId : apps.filter((a: { name?: unknown }) => a?.name === dir);
  return hits.length === 1 && typeof hits[0]?.path === "string" ? hits[0].path : null;
}

function storedToken(origin: string, appId: string): string | null {
  const list = readJson(join(home(), "credentials.json"))?.["credentials"];
  if (!Array.isArray(list)) return null;
  const here = list.filter((c: { origin?: unknown }) => c?.origin === origin);
  const hit = here.find((c: { appId?: unknown }) => c.appId === appId) ?? here.find((c: { appId?: unknown }) => c.appId === undefined);
  return typeof hit?.token === "string" ? hit.token : null;
}

/** The app an address is held to, once the CLI has been there (`known-apps.json`). */
function pinnedApp(origin: string): string | null {
  const apps = readJson(join(home(), "known-apps.json"))?.["apps"];
  const known = Array.isArray(apps) ? apps.find((a: { origin?: unknown }) => a?.origin === origin) : undefined;
  return typeof known?.appId === "string" ? known.appId : null;
}

async function identityOf(baseUrl: string): Promise<Record<string, unknown> | null> {
  for (const path of ["/.well-known/a2app.json", "/api/_a2app"]) {
    try {
      const res = await fetch(baseUrl + path, { signal: AbortSignal.timeout(5_000), redirect: "error" });
      const doc = res.ok ? ((await res.json()) as Record<string, unknown>) : null;
      if (doc?.["a2app"] === true) return doc;
    } catch {
      /* not answering there */
    }
  }
  return null;
}

/** The app as it answers now, or why it cannot be reached. */
async function find(dir: string): Promise<App | { problem: string }> {
  const local = directoryOf(dir);
  let baseUrl: string;
  let expected: string | null = null;
  let own: string | null = null;
  if (local !== null) {
    const manifest = readJson(join(local, "manifest.json")) ?? {};
    expected = typeof manifest["id"] === "string" ? manifest["id"] : null;
    // A candidate takes all operate traffic while it is up, as it does for the
    // CLI: test data never reaches the live app.
    const dev = readJson(join(local, ".a2app", "dev.json"));
    const port = dev === null ? manifest["port"] : dev["port"];
    if (typeof dev?.["url"] !== "string" && typeof port !== "number") return { problem: `${dir} has no port: serve it first` };
    baseUrl = typeof dev?.["url"] === "string" ? dev["url"] : `http://127.0.0.1:${String(port)}`;
    try {
      own = readFileSync(join(local, ".agent-token"), "utf8").trim() || null;
    } catch {
      /* an app that was never served has none */
    }
  } else if (/^https?:\/\//i.test(dir)) {
    baseUrl = dir.replace(/\/+$/, "");
    if (!URL.canParse(baseUrl)) return { problem: `${baseUrl} is not an address` };
    expected = pinnedApp(new URL(baseUrl).origin);
  } else {
    return { problem: `${dir} is not an Agent App's folder, a registered app or an address` };
  }

  const identity = await identityOf(baseUrl);
  const appId = (identity?.["app"] as { id?: unknown } | undefined)?.id;
  if (identity === null || typeof appId !== "string") return { problem: `nothing answers as an Agent App at ${baseUrl}` };
  if (expected !== null && appId !== expected) return { problem: `${baseUrl} answers as app ${appId}, not ${expected}: nothing was sent to it` };

  const only = process.env["A2APP_APP"]?.trim();
  const handed = process.env["A2APP_TOKEN"]?.trim() || null;
  if (handed !== null && only && only !== appId) return { problem: `A2APP_TOKEN is for the app ${only} (A2APP_APP), and this is ${appId}: nothing was sent` };
  const origin = new URL(baseUrl).origin;
  const path = identity["mcpUrl"];
  const mcpUrl = typeof path === "string" && /^\/[^/\\]/.test(path) ? origin + path : null;
  return { baseUrl, appId, token: handed ?? storedToken(origin, appId) ?? own, mcpUrl, order: orderOf(identity["transports"]) };
}

function answer(status: number, json: unknown): CliResult {
  const ok = status < 300;
  const doc = json as { message?: unknown; code?: unknown } | null;
  return { code: ok ? 0 : 1, ok, stdout: JSON.stringify(json ?? null), stderr: ok ? "" : String(doc?.message ?? doc?.code ?? `HTTP ${status}`), json };
}

const unreachable = (why: string): CliResult => ({ code: 3, ok: false, stdout: "", stderr: why, json: null });

async function overHttp(app: App, call: WireCall): Promise<CliResult> {
  const query = new URLSearchParams(call.http.query ?? {}).toString();
  const res = await fetch(`${app.baseUrl}${call.http.path}${query ? `?${query}` : ""}`, {
    method: call.http.method,
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: {
      "content-type": "application/json",
      "x-a2app-app": app.appId,
      "x-a2app-agent": process.env["A2APP_AGENT"] ?? "plugin",
      ...(app.token !== null ? { "x-a2app-token": app.token } : {}),
      ...(call.http.headers ?? {}),
    },
    ...(call.http.body !== undefined ? { body: JSON.stringify(call.http.body) } : {}),
  });
  return answer(res.status, await res.json().catch(() => null));
}

async function overMcp(app: App & { mcpUrl: string }, call: WireCall): Promise<CliResult> {
  const res = await fetch(app.mcpUrl, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      ...(app.token !== null ? { authorization: `Bearer ${app.token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: call.mcp.tool, arguments: call.mcp.args } }),
  });
  const reply = (await res.json().catch(() => null)) as { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message?: string; data?: unknown } } | null;
  if (reply?.result === undefined) return answer(res.status < 300 ? 400 : res.status, reply?.error?.data ?? reply?.error ?? reply);
  const text = reply.result.content?.[0]?.text ?? "null";
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { message: text };
  }
  return answer(reply.result.isError === true ? 400 : 200, json);
}

/**
 * Run one operate call by the first transport of the app's order that can be
 * reached. The common case costs nothing: an app on this machine whose manifest
 * puts the CLI first, or says nothing, goes straight to it. One that is not here
 * is asked for its order first.
 */
export async function runOperate(cliBin: string, call: OperateCall): Promise<CliResult> {
  const local = directoryOf(call.dir);
  const declared = local === null ? undefined : readJson(join(local, "manifest.json"))?.["transports"];
  let order = orderOf(declared);
  let missing: CliResult | null = null;
  if (local !== null && order[0] === "cli") {
    const result = await runA2App(cliBin, call.argv);
    if (result.missing !== true) return result;
    missing = result;
  }
  const app = await find(call.dir);
  if ("problem" in app) {
    // The CLI says it better, where there is one: it also starts from a dev
    // record, a pin, or a login that this does not know of.
    if (missing === null) {
      const result = await runA2App(cliBin, call.argv);
      if (result.missing !== true) return result;
      missing = result;
    }
    return unreachable(`${missing.stderr}\n${app.problem}`);
  }
  if (!Array.isArray(declared)) order = app.order;
  for (const transport of [...order, ...DEFAULT_ORDER.filter((t) => !order.includes(t))]) {
    if (transport === "cli") {
      if (missing !== null) continue;
      const result = await runA2App(cliBin, call.argv);
      if (result.missing !== true) return result;
      missing = result;
      continue;
    }
    if (transport === "mcp" && app.mcpUrl === null) continue;
    let wrote = false;
    const send: Send = (one) => {
      wrote ||= one.http.method !== "GET";
      return transport === "mcp" ? overMcp(app as App & { mcpUrl: string }, one) : overHttp(app, one);
    };
    try {
      return typeof call.wire === "function" ? await call.wire(send) : await send(call.wire);
    } catch (err) {
      // Reached and then lost: a write may have happened, so it is not repeated
      // by another route. Only reading moves on.
      if (wrote) return unreachable(`${app.baseUrl} stopped answering: ${(err as Error).message}`);
    }
  }
  return unreachable(missing?.stderr ?? `${app.baseUrl} could not be reached`);
}

/**
 * Invoke an operation found at `path`. At a record's place the CLI fills in the
 * parameter that takes the record, so this does too: the record's own screen
 * names it (`targetParam`).
 */
export function operationCall(path: string[], operation: string, fields: Record<string, unknown>): (send: Send) => Promise<CliResult> {
  return async (send) => {
    let args = fields;
    if (path.length === 3) {
      const screen = await send({
        http: { method: "GET", path: `/api/_a2app/describe/${path.map(segment).join("/")}` },
        // Encoded over MCP too, where a path may also carry a query.
        mcp: { tool: "describe", args: { path: path.map(segment).join("/") } },
      });
      if (!screen.ok) return screen;
      const list = (screen.json as { operations?: { name?: unknown; targetParam?: unknown; available?: unknown; blocked?: unknown }[] } | null)?.operations ?? [];
      const found = list.find((o) => o.name === operation);
      // What the record's own screen says, as the CLI says it.
      if (found?.available === false) return answer(409, { ok: false, code: "operation_blocked", message: `${operation} is blocked here: ${String(found.blocked ?? "its condition does not hold")}` });
      const target = found?.targetParam;
      if (typeof target === "string" && args[target] === undefined) args = { ...args, [target]: path[2] };
    }
    return send({
      // A destructive call by an agent answers approval_required with the link a
      // person approves it at; the same call made again collects its result.
      http: { method: "POST", path: `/api/ops/${segment(operation)}`, body: args },
      mcp: { tool: "run_operation", args: { operation, args } },
    });
  };
}

/** Take the next task the app queued, waiting up to `waitMs` (`tasks next`). */
export function nextTaskCall(waitMs: number, capability: string | null): (send: Send) => Promise<CliResult> {
  return async (send) => {
    const until = Date.now() + (Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0);
    for (;;) {
      const listed = await send({ http: { method: "GET", path: "/api/_a2app/tasks", query: { status: "submitted" } }, mcp: { tool: "tasks", args: { action: "list" } } });
      if (!listed.ok) return listed;
      const tasks = (listed.json as { tasks?: { id?: unknown; request?: { capability?: unknown } }[] } | null)?.tasks ?? [];
      for (const task of tasks) {
        if (typeof task.id !== "string" || (capability !== null && task.request?.capability !== capability)) continue;
        const claimed = await send({ http: { method: "POST", path: `/api/_a2app/tasks/${segment(task.id)}/claim`, body: {} }, mcp: { tool: "tasks", args: { action: "claim", id: task.id } } });
        // Somebody else's by now: the next one.
        if (!claimed.ok && (claimed.json as { code?: unknown } | null)?.code === "task_not_claimable") continue;
        return claimed.ok ? answer(200, { ok: true, task: claimed.json }) : claimed;
      }
      if (Date.now() >= until) return answer(200, { ok: true, task: null });
      await new Promise((done) => setTimeout(done, Math.min(2_000, Math.max(0, until - Date.now()))));
    }
  };
}
