/**
 * The MCP binding (spec/v0_2/transports.md §6): this app as a Model Context
 * Protocol server, over stateless Streamable HTTP.
 *
 * It is a second way to say the same requests, and nothing more. Every tool call
 * becomes ONE ordinary request through the adapter's own router, so the fixed
 * chain (origin → credential → scope → guard → backend → read-back), approval,
 * idempotency, rate limits and the audit log are the ones HTTP callers meet —
 * not copies of them. There is no second place where a rule could be missing.
 *
 * Three choices follow from what the framework already promises:
 *
 *  - **The tool list does not grow with the app.** Ten tools, the same in every
 *    app, walking the app the way the CLI does. One tool per operation would put
 *    the whole model in every caller's context before it did anything.
 *  - **The app's id is in the address.** A client that stored this URL can't end
 *    up operating another app that now answers on the same origin.
 *  - **A credential, never a session.** The request is handed to the router
 *    without its cookies and browser markers, so nothing an app's own page could
 *    do by being signed in reaches here.
 *
 * Both eras of the protocol are answered: 2026-07-28, where every request stands
 * alone, and the handshake revisions before it, answered without keeping any
 * session. No SDK: the surface is a dozen messages, and an adapter's dependencies
 * are every app's dependencies.
 */
import { AGENT_TEXT, boundAppText } from "./agentText.js";
import type { A2AppReply, A2AppRequest } from "./types.js";

/** Where the endpoint lives; the app's id is the next segment. */
export const MCP_PREFIX = "/api/_a2app/mcp";

/** The stateless revision, where each request carries its own version. */
export const MCP_VERSION = "2026-07-28";
/** The handshake revisions still answered, newest first. All used this same
 *  endpoint shape, and none of them requires a server to keep a session. */
export const MCP_LEGACY_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26"];
/** What a request without a version header meant before the header existed. */
const VERSION_WHEN_UNSTATED = "2025-03-26";

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER = "io.modelcontextprotocol/serverInfo";
/** How long a client may reuse the tool list: it changes only with the adapter. */
const LIST_TTL_MS = 3_600_000;
/** An app's name is app text in an agent's context: one line, and short. */
const NAME_MAX = 80;

const RPC = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  UNKNOWN_METHOD: -32601,
  INVALID_PARAMS: -32602,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_VERSION: -32022,
  /** Ours, so outside the range JSON-RPC and MCP reserve. */
  APP_MISMATCH: 409,
} as const;

/** The endpoint's path for one app, as identity publishes it. */
export function mcpPathFor(appId: string): string {
  return `${MCP_PREFIX}/${encodeURIComponent(appId)}`;
}

export interface McpDeps {
  appId: string;
  appName: string | null;
  adapterVersion: string;
  /** the identity document, for `whoami` */
  identity: () => Record<string, unknown>;
  /** the order the app asks agents to try (spec §2), as this caller is told it */
  transportsFor: (req: A2AppRequest | null) => string;
  modules: () => string[];
  /** the adapter's router: where every tool call goes */
  route: (req: A2AppRequest) => Promise<A2AppReply | null>;
  isForeignOrigin: (req: A2AppRequest) => boolean;
  /** why this caller may not use the app at all, or null: a credential that is
   *  not good, or none on an app that needs one for everything */
  refusal: (req: A2AppRequest) => A2AppReply | null;
  /** the rate gate, for messages that reach no route of their own */
  meter: (req: A2AppRequest) => A2AppReply | null;
  /** whether a declared operation is declared read-only; null when undeclared */
  operationReadOnly: (name: string) => boolean | null;
  err: (status: number, code: string, message: string, extra?: Record<string, unknown>) => A2AppReply;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/* ------------------------------------------------------------------ tools */

interface Property {
  type: "string" | "integer" | "boolean" | "object";
  description?: string;
  enum?: string[];
}

interface Tool {
  name: string;
  description: string;
  properties: Record<string, Property>;
  required?: string[];
  /** MCP's hints, which a harness uses to decide what to ask the person about */
  hints: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}

const ENTITY: Property = { type: "string" };
const ID: Property = { type: "string" };
const FIELDS: Property = { type: "object", description: "Field values. Dates in ISO 8601; a ref takes a record id." };
const IDEMPOTENCY: Property = { type: "string", description: "Unique per write. A repeat is refused as duplicate_request." };
const READS = { readOnlyHint: true };

/**
 * The ten tools. Framework text only: nothing an app says reaches a tool's name,
 * description or schema, so an app cannot put words there.
 */
const TOOLS: readonly Tool[] = [
  {
    name: "describe",
    description:
      "One level of the app. No path: its modules. Then `module`, `module/entity` (fields, operations) and `module/entity/id` (what that record allows now). `next` names the moves from here. The other tools take an entity or operation by its own name, without the path.",
    properties: {
      path: { type: "string" },
      find: { type: "string", description: "Search names instead; answers with paths." },
      all: { type: "boolean", description: "Every name, where a level was truncated." },
    },
    hints: READS,
  },
  {
    name: "list_records",
    description: "Records of one entity, filtered and sorted.",
    properties: {
      entity: ENTITY,
      filter: { type: "string", description: 'e.g. status = "open"' },
      sort: { type: "string", description: "A field; a leading - reverses it." },
      page: { type: "integer" },
      perPage: { type: "integer" },
    },
    required: ["entity"],
    hints: READS,
  },
  { name: "get_record", description: "One record.", properties: { entity: ENTITY, id: ID }, required: ["entity", "id"], hints: READS },
  {
    name: "create_record",
    description: "Create a record. An operation that does the same is preferred.",
    properties: { entity: ENTITY, fields: FIELDS, idempotencyKey: IDEMPOTENCY },
    required: ["entity", "fields"],
    hints: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "update_record",
    description: "Change the given fields of a record.",
    properties: { entity: ENTITY, id: ID, fields: FIELDS, idempotencyKey: IDEMPOTENCY },
    required: ["entity", "id", "fields"],
    hints: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "delete_record",
    description: "Delete a record.",
    properties: { entity: ENTITY, id: ID },
    required: ["entity", "id"],
    hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "query_operation",
    description: "Run an operation that is declared read-only.",
    properties: { operation: { type: "string" }, args: { type: "object" } },
    required: ["operation"],
    hints: READS,
  },
  {
    name: "run_operation",
    description:
      "Run an operation. A destructive one answers approval_required with an approvalKey for that exact call, and what it would do in `preview` where the app says: a person approves it, and the same call is made again with `approval`.",
    properties: {
      operation: { type: "string" },
      args: { type: "object", description: "Its declared parameters." },
      approval: { type: "string", description: "The approvalKey a person approved." },
      idempotencyKey: IDEMPOTENCY,
    },
    required: ["operation"],
    hints: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "whoami",
    description: "Which app this is, who you act for, your scopes, and what the user is looking at (ids only).",
    properties: {},
    hints: READS,
  },
  {
    name: "tasks",
    description: "Work the app queued for an agent: list or get it, claim it, report progress, complete or cancel it.",
    properties: {
      action: { type: "string", enum: ["list", "get", "claim", "progress", "complete", "cancel"] },
      id: { type: "string", description: "The task; every action but list." },
      status: { type: "string", description: "list: submitted (default), working, … complete needs it: completed or failed." },
      step: { type: "string" },
      percent: { type: "integer" },
      ask: { type: "string", description: "progress: a question for the person." },
      result: { type: "object", description: "complete: what was done." },
      reason: { type: "string", description: "complete, when failed." },
    },
    required: ["action"],
    hints: { readOnlyHint: false, destructiveHint: true },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** The list as it goes on the wire: the same bytes for every app and caller. */
export const MCP_TOOLS: readonly Json[] = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: {
    type: "object",
    properties: t.properties,
    ...(t.required ? { required: t.required } : {}),
    additionalProperties: false,
  },
  annotations: { ...t.hints, openWorldHint: false },
}));

/** Why these arguments do not fit the tool, or null. The app's own guard still
 *  judges every value; this only keeps a malformed call from becoming a
 *  different, well-formed one (an id that is an object, a misspelled key). */
function argumentProblem(tool: Tool, args: Json): string | null {
  for (const name of tool.required ?? []) {
    if (args[name] === undefined || args[name] === null || args[name] === "") return `${tool.name} needs "${name}".`;
  }
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(tool.properties, name)) {
      return `${tool.name} takes no "${name}" (it takes: ${Object.keys(tool.properties).join(", ") || "nothing"}).`;
    }
    if (value === undefined || value === null) continue;
    const p = tool.properties[name]!;
    const fits =
      p.type === "object" ? isObject(value)
      : p.type === "integer" ? Number.isInteger(value)
      : typeof value === p.type;
    if (!fits) return `${tool.name}: "${name}" is ${p.type === "integer" || p.type === "object" ? "an" : "a"} ${p.type}.`;
    if (p.enum && !p.enum.includes(value as string)) return `${tool.name}: "${name}" is one of ${p.enum.join(", ")}.`;
  }
  return null;
}

/* --------------------------------------------------------------- requests */

/**
 * The caller as a program. What a browser adds is dropped (a session cookie is
 * a person, and an Origin makes the adapter treat a caller as the app's own
 * page), and so are the keys a tool takes as arguments: a header a client sends
 * on every call would otherwise approve, or dedupe, calls nobody meant it for.
 */
const DROPPED_HEADERS = new Set([
  "cookie", "origin", "referer", "authorization",
  "idempotency-key", "x-a2app-approval", "x-lui-approval",
  "content-length", "content-type",
]);

function asProgram(req: A2AppRequest): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (DROPPED_HEADERS.has(name) || name.startsWith("sec-fetch-") || name.startsWith("mcp-")) continue;
    headers[name] = value;
  }
  // Accepted here and nowhere else: on the app's other routes `Authorization`
  // may belong to the stack the app is built on.
  const bearer = /^Bearer[ ]+(\S+)[ ]*$/i.exec(req.headers["authorization"] ?? "");
  if (bearer && !headers["x-a2app-token"]) headers["x-a2app-token"] = bearer[1];
  return headers;
}

/**
 * A value as one path segment, exactly as given: an id, an entity or an operation
 * is what the app calls it, and `p%41` is not `pA`.
 */
function segment(raw: string): string {
  return encodeURIComponent(raw);
}

/** A segment of a describe path, which a `next` move may write escaped. */
function placeSegment(raw: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(raw));
  } catch {
    return encodeURIComponent(raw);
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/* ----------------------------------------------------------------- server */

/** Build the handler for `POST {MCP_PREFIX}/{appId}`. Returns null for a path
 *  that is not the endpoint's. */
export function createMcpRoute(deps: McpDeps): (req: A2AppRequest, path: string) => Promise<A2AppReply | null> {
  const name = boundAppText(deps.appName, NAME_MAX) ?? deps.appId;
  const serverInfo = { name, version: deps.adapterVersion };
  const capabilities = { tools: {} };
  const instructionsFor = (req: A2AppRequest | null): string => `${AGENT_TEXT.mcpInstructions} ${deps.transportsFor(req)}`;

  const rpcError = (status: number, id: unknown, code: number, message: string, data?: Json): A2AppReply => ({
    status,
    json: { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } },
  });

  /** One request through the adapter, as the program that called the tool. */
  async function send(
    headers: Record<string, string | undefined>,
    method: string,
    path: string,
    opts: { query?: Record<string, string | undefined>; body?: unknown; extra?: Record<string, string | undefined> } = {},
  ): Promise<A2AppReply> {
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) query[k] = v;
    const merged = { ...headers };
    for (const [k, v] of Object.entries(opts.extra ?? {})) if (v !== undefined) merged[k] = v;
    try {
      const reply = await deps.route({ method, path, query, headers: merged, ...(opts.body !== undefined ? { body: opts.body } : {}) });
      return reply ?? deps.err(404, "not_found", "No such route.");
    } catch (e) {
      // What the HTTP transport answers when the app throws: here it is this
      // call's answer, not the whole endpoint failing.
      return deps.err(500, "adapter_error", String((e as Error).message));
    }
  }

  /** A `next` move names a describe path as `describe/board/cards`; the same
   *  text is taken here. Where the app has a module called `describe`, a path
   *  is still read as a move when its second segment is a module. */
  function describePath(raw: string): { path: string; all: boolean } {
    const [head = "", query = ""] = raw.split("?", 2);
    let segments = head.split("/").filter((s) => s !== "");
    const modules = deps.modules();
    if (segments[0] === "describe" && (!modules.includes("describe") || modules.includes(segments[1] ?? ""))) segments = segments.slice(1);
    return { path: segments.map(placeSegment).join("/"), all: query === "all=true" };
  }

  async function callTool(tool: Tool, args: Json, headers: Record<string, string | undefined>): Promise<A2AppReply> {
    const records = `/api/collections/${segment(String(args["entity"] ?? ""))}/records`;
    const record = `${records}/${segment(String(args["id"] ?? ""))}`;
    const keyed = { extra: { "idempotency-key": str(args["idempotencyKey"]) } };

    switch (tool.name) {
      case "describe": {
        const at = describePath(str(args["path"]) ?? "");
        const find = args["find"];
        return send(headers, "GET", `/api/_a2app/describe${at.path ? `/${at.path}` : ""}`, {
          query: { ...(typeof find === "string" ? { find } : {}), ...(at.all || args["all"] === true ? { all: "true" } : {}) },
        });
      }
      case "list_records":
        return send(headers, "GET", records, {
          query: {
            filter: str(args["filter"]),
            sort: str(args["sort"]),
            page: args["page"] == null ? undefined : String(args["page"]),
            perPage: args["perPage"] == null ? undefined : String(args["perPage"]),
          },
        });
      case "get_record":
        return send(headers, "GET", record);
      case "create_record":
        return send(headers, "POST", records, { body: args["fields"], ...keyed });
      case "update_record":
        return send(headers, "PATCH", record, { body: args["fields"], ...keyed });
      case "delete_record":
        return send(headers, "DELETE", record);
      case "query_operation": {
        // The name the route will look up, not the one that was written: judged
        // on anything else, an encoded name would be run without being read-only.
        const operation = String(args["operation"]);
        // Marked read-only to the harness, so it may run unasked: held to it.
        if (deps.operationReadOnly(operation) === false) {
          return deps.err(400, "not_read_only", `"${operation}" is not declared read-only: run_operation runs it.`);
        }
        return send(headers, "POST", `/api/ops/${encodeURIComponent(operation)}`, { body: args["args"] ?? {} });
      }
      case "run_operation":
        return send(headers, "POST", `/api/ops/${segment(String(args["operation"]))}`, {
          body: args["args"] ?? {},
          extra: { "idempotency-key": str(args["idempotencyKey"]), "x-a2app-approval": str(args["approval"]) },
        });
      case "whoami": {
        const caller = await send(headers, "GET", "/api/_a2app/whoami");
        if (caller.status >= 300) return caller;
        const viewing = await send(headers, "GET", "/api/_a2app/context");
        const { app, protocol, schemaVersion, serverNow, serverTzOffsetMinutes, authMode, transports } = deps.identity();
        const { view, selected } = (viewing.status < 300 ? viewing.json : {}) as Json;
        return {
          status: 200,
          json: {
            ...(caller.json as Json),
            app, protocol, schemaVersion, serverNow, serverTzOffsetMinutes, authMode, transports,
            context: viewing.status < 300 ? { view, selected } : null,
          },
        };
      }
      case "tasks":
        return callTasks(args, headers);
      default:
        return deps.err(404, "not_found", `No such tool "${tool.name}".`);
    }
  }

  async function callTasks(args: Json, headers: Record<string, string | undefined>): Promise<A2AppReply> {
    const action = String(args["action"]);
    if (action === "list") {
      return send(headers, "GET", "/api/_a2app/tasks", { query: { status: str(args["status"]) ?? "submitted" } });
    }
    const id = str(args["id"]);
    if (id === undefined) return deps.err(400, "usage", `tasks ${action} needs "id".`);
    const task = `/api/_a2app/tasks/${segment(id)}`;
    if (action === "get") return send(headers, "GET", task);
    // A null argument is one not given, as for every tool: a null `ask` asks nothing.
    const pick = (...keys: string[]): Json => Object.fromEntries(keys.filter((k) => args[k] != null).map((k) => [k, args[k]]));
    const body = action === "progress" ? pick("step", "percent", "ask") : action === "complete" ? pick("status", "result", "reason") : {};
    return send(headers, "POST", `${task}/${action}`, { body });
  }

  /** The app's own envelope, unchanged, as the tool's answer. */
  function toolResult(reply: A2AppReply): Json {
    return { content: [{ type: "text", text: JSON.stringify(reply.json) }], isError: reply.status >= 300 };
  }

  /** Dispatch one request. `modern`: a stateless request, which is answered in
   *  that revision's shape. */
  async function dispatch(
    method: string,
    params: Json,
    id: string | number,
    modern: boolean,
    headers: Record<string, string | undefined>,
    inner: A2AppRequest,
  ): Promise<A2AppReply> {
    const result = (value: Json): A2AppReply => ({
      status: 200,
      json: {
        jsonrpc: "2.0",
        id,
        result: modern ? { resultType: "complete", ...value, _meta: { [META_SERVER]: serverInfo } } : value,
      },
    });
    const cacheable = modern ? { ttlMs: LIST_TTL_MS, cacheScope: "public" } : {};

    if (method === "tools/call") {
      const tool = typeof params["name"] === "string" ? TOOL_BY_NAME.get(params["name"]) : undefined;
      if (!tool) return rpcError(200, id, RPC.INVALID_PARAMS, `Unknown tool: ${String(params["name"])}`);
      const args = params["arguments"] ?? {};
      if (!isObject(args)) return rpcError(200, id, RPC.INVALID_PARAMS, "arguments must be an object.");
      const problem = argumentProblem(tool, args);
      return result(toolResult(problem === null ? await callTool(tool, args, headers) : deps.err(400, "usage", problem)));
    }

    const limited = deps.meter(inner);
    if (limited) return limited;
    if (method === "tools/list") return result({ tools: MCP_TOOLS, ...cacheable });
    if (method === "server/discover") {
      // Cacheable for everyone, so it says nothing of this caller: describe and
      // whoami do.
      return result({ supportedVersions: [MCP_VERSION, ...MCP_LEGACY_VERSIONS], capabilities, instructions: instructionsFor(null), ...cacheable });
    }
    if (method === "ping" && !modern) return result({});
    return rpcError(modern ? 404 : 200, id, RPC.UNKNOWN_METHOD, `Method not found: ${method}`);
  }

  return async (req, path) => {
    if (!path.startsWith(`${MCP_PREFIX}/`)) return null;
    let addressed: string;
    try {
      addressed = decodeURIComponent(path.slice(MCP_PREFIX.length + 1));
    } catch {
      return null;
    }
    if (deps.isForeignOrigin(req)) {
      return deps.err(403, "forbidden_origin", "Refused: request Origin is not this app's own.");
    }
    // The streams older revisions opened with GET, and the sessions they closed
    // with DELETE: there are none here.
    if (req.method !== "POST") {
      return { ...deps.err(405, "usage", "The MCP endpoint takes POST only."), headers: { allow: "POST" } };
    }

    const body = req.body;
    const id = isObject(body) ? body["id"] : null;
    // The pin, before anything is read or run: the client's address says which
    // app it was given for.
    if (addressed !== deps.appId) {
      const mismatch = deps.err(409, "app_mismatch", `This address is for app "${addressed}", and the app here is "${deps.appId}".`, {
        expected: addressed,
        actual: deps.appId,
      });
      return rpcError(409, id, RPC.APP_MISMATCH, (mismatch.json as { message: string }).message, mismatch.json as Json);
    }
    if (body === undefined || (isObject(body) && typeof body["__unparsed__"] === "string")) {
      return rpcError(400, null, RPC.PARSE, "The body is not JSON.");
    }
    if (!isObject(body) || body["jsonrpc"] !== "2.0" || typeof body["method"] !== "string") {
      return rpcError(400, id, RPC.INVALID_REQUEST, "The body is one JSON-RPC 2.0 request or notification.");
    }

    const headers = asProgram(req);
    const inner: A2AppRequest = { ...req, headers };
    const refused = deps.refusal(inner);
    if (refused) {
      const presented = Boolean(headers["x-a2app-token"]);
      return {
        ...refused,
        headers: { ...(refused.headers ?? {}), "www-authenticate": `Bearer realm="a2app"${presented ? ', error="invalid_token"' : ""}` },
      };
    }

    const method = body["method"];
    // A notification is accepted and has no answer, so nothing is sent back.
    if (id === undefined) return { status: 202, json: undefined };
    if (typeof id !== "string" && typeof id !== "number") {
      return rpcError(400, null, RPC.INVALID_REQUEST, "A request id is a string or a number.");
    }
    const params = body["params"] ?? {};
    if (!isObject(params)) return rpcError(400, id, RPC.INVALID_PARAMS, "params must be an object.");

    const stated = req.headers["mcp-protocol-version"];
    if (method === "initialize") {
      const limited = deps.meter(inner);
      if (limited) return limited;
      const asked = params["protocolVersion"];
      const protocolVersion = typeof asked === "string" && MCP_LEGACY_VERSIONS.includes(asked) ? asked : MCP_LEGACY_VERSIONS[0];
      return { status: 200, json: { jsonrpc: "2.0", id, result: { protocolVersion, capabilities, serverInfo, instructions: instructionsFor(inner) } } };
    }

    const meta = isObject(params["_meta"]) ? params["_meta"] : {};
    const version = meta[META_VERSION];
    const unsupported = (requested: unknown): A2AppReply =>
      rpcError(400, id, RPC.UNSUPPORTED_VERSION, "Unsupported protocol version", {
        supported: [MCP_VERSION, ...MCP_LEGACY_VERSIONS],
        requested,
      });
    const mismatch = (what: string): A2AppReply => rpcError(400, id, RPC.HEADER_MISMATCH, `Header mismatch: ${what}`);

    if (version === undefined) {
      // No per-request version: a handshake client, after its handshake.
      const legacy = stated ?? VERSION_WHEN_UNSTATED;
      if (legacy === MCP_VERSION) return mismatch(`MCP-Protocol-Version is ${MCP_VERSION}, and _meta carries no ${META_VERSION}`);
      if (!MCP_LEGACY_VERSIONS.includes(legacy)) return unsupported(legacy);
      return dispatch(method, params, id, false, headers, inner);
    }
    if (stated !== version) return mismatch(`MCP-Protocol-Version "${stated ?? ""}" is not the body's "${String(version)}"`);
    if (version !== MCP_VERSION) return unsupported(version);
    // The headers a gateway may have judged the request by are the request.
    if (req.headers["mcp-method"] !== method) return mismatch(`Mcp-Method "${req.headers["mcp-method"] ?? ""}" is not "${method}"`);
    if (method === "tools/call" && headerValue(req.headers["mcp-name"]) !== params["name"]) {
      return mismatch(`Mcp-Name "${req.headers["mcp-name"] ?? ""}" is not "${String(params["name"])}"`);
    }
    return dispatch(method, params, id, true, headers, inner);
  };
}

/** A mirrored header's value, decoded when it was sent in MCP's base64 form. */
function headerValue(raw: string | undefined): string | undefined {
  const encoded = raw === undefined ? null : /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
  return encoded ? Buffer.from(encoded[1]!, "base64").toString("utf8") : raw;
}
