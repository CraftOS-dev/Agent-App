/**
 * The A2App served surface (front face) — stack-agnostic and identical across
 * every adapter. Given a {@link Binding} it serves identity, describe, guarded
 * records CRUD, declared operations (with approval), the app→agent task/event
 * plane, context, whoami, and the IAM checks — enforcing the fixed validation
 * chain: origin → credential → scope → guard → backend → read-back.
 */
import { readFileSync } from "node:fs";
import {
  validate,
  divergences,
  describeViolation,
  describeIncomplete,
  labelFieldOf,
  onDeleteOf,
  schemaFingerprint,
  ERROR_CODES,
  MANUAL_PATH,
  transportsOf,
  transportsProblem,
  type EntityPrint,
  type NormalizedField,
  type Violation,
} from "@a2app/rules";
import {
  buildEntity,
  buildFind,
  buildManual,
  buildModule,
  buildOperation,
  buildRecord,
  buildRelation,
  buildRoot,
  modelProblems,
  operationBlocked,
  targetParamOf,
  FULL_ACCESS,
  NO_ACCESS,
  type Access,
  type DescribeDeps,
} from "./describe.js";
import { AGENT_TEXT, boundAppText, transportOrderText } from "./agentText.js";
import {
  approvalMessage,
  approvalWire,
  askApproval,
  openApproval,
  plainJson,
  pruneApprovals,
  type ApprovalRow,
  type Preview,
} from "./approval.js";
import { callFingerprint, canonicalize, sha256Prefixed } from "./canon.js";
import { FileStateStore, InMemoryStateStore, knownEventTypes, type StateStore, type StoredTask } from "./store.js";
import { RateLimiter, DEFAULT_RATE_LIMITS, type RouteClass } from "./rate.js";
import { hostnameOf, isLoopbackName } from "./network.js";
import { ACCOUNT_URL, createAccountRoutes, type Manager } from "./accounts.js";
import { createCredentialRoutes, credentialWire, mintCredential, parseAgentName, TASK_CREDENTIAL_SECONDS } from "./credentials.js";
import { createDeviceRoutes } from "./device.js";
import { createMcpRoute, mcpPathFor } from "./mcp.js";
import { hashSecret, parseCookies, type AccountRow, type SessionRow } from "./auth.js";
import {
  OperationError,
  UnsupportedFilterError,
  type A2AppConfig,
  type A2AppReply,
  type A2AppRequest,
  type AuditEntry,
  type Binding,
  type CallContext,
  type Grant,
  type OperationDecl,
  type PrincipalInfo,
  type StoredRecord,
} from "./types.js";

export const ADAPTER_CORE_VERSION = "0.1.0";
const PROTOCOL_VERSION = "0.2";

/** Page size for the referential scan a delete runs before it commits. */
const REFERENCE_SCAN_PAGE = 500;
/** How many blocking record ids are reported per field. The answer is "yes, and
 *  here are examples" — a caller does not need ten thousand of them. */
const REFERENCE_SCAN_LIMIT = 10;
/** Hard stop on paging, so a binding that ignores `page` cannot spin forever. */
const REFERENCE_SCAN_MAX_PAGES = 200;
const TASK_TIMEOUT_MS = 60_000;
/** How long a revoked or expired credential is remembered (spec §2.1). */
const GRANT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** `lastUsedAt` is written at most this often, so use does not mean a disk
 *  write per request. */
const LAST_USED_RESOLUTION_MS = 60_000;
const TERMINAL_TASK = new Set(["completed", "failed", "canceled"]);
const TASK_MAX_DELIVERIES = 5;
const DESCRIBE_PREFIX = "/api/_a2app/describe/";
/** A miss is usually a guessed route, so it names the routes that answer. */
const UNKNOWN_ROUTE_MESSAGE =
  "No such route. Operations are invoked with POST /api/ops/<name>; GET /api/_a2app/describe lists them.";
/** Path prefixes owned exclusively by the adapter. Keep in step with the router
 *  in `handle`. */
const ADAPTER_NAMESPACES = ["/api/_a2app", "/api/ops", "/api/collections"];

function isAdapterNamespace(path: string): boolean {
  return ADAPTER_NAMESPACES.some((ns) => path === ns || path.startsWith(`${ns}/`));
}

export interface A2App {
  /** Route a request. Resolves to a reply, or null if the path is outside the
   *  adapter's namespaces (the host app then handles it with its own routes). A
   *  miss inside them is a 404 reply, never null. */
  handle(req: A2AppRequest): Promise<A2AppReply | null>;
  /** The identity document. */
  identity(): Record<string, unknown>;
  /** Emit a typed event and, if `capability` is given, enqueue a task for the
   *  agent. The app calls this; the agent polls. */
  trigger(input: {
    type: string;
    payload: Record<string, unknown>;
    capability?: string;
    /** Who asked for the work: the caller of the operation that fires this
     *  (`ctx.principal`). Omitted for work the app queues on its own. The agent
     *  that takes the task acts as this principal (spec/v0_2/auth.md §6). */
    principal?: string | null;
    dedupKey?: string;
  }): { eventId: string; taskId: string | null };
  readonly store: StateStore;
}

/**
 * Build the served surface for one app.
 *
 * `config` has no default: an app must declare its modules, and there is no
 * sensible empty configuration — an adapter with no modules has no root screen
 * and cannot be walked. Making the parameter required turns that into a compile
 * error at every call site rather than a throw at boot.
 */
export function createA2App(binding: Binding, config: A2AppConfig): A2App {
  const now = config.now ?? (() => new Date());
  // Durability by default: an explicit store wins; otherwise a supplied storePath
  // gives a restart-durable FileStateStore (the conforming posture — an in-memory
  // idempotency table is lost on the very restart a retry rides in on); only with
  // neither do we fall back to the fast in-memory store (tests, ephemeral apps).
  const store: StateStore =
    config.store ??
    (config.storePath
      ? new FileStateStore(config.storePath, binding.appId, () => now().getTime())
      : new InMemoryStateStore(binding.appId, () => now().getTime()));
  const operations = config.operations ?? [];
  const opByName = new Map(operations.map((o) => [o.name, o]));
  const eventTypes = knownEventTypes(config.events);
  // The public URL is one more origin of the app's own: people open the View
  // there, and agents reach the app there.
  const ownOrigins = [...(config.allowedOrigins ?? []), ...(config.publicUrl ? [new URL(config.publicUrl).origin] : [])];
  const allowedOrigins = new Set(ownOrigins);
  // Host names this app will answer to. Derived from the origins it already
  // declares, so an app that configures its own UI origin keeps working.
  const allowedHosts = new Set((config.allowedHosts ?? []).map((h) => h.toLowerCase()));
  for (const origin of ownOrigins) {
    try {
      allowedHosts.add(new URL(origin).host.toLowerCase());
    } catch {
      /* not a URL - ignore */
    }
  }
  const audit = config.audit ?? ((e: AuditEntry) => store.appendAudit(e));
  const limiter = new RateLimiter({ ...DEFAULT_RATE_LIMITS, ...(config.rateLimits ?? {}) }, () => now().getTime());

  // Seed credentials from the host's own files (the app's .agent-token), hashed
  // on the way in. Re-seeding at every boot follows a rotated token file.
  for (const seed of config.credentials ?? []) {
    const existing = store.grantById(seed.credentialId);
    store.putGrant({
      credentialId: seed.credentialId,
      tokenHash: hashSecret(seed.token),
      principal: seed.principal,
      agentName: seed.agentName,
      scopes: seed.scopes,
      createdAt: existing?.createdAt ?? now().toISOString(),
      expiresAt: null,
      lastUsedAt: existing?.lastUsedAt ?? null,
      revokedAt: null,
      task: null,
      admin: seed.admin === true,
    });
  }
  // Revoked and expired credentials are kept a while so their tokens are told
  // why they stopped; after that they are gone.
  for (const g of store.listGrants()) {
    const ended = g.revokedAt ?? (g.expiresAt && Date.parse(g.expiresAt) <= now().getTime() ? g.expiresAt : null);
    if (ended && now().getTime() - Date.parse(ended) > GRANT_RETENTION_MS) store.deleteGrant(g.credentialId);
  }

  /* ------------------------------------------- data version + viewers */

  /**
   * `dataVersion` — the marker that moves when RECORDS change.
   *
   * A loaded page has two different reasons to be wrong, and until now identity
   * published a marker for only one of them. `appVersion` fingerprints the View
   * bytes and `schemaVersion` the model, so BOTH are byte-identical after an
   * agent creates a record — which is exactly when every open tab is showing a
   * list that no longer matches the database. A watcher polling those two can
   * not distinguish "nothing happened" from "everything changed", so it reported
   * nothing.
   *
   * Kept deliberately separate from the other two rather than folded in, because
   * the right response differs: a code change means the page must be REPLACED,
   * while a data change means it must RE-READ. Collapsing them would force a
   * reload — and the loss of whatever is half-typed — for the common case of
   * someone else adding a row.
   *
   * The boot component makes a restart count as a change: a server that came
   * back up may have been migrated or restored under a page that is still
   * holding rows from before, and re-reading is the cheap, always-correct answer.
   */
  const bootMark = now().getTime().toString(36);
  let dataWrites = 0;
  const dataVersion = (): string => `${bootMark}.${dataWrites}`;
  const markDataChanged = (): void => {
    dataWrites++;
  };

  /**
   * Connected viewers, by the opaque per-tab id their update watcher sends.
   *
   * This exists to answer one local question — "is anyone actually looking at
   * this app, or should the CLI open a browser?" — without which every update
   * either opens a duplicate tab or reaches nobody.
   *
   * It records a COUNT and never identities: in a multi-user deployment "who is
   * looking at this right now" is a different, more sensitive question than "is
   * anyone", and only the second one is needed here. The ids are opaque, held in
   * memory only, and never published.
   */
  const VIEWER_TTL_MS = 60_000;
  const VIEWER_CAP = 1_000;
  const viewers = new Map<string, number>();

  /** Record a heartbeat, if this request carried one. The watcher rides its
   *  existing identity poll rather than adding a request of its own. */
  function noteViewer(req: A2AppRequest): void {
    // Header on the ordinary poll; query string for the goodbye, because that is
    // sent with `navigator.sendBeacon` — the only request a closing page can
    // rely on delivering, and one that cannot carry custom headers.
    const id = req.headers["x-a2app-viewer"] ?? req.query["viewer"];
    if (typeof id !== "string" || id === "" || id.length > 64) return;
    // A closing tab says goodbye on its way out, so the count drops at once
    // rather than at the end of the TTL. Without it, closing the last tab leaves
    // up to a minute in which `open --if-needed` believes someone is still
    // watching and silently declines to open anything.
    if (req.headers["x-a2app-viewer-leaving"] !== undefined || req.query["leaving"] !== undefined) {
      viewers.delete(id);
      return;
    }
    viewers.set(id, now().getTime());
    // A page that reloads gets a fresh id, so the map would otherwise grow with
    // every reload of every tab until the process restarts.
    if (viewers.size > VIEWER_CAP) countViewers();
  }

  /** Live viewers, pruning the expired as it goes. */
  function countViewers(): number {
    const cutoff = now().getTime() - VIEWER_TTL_MS;
    let live = 0;
    for (const [id, seen] of viewers) {
      if (seen < cutoff) viewers.delete(id);
      else live++;
    }
    return live;
  }

  // Fail fast on an inconsistent app part. A model whose entities or operations
  // name a module that was never declared cannot be walked — the entity would
  // sit under no screen and the operation would be unreachable — so refusing at
  // construction is the only honest outcome. Serving it would mean a describe
  // that omits real capability while answering 200.
  {
    const problems = modelProblems({ binding, operations, modules: config.modules, conventions });
    const unusable = config.transports === undefined ? null : transportsProblem(config.transports);
    if (unusable) problems.push(unusable);
    const declared = allScopes();
    for (const [capability, { scopes }] of Object.entries(config.capabilities ?? {})) {
      const unknown = scopes.filter((s) => s !== "*" && !declared.has(s));
      if (unknown.length > 0) problems.push(`capability "${capability}" needs scopes this app does not declare: ${unknown.join(", ")}`);
    }
    if (problems.length > 0) {
      throw new Error(
        `A2App adapter: the app's declarations are inconsistent and cannot be served:\n  - ${problems.join("\n  - ")}`,
      );
    }
  }

  /* --------------------------------------------------------- envelopes */

  function ok(json: unknown, status = 200, headers?: Record<string, string>): A2AppReply {
    return headers ? { status, json, headers } : { status, json };
  }
  function err(
    status: number,
    code: string,
    message: string,
    extra: Record<string, unknown> = {},
  ): A2AppReply {
    return { status, json: { a2app: true, ok: false, code, message, ...extra } };
  }
  function guardEnvelope(violations: Violation[], serverNow: string): A2AppReply {
    const first = violations[0]!;
    return {
      status: 400,
      json: {
        a2app: true,
        ok: false,
        code: first.code,
        field: first.field,
        expected: first.expected,
        got: first.got,
        message: describeViolation(first, serverNow),
        violations: violations.map((v) => ({
          code: v.code,
          field: v.field,
          expected: v.expected,
          got: v.got,
        })),
      },
    };
  }

  /** Rate gate. Keyed by credential token (or same-origin UI / anonymous). Over
   *  the limit answers 429 `rate_limited` before any work. */
  function rateGate(req: A2AppRequest, cls: RouteClass): A2AppReply | null {
    // A token is a secret and the audit ring is persisted, so the caller is
    // keyed by the token's hash, never the token.
    const token = req.headers["x-a2app-token"] ?? req.headers["x-lui-token"];
    const caller = token ? "token:" + hashSecret(token) : req.headers["origin"] ? "origin:" + req.headers["origin"] : "anon";
    const decision = limiter.check(caller, cls);
    if (decision.allowed) return null;
    // A rate-limit refusal happens before credential resolution, but it must stay
    // traceable — record the caller key (token hash/origin/anon) and route class
    // in the bounded audit ring so a flood is visible after the fact.
    writeAudit({ credentialId: caller, agentName: null, principal: null }, `rate:${cls}`, null, "rejected", ERROR_CODES.RATE_LIMITED);
    return err(429, ERROR_CODES.RATE_LIMITED, `Rate limit exceeded (${decision.limit} per window). Slow down and retry.`, {
      retryAfterSeconds: decision.retryAfterSeconds,
    });
  }

  /* ------------------------------------------------------------ schema */

  function entityPrints(): Record<string, EntityPrint> {
    const defs = binding.entities();
    const out: Record<string, EntityPrint> = {};
    for (const [name, def] of Object.entries(defs)) {
      out[name] = { fields: def.fields, ...(def.auth ? { auth: true } : {}), module: def.module };
    }
    return out;
  }

  function schemaVersion(): string {
    return schemaFingerprint(entityPrints(), operations);
  }

  /** The app's manual, read fresh: an edit to it is what the next agent reads. */
  function manual(): string | null {
    if (!config.manualPath) return null;
    try {
      const text = readFileSync(config.manualPath, "utf8");
      return text.trim() === "" ? null : text;
    } catch {
      return null;
    }
  }

  const describeDeps: DescribeDeps = {
    binding,
    operations,
    modules: config.modules,
    conventions,
    manual,
  };

  /**
   * Serve one level of describe (A2APP-SPEC 3).
   *
   * `segments` is the path after `/api/_a2app/describe`, already decoded. Depth
   * selects the level: none → root, module, module/entity, module/entity/id,
   * module/entity/id/relation. `?find=` short-circuits to search.
   *
   * The record and relation levels read real records, which makes them data
   * reads: they take the same `data:{entity}:read` scope and the same rate class
   * as the records API. Without that, describe would be an unauthenticated,
   * unmetered path around the entire scope model — the shallower levels can stay
   * open because they publish only shape, never values.
   */
  async function handleDescribe(req: A2AppRequest, segments: string[]): Promise<A2AppReply> {
    const access = accessFor(req);

    const find = req.query["find"];
    if (find !== undefined && segments.length === 0) {
      if (find === "") return err(400, "usage", "find needs a term: describe?find={term}");
      return ok(buildFind(describeDeps, find, access));
    }

    if (segments.length === 0) {
      const deps = { ...describeDeps, conventions: () => conventions(isLimited(req)) };
      return ok(buildRoot(deps, access, { all: req.query["all"] === "true" }));
    }
    if (segments.length === 1 && segments[0] === MANUAL_PATH) return ok(buildManual(describeDeps, { all: req.query["all"] === "true" }));

    const [moduleName, entityName, recordId, relationName] = segments;
    const module = describeDeps.modules.find((m) => m.name === moduleName);
    if (!module) {
      return err(404, "unknown_module", `No module "${moduleName}".`, {
        modules: describeDeps.modules.map((m) => m.name),
      });
    }
    if (entityName === undefined) {
      return ok(buildModule(describeDeps, module, access, { all: req.query["all"] === "true" }));
    }

    const defs = binding.entities();
    const def = defs[entityName];
    // Not an entity here: an operation of this module opens as its own level.
    if ((!def || def.module !== moduleName) && recordId === undefined) {
      const op = opByName.get(entityName);
      if (op && op.module === moduleName) return ok(buildOperation(describeDeps, moduleName!, op, access));
    }
    if (!def) return err(404, "unknown_entity", `No entity or operation "${entityName}" in module "${moduleName}".`);
    if (def.module !== moduleName) {
      return err(404, "unknown_entity", `Entity "${entityName}" is in module "${def.module}", not "${moduleName}".`);
    }

    if (recordId === undefined) {
      if (!access.canRead(entityName)) {
        return err(403, ERROR_CODES.INSUFFICIENT_SCOPE, `This credential does not hold data:${entityName}:read.`, {
          required: `data:${entityName}:read`,
        });
      }
      return ok(buildEntity(describeDeps, moduleName!, entityName, def, access, { all: req.query["all"] === "true" }));
    }

    // From here the level reads stored records — authorize and meter as a read.
    const limited = rateGate(req, "data");
    if (limited) return limited;
    const authz = authorize(req, { scope: `data:${entityName}:read`, isWrite: false });
    if ("reply" in authz) return authz.reply;

    const record = visible(def, authz.ctx, await binding.getRecord(entityName, recordId));
    if (!record) return err(404, "record_not_found", `No ${entityName} record "${recordId}".`);

    if (relationName === undefined) {
      return ok(buildRecord(describeDeps, moduleName!, entityName, def, record, access));
    }

    const relationField = def.fields.find(
      (f) => f.name === relationName && f.type === "list<ref>" && f.entity !== undefined && !f.writeOnly,
    );
    if (!relationField?.entity) {
      return err(404, "unknown_relation", `"${relationName}" is not a sub-resource of ${entityName}.`, {
        relations: def.fields.filter((f) => f.type === "list<ref>" && !f.writeOnly).map((f) => f.name),
      });
    }
    const target = relationField.entity;
    if (!access.canRead(target)) {
      return err(403, ERROR_CODES.INSUFFICIENT_SCOPE, `This credential does not hold data:${target}:read.`, {
        required: `data:${target}:read`,
      });
    }
    const targetDef = defs[target];
    const targetLabel = targetDef ? labelFieldOf(targetDef.fields) : null;
    const ids = record[relationName];
    const rows: { id: string; label: string | null }[] = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const referenced = await binding.getRecord(target, String(id));
      // A dangling reference is reported as the id it is, not dropped: silently
      // shortening the list would hide a broken relation behind a shorter one.
      const label = referenced && targetLabel !== null ? referenced[targetLabel] : null;
      rows.push({ id: String(id), label: typeof label === "string" ? label : label == null ? null : String(label) });
    }
    return ok(buildRelation(moduleName!, entityName, recordId, relationName, target, rows));
  }

  function conventions(limited = false): Record<string, unknown> {
    return {
      writes: "Prefer a declared operation over a raw write where one exists.",
      labels:
        "Resolve a label to an id by a filtered read on the entity's label field; on multi-match, ask or fail — never pick.",
      dates: "Relative words (\"tomorrow\") are rejected by the app; resolve them to ISO 8601 client-side.",
      honesty:
        "If the app cannot express what was asked, say so instead of approximating into a wrong field.",
      many:
        "Any operation runs for many in one call: pass `items`, a list of that operation's arguments (CLI: --items '[{...},{...}]'); other arguments apply to every item. Every item is checked before any runs.",
      ...(config.conventions ?? {}),
      // Last, so it is the order the app declares and publishes, whatever else
      // its conventions say.
      transports: transportOrderText(transports, limited),
    };
  }

  /* --------------------------------------------------------- identity */

  /** The order this app asks agents to try (spec/v0_2/transports.md). Listing
   *  `mcp` is what serves the endpoint; nothing declared lists all three. */
  const transports = transportsOf(config.transports);
  const mcpPath = transports.includes("mcp") ? mcpPathFor(binding.appId) : null;

  function identityDoc(): Record<string, unknown> {
    const d = now();
    const doc: Record<string, unknown> = {
      a2app: true,
      protocol: PROTOCOL_VERSION,
      adapterVersion: binding.adapterVersion,
      app: { id: binding.appId, name: binding.appName },
      schemaVersion: schemaVersion(),
      // Moves on every record write. A View watcher compares this separately
      // from appVersion/schemaVersion so it can re-read data without reloading.
      dataVersion: dataVersion(),
      serverNow: d.toISOString(),
      serverTzOffsetMinutes: -d.getTimezoneOffset(),
      authMode: binding.authMode,
      accountUrl: ACCOUNT_URL,
      transports,
    };
    if (mcpPath !== null) doc.mcpUrl = mcpPath;
    if (config.env) doc.env = config.env;
    // Published only when the app actually has one: a field that is sometimes an
    // empty string would make a client's "did it change?" comparison lie the
    // first time the app could not compute it.
    const appVersion = typeof config.appVersion === "function" ? config.appVersion() : config.appVersion;
    if (typeof appVersion === "string" && appVersion !== "") doc.appVersion = appVersion;
    return doc;
  }

  /* --------------------------------------------------------- IAM helpers */

  function expandScopes(scopes: string[]): Set<string> {
    return scopes.includes("*") ? allScopes() : new Set(scopes);
  }

  /** What a principal may do now (spec §3), or null when it may do nothing. */
  function permissions(info: PrincipalInfo | null): Set<string> | null {
    if (!info || !info.active) return null;
    return expandScopes(config.permissionsOf ? config.permissionsOf(info) : ["*"]);
  }

  function intersect(a: Set<string>, b: Set<string>): Set<string> {
    return new Set([...a].filter((s) => b.has(s)));
  }

  /** Every scope the app declares: what `*` means. */
  function allScopes(): Set<string> {
    const scopes = new Set<string>();
    for (const name of Object.keys(binding.entities())) {
      scopes.add(`data:${name}:read`);
      scopes.add(`data:${name}:write`);
    }
    for (const o of operations) scopes.add(`op:${o.name}`);
    return scopes;
  }

  /**
   * The credential this request presents, checked in the order spec §9 gives:
   * unknown, revoked (or its task is over), expired, then whether the person it
   * acts for may still act. Returns the grant with its effective reach — its
   * own scopes intersected with the principal's — or the refusal; null when no
   * credential was presented.
   */
  function credentialOf(
    req: A2AppRequest,
  ): { grant: Grant; info: PrincipalInfo; held: Set<string> } | { reply: A2AppReply } | null {
    const token = req.headers["x-a2app-token"] ?? req.headers["x-lui-token"];
    if (!token) return null;
    const grant = store.grantByTokenHash(hashSecret(token));
    const t = now().getTime();
    if (!grant) {
      return { reply: err(401, "credential_invalid", "This credential is not one this app issued.", { how: AGENT_TEXT.renewHint }) };
    }
    const task = grant.task === null ? null : store.getTask(grant.task);
    if (grant.revokedAt !== null || (grant.task !== null && (!task || TERMINAL_TASK.has(task.status)))) {
      return { reply: err(401, "credential_revoked", "This credential was revoked.", { how: AGENT_TEXT.renewHint }) };
    }
    if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= t) {
      return { reply: err(401, "token_expired", `This credential expired at ${grant.expiresAt}.`, { how: AGENT_TEXT.renewHint }) };
    }
    const info = principalInfo(grant.principal);
    const allowed = permissions(info);
    if (!info || !allowed) {
      return { reply: err(401, "principal_inactive", "The person this credential acts for is no longer active.") };
    }
    if (grant.lastUsedAt === null || t - Date.parse(grant.lastUsedAt) >= LAST_USED_RESOLUTION_MS) {
      store.putGrant({ ...grant, lastUsedAt: new Date(t).toISOString() });
    }
    return { grant, info, held: intersect(expandScopes(grant.scopes), allowed) };
  }

  /**
   * Is this request addressed to the loopback interface by name?
   *
   * Binding to 127.0.0.1 does not stop a browser reaching the app: an attacker
   * page on evil.com whose DNS re-resolves to 127.0.0.1 is then *same-origin*
   * with this server as far as the browser is concerned, so it sends no Origin
   * on a GET and can read every response. The origin rule cannot catch that —
   * there is no origin to judge. The Host header can: a rebound request still
   * carries `evil.com`, because that is the name the page was fetched from.
   */
  function isAllowedHost(raw: string): boolean {
    if (allowedHosts.has(raw.toLowerCase())) return true;
    const name = hostnameOf(raw);
    return name !== null && (isLoopbackName(name) || allowedHosts.has(name));
  }

  function isForeignOrigin(req: A2AppRequest): boolean {
    const origin = req.headers["origin"];
    if (origin === undefined) return false; // a program, not a browser
    return !allowedOrigins.has(origin);
  }

  function isSameOrigin(req: A2AppRequest): boolean {
    const origin = req.headers["origin"];
    return origin !== undefined && allowedOrigins.has(origin);
  }

  /* ----------------------------------------------- principals, sessions */

  const multiUser = binding.authMode === "multi-user";
  // Per app: browsers do not separate cookies by port, so two apps on one
  // machine would otherwise sign each other out.
  const sessionCookieName = `a2app_session_${binding.appId}`;
  const secureCookies = config.publicUrl ? new URL(config.publicUrl).protocol === "https:" : false;

  /** The app's administrator: the admin credential, and the only principal of
   *  an `authMode: none` app. */
  const OWNER: PrincipalInfo = { id: "owner", name: "Owner", role: "owner", active: true };

  /** Who a principal is, or null when it is unknown. */
  function principalInfo(id: string): PrincipalInfo | null {
    if (id === OWNER.id) return OWNER;
    if (!multiUser) return null;
    const a = store.row<AccountRow>("users", id);
    return a ? { id: a.id, name: a.name, role: a.role, active: a.active } : null;
  }

  /** The signed-in account behind this request's session cookie, if any. */
  function sessionOf(req: A2AppRequest): { key: string; account: AccountRow } | null {
    if (!multiUser) return null;
    const secret = parseCookies(req.headers["cookie"])[sessionCookieName];
    if (!secret) return null;
    const key = hashSecret(secret);
    const session = store.row<SessionRow>("sessions", key);
    if (!session) return null;
    if (Date.parse(session.expiresAt) <= now().getTime()) {
      store.deleteRow("sessions", key);
      return null;
    }
    const account = store.row<AccountRow>("users", session.principal);
    return account && account.active ? { key, account } : null;
  }

  /** Whether a request came from one of the app's own pages. Only ever used to
   *  pick which 401 to send (sign in, or present a credential) — never to trust
   *  the request. A browser marks same-origin fetches, GETs included, with
   *  Sec-Fetch-Site; a program sends neither header. */
  function fromOwnPage(req: A2AppRequest): boolean {
    return isSameOrigin(req) || req.headers["sec-fetch-site"] === "same-origin";
  }

  function unauthenticated(req: A2AppRequest, message: string): A2AppReply {
    if (multiUser && fromOwnPage(req)) {
      return err(401, "sign_in_required", "Sign in to use this app.", { signInUrl: `${ACCOUNT_URL}#sign-in` });
    }
    return err(401, ERROR_CODES.AGENT_TOKEN_REQUIRED, message, {
      // App text is bounded before it is forwarded; the framework's own
      // sentence is the fallback. Both live in agentText.ts — see the note
      // there on why this channel is kept narrow.
      how: boundAppText(config.credentialHint) ?? AGENT_TEXT.credentialHint,
    });
  }

  /** A signed-in change must come from this app's own page (CSRF, spec §4). */
  function crossSiteChange(): A2AppReply {
    return err(403, "forbidden_origin", "A signed-in change must come from this app's own page.");
  }

  /**
   * Who the caller is, in a fixed order: a foreign origin is refused; then the
   * agent credential; then, on a multi-user app, the session (a change must
   * come from the app's own page); on `authMode: none`, the app's own View is
   * the owner. Returns the context with the caller's reach, or the refusal.
   * `none` reach means an anonymous read on a single-user app, which the scope
   * check does not apply to.
   */
  function resolve(
    req: A2AppRequest,
    opts: { isWrite: boolean },
  ): { ctx: CallContext; held: Set<string> | "anonymous"; grant: Grant | null } | { reply: A2AppReply } {
    if (isForeignOrigin(req)) {
      return { reply: err(403, "forbidden_origin", "Refused: request Origin is not this app's own.") };
    }
    const presented = credentialOf(req);
    if (presented && "reply" in presented) return presented;
    if (presented) {
      const { grant, info, held } = presented;
      const ctx: CallContext = { credentialId: grant.credentialId, agentName: grant.agentName, principal: info.id, role: info.role };
      return { ctx, held, grant };
    }
    if (multiUser) {
      const session = sessionOf(req);
      if (session) {
        if (opts.isWrite && !isSameOrigin(req)) return { reply: crossSiteChange() };
        const info = principalInfo(session.account.id);
        const ctx: CallContext = { credentialId: "session", agentName: null, principal: session.account.id, role: session.account.role };
        return { ctx, held: permissions(info) ?? new Set(), grant: null };
      }
      return { reply: unauthenticated(req, "This app needs a credential.") };
    }
    // The app's own UI (same origin) is trusted: no credential needed. A
    // browser sends Origin only on a change; on a read it marks the request
    // with Sec-Fetch-Site, which a web page cannot forge. A local program can,
    // but on this mode it already reads everything without a credential, so
    // only a change is held to the stronger Origin rule.
    if (isSameOrigin(req) || (!opts.isWrite && fromOwnPage(req))) {
      return { ctx: { credentialId: "ui", agentName: null, principal: OWNER.id, role: "owner" }, held: permissions(OWNER) ?? new Set(), grant: null };
    }
    // A program write always needs a credential; an anonymous read on a
    // single-user app proceeds as the owner.
    if (opts.isWrite) return { reply: unauthenticated(req, "This write requires an agent credential.") };
    return { ctx: { credentialId: "anonymous", agentName: null, principal: OWNER.id, role: "owner" }, held: "anonymous", grant: null };
  }

  /** The fixed chain: origin → credential → scope. Returns the call context on
   *  success, or the refusal reply. */
  function authorize(
    req: A2AppRequest,
    opts: { scope: string | null; isWrite: boolean },
  ): { ctx: CallContext } | { reply: A2AppReply } {
    const caller = resolve(req, opts);
    if ("reply" in caller) return caller;
    if (opts.scope && caller.held !== "anonymous" && !caller.held.has(opts.scope)) {
      return {
        reply: err(403, ERROR_CODES.INSUFFICIENT_SCOPE, `This credential does not hold ${opts.scope}.`, {
          required: opts.scope,
        }),
      };
    }
    return { ctx: caller.ctx };
  }

  /**
   * The caller as a manager of accounts and credentials (spec §2.4): a
   * signed-in person, the app's own View on `authMode: none`, or the admin
   * credential. An agent's delegated credential is never one.
   */
  function managerOf(req: A2AppRequest, opts: { write: boolean }): Manager | A2AppReply {
    const caller = resolve(req, { isWrite: opts.write });
    if ("reply" in caller) return caller.reply;
    if (caller.grant) {
      if (!caller.grant.admin) return err(403, "not_a_manager", "An agent's credential cannot manage accounts or credentials.");
      return { principal: OWNER.id, role: "owner" };
    }
    if (caller.ctx.credentialId === "anonymous") return unauthenticated(req, "Managing this app needs a credential.");
    return { principal: caller.ctx.principal, role: caller.ctx.role };
  }

  /** Where this app is reached, for links handed to a person. The Host header
   *  has already passed the host check by the time a route runs. */
  function publicOrigin(req: A2AppRequest): string {
    if (config.publicUrl) return new URL(config.publicUrl).origin;
    const host = req.headers["host"];
    return host ? `http://${host}` : (ownOrigins[0] ?? "");
  }

  const accountRoutes = createAccountRoutes({
    store,
    now,
    ok,
    err,
    managerOf,
    sessionOf,
    sessionCookieName,
    secureCookies,
    publicOrigin,
    isSameOrigin,
  });

  const credentialRoutes = createCredentialRoutes({
    store,
    now,
    ok,
    err,
    managerOf,
    presentedGrant: (req) => {
      const presented = credentialOf(req);
      return presented && "grant" in presented ? presented.grant : null;
    },
    principalInfo,
    declaredScopes: allScopes,
  });

  const mcpRoute =
    mcpPath === null
      ? null
      : createMcpRoute({
          appId: binding.appId,
          appName: binding.appName,
          adapterVersion: binding.adapterVersion,
          identity: identityDoc,
          transportsFor: (req) => transportOrderText(transports, req !== null && isLimited(req)),
          modules: () => config.modules.map((m) => m.name),
          route: handle,
          isForeignOrigin,
          // A credential that is not good is refused at once, as on every other
          // route; on an app with accounts, so is having none. Elsewhere a caller
          // with no credential reads, and its writes meet their own refusal.
          refusal: (req) => {
            const presented = credentialOf(req);
            if (presented) return "reply" in presented ? presented.reply : null;
            return multiUser ? unauthenticated(req, "This app needs a credential.") : null;
          },
          meter: (req) => rateGate(req, "data"),
          operationReadOnly: (name) => {
            const decl = opByName.get(name);
            return decl ? decl.readOnly === true : null;
          },
          err,
        });

  const deviceRoutes = createDeviceRoutes({
    store,
    now,
    ok,
    err,
    managerOf,
    principalInfo,
    declaredScopes: allScopes,
    publicOrigin,
  });

  /* ------------------------------------------------------------ ownership */

  /** Whether `ctx` sees only the records it owns in `def` (spec §5). */
  function ownedOnly(def: { ownedBy?: string }, ctx: CallContext): def is { ownedBy: string } {
    return multiUser && def.ownedBy !== undefined && ctx.role !== "owner";
  }

  /** The record if `ctx` may see it, else null (another member's record is
   *  indistinguishable from a missing one). */
  function visible(def: { ownedBy?: string }, ctx: CallContext, rec: StoredRecord | null): StoredRecord | null {
    if (!rec) return null;
    return ownedOnly(def, ctx) && rec[def.ownedBy] !== ctx.principal ? null : rec;
  }

  /**
   * What this caller may do, for rendering access on a describe level.
   *
   * Mirrors {@link authorize}'s own precedence exactly, including its two
   * bypasses: the app's own UI and an anonymous read on a single-user app both
   * reach a context without ever meeting the scope check, so both genuinely have
   * full access and must be shown as such. Deriving this separately from the
   * scope set alone would tell those callers they cannot reach modules they can.
   */
  function accessFor(req: A2AppRequest): Access {
    const caller = resolve(req, { isWrite: false });
    if ("reply" in caller) return NO_ACCESS;
    if (caller.held === "anonymous") return ANONYMOUS_ACCESS;
    const held = caller.held;
    return {
      canRead: (entity) => held.has(`data:${entity}:read`),
      canWrite: (entity) => held.has(`data:${entity}:write`),
      canRun: (operation) => held.has(`op:${operation}`),
    };
  }

  /**
   * Whether this caller was given less than the app's owner has: a credential
   * for someone else, or with fewer scopes than the owner's. A caller with no
   * credential was given nothing, so nothing of its own is narrower.
   */
  function isLimited(req: A2AppRequest): boolean {
    const presented = credentialOf(req);
    if (presented === null || "reply" in presented || presented.grant.admin) return false;
    const { info, held } = presented;
    return info.role !== "owner" || [...allScopes()].some((scope) => !held.has(scope));
  }

  /**
   * The same reach, written as the scope names a grant would have carried.
   *
   * whoami must answer a caller that holds no grant, and `scopes` is how that
   * answer is shaped. Rendering it from the very {@link Access} describe uses
   * means the two cannot drift into disagreeing about the same caller — which
   * is the failure this whole change is about.
   */
  function reachAsScopes(access: Access): Set<string> {
    const scopes = new Set<string>();
    for (const name of Object.keys(binding.entities())) {
      if (access.canRead(name)) scopes.add(`data:${name}:read`);
      if (access.canWrite(name)) scopes.add(`data:${name}:write`);
    }
    for (const o of operations) if (access.canRun(o.name)) scopes.add(`op:${o.name}`);
    return scopes;
  }

  /**
   * What an uncredentialled caller on a single-user app may do — reads, and
   * nothing that changes anything.
   *
   * {@link authorize} requires a credential for every write and for any
   * operation not declared `readOnly`, but reaches its anonymous context before
   * the scope check, so reads pass unimpeded. Describe used to render that
   * caller as FULL_ACCESS, which told it that it could write and then answered
   * its write with a 401. An agent reads `access` precisely to know what it may
   * plan, so an over-report there is not a cosmetic mismatch: it is a plan built
   * against permission that was never held, spent and rejected a round trip
   * later.
   */
  const ANONYMOUS_ACCESS: Access = {
    canRead: () => true,
    canWrite: () => false,
    canRun: (operation) => operations.find((o) => o.name === operation)?.readOnly === true,
  };

  function writeAudit(
    ctx: { credentialId: string; agentName: string | null; principal: string | null } | null,
    target: string,
    recordId: string | null,
    outcome: "ok" | "rejected",
    code?: string,
  ): void {
    const entry: AuditEntry = {
      at: now().toISOString(),
      credentialId: ctx?.credentialId ?? null,
      agentName: ctx?.agentName ?? null,
      principal: ctx?.principal ?? null,
      target,
      recordId,
      outcome,
      ...(code ? { code } : {}),
    };
    audit(entry);
  }

  /* ------------------------------------------------------------- records */

  /**
   * Who still points at this record.
   *
   * Every `ref` and `list<ref>` in the model names the entity it targets, so the
   * app has ALREADY told the framework where its references live — this reads
   * that declaration rather than asking for a second one.
   *
   * Scans referencing entities page by page instead of filtering server-side:
   * `filter` is interpreted by the binding, and a policy that silently did
   * nothing against a binding whose filter grammar differed would be worse than
   * no policy at all. Only entities that actually declare a `restrict` ref to
   * this one are read, so an entity nothing points at costs nothing.
   *
   * Stops at {@link REFERENCE_SCAN_LIMIT} matches: the answer is "yes, and here
   * are examples", and listing ten thousand blocking rows helps nobody.
   */
  async function referencesTo(entity: string, id: string): Promise<{ entity: string; field: string; ids: string[] }[]> {
    const model = binding.entities();
    const blockers: { entity: string; field: string; ids: string[] }[] = [];

    for (const [other, def] of Object.entries(model)) {
      const pointing = def.fields.filter(
        (f) => (f.type === "ref" || f.type === "list<ref>") && f.entity === entity && onDeleteOf(f) === "restrict",
      );
      if (pointing.length === 0) continue;

      const found = new Map<string, string[]>();
      let page = 1;
      // Bounded: stop once every pointing field has its examples, or the pages
      // run out. A page that comes back short is the last one.
      for (;;) {
        const result = await binding.listRecords(other, { page, perPage: REFERENCE_SCAN_PAGE });
        const items = result.items ?? [];
        for (const row of items) {
          for (const field of pointing) {
            const value = (row as Record<string, unknown>)[field.name];
            const hit = Array.isArray(value) ? value.includes(id) : value === id;
            if (!hit) continue;
            const ids = found.get(field.name) ?? [];
            if (ids.length < REFERENCE_SCAN_LIMIT) ids.push(String(row["id"] ?? ""));
            found.set(field.name, ids);
          }
        }
        if (items.length < REFERENCE_SCAN_PAGE) break;
        page++;
        if (page > REFERENCE_SCAN_MAX_PAGES) break;
      }

      for (const [field, ids] of found) blockers.push({ entity: other, field, ids });
    }
    return blockers;
  }

  async function handleRecords(
    req: A2AppRequest,
    entity: string,
    recordId: string | null,
  ): Promise<A2AppReply> {
    const limited = rateGate(req, "data");
    if (limited) return limited;
    const defs = binding.entities();
    const def = defs[entity];
    if (!def) return err(404, "unknown_entity", `No such entity "${entity}".`);
    const serverNow = now().toISOString();

    // READ
    if (req.method === "GET") {
      const authz = authorize(req, { scope: `data:${entity}:read`, isWrite: false });
      if ("reply" in authz) return authz.reply;
      if (recordId) {
        const rec = visible(def, authz.ctx, await binding.getRecord(entity, recordId));
        if (!rec) return err(404, "record_not_found", `No ${entity} record "${recordId}".`);
        return ok(rec);
      }
      const query = {
        ...(ownedOnly(def, authz.ctx) ? { where: { [def.ownedBy]: authz.ctx.principal } } : {}),
        ...(req.query.filter !== undefined ? { filter: req.query.filter } : {}),
        ...(req.query.sort !== undefined ? { sort: req.query.sort } : {}),
        ...(req.query.perPage !== undefined ? { perPage: Number(req.query.perPage) } : {}),
        ...(req.query.page !== undefined ? { page: Number(req.query.page) } : {}),
      };
      // A binding that cannot honour the filter refuses; the alternative is
      // answering 200 with rows the caller did not ask for (section 4.2).
      let result;
      try {
        result = await binding.listRecords(entity, query);
      } catch (e) {
        if (e instanceof UnsupportedFilterError) {
          return err(400, ERROR_CODES.INVALID_FILTER, e.message, { got: e.expression });
        }
        throw e;
      }
      return ok(result);
    }

    // WRITE
    const authz = authorize(req, { scope: `data:${entity}:write`, isWrite: true });
    if ("reply" in authz) {
      writeAudit(null, `data:${entity}`, recordId, "rejected", (authz.reply.json as { code?: string }).code);
      return authz.reply;
    }
    const ctx = authz.ctx;

    if (req.method === "DELETE") {
      if (!recordId) return err(400, "usage", "DELETE requires a record id.");
      if (ownedOnly(def, ctx) && !visible(def, ctx, await binding.getRecord(entity, recordId))) {
        return err(404, "record_not_found", `No ${entity} record "${recordId}".`);
      }

      // The app's referential rules bind THIS door too.
      //
      // An app that guards deletion inside an operation has guarded exactly one
      // way in: its own UI. This generic record route is the other, and it used
      // to go straight to the store — so the rule held until an agent took the
      // path the rule did not cover, and the orphan it left looked like a
      // successful delete. The check belongs here, in the code an app author
      // cannot edit, because that is the only place BOTH doors pass through.
      const blockers = await referencesTo(entity, recordId);
      if (blockers.length > 0) {
        const total = blockers.reduce((n, b) => n + b.ids.length, 0);
        const where = blockers.map((b) => `${b.entity}.${b.field}`).join(", ");
        writeAudit(ctx, `data:${entity}`, recordId, "rejected", ERROR_CODES.RECORD_REFERENCED);
        return err(
          409,
          ERROR_CODES.RECORD_REFERENCED,
          `Cannot delete ${entity} "${recordId}": ${
            total === 1 ? "a record still references" : `${total} records still reference`
          } it (${where}).`,
          {
            referencedBy: blockers,
            // Say what would make the delete legal, so the caller has a next
            // move instead of a wall.
            resolution:
              `Remove or repoint the referencing records first, or run an operation the app provides for this. ` +
              `An app that intends references to outlive the record declares \`onDelete: "ignore"\` on the ref.`,
          },
        );
      }

      const okDel = await binding.deleteRecord(entity, recordId);
      writeAudit(ctx, `data:${entity}`, recordId, okDel ? "ok" : "rejected");
      if (!okDel) return err(404, "record_not_found", `No ${entity} record "${recordId}".`);
      markDataChanged();
      return ok({ a2app: true, ok: true, deleted: recordId });
    }

    if (req.method !== "POST" && req.method !== "PATCH") {
      return err(405, "usage", `${req.method} not allowed on records.`);
    }

    // A body that is not a JSON object carries no fields, so it is read as an
    // empty one: a create then misses its required fields, and an update
    // changes nothing. Passing it on would hand the binding a number or a
    // string where it expects a record.
    const body =
      req.body !== null && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

    // Idempotency: a replayed key returns 409 naming the record. Applied to both
    // creates (POST) and updates (PATCH) — a retried non-idempotent PATCH would
    // otherwise re-apply, so an in-flight retry after a lost response must dedup.
    // Namespaced by record on PATCH so a key is scoped to the row it targeted.
    const idemKey = req.headers["idempotency-key"];
    // POST keys are scoped to the entity; PATCH keys to the specific row, so a
    // create key and an update key can never collide. A PATCH without a record id
    // is malformed (handled below) — don't run idempotency for it.
    const idemActive = !!idemKey && (req.method === "POST" || (req.method === "PATCH" && !!recordId));
    const idemScope = req.method === "PATCH" ? `${entity}#${recordId}` : entity;
    if (idemActive) {
      const prior = store.idempotencyGet(idemScope, idemKey!);
      if (prior) {
        return err(409, ERROR_CODES.DUPLICATE_REQUEST, "This idempotency key was already applied.", {
          id: prior.recordId,
        });
      }
    }

    // Guard the RAW body before any backend coercion. Required-field presence is
    // enforced on CREATE only (POST) — a PATCH is a legitimate partial write.
    // Null prototype: `allow` is probed with keys from the request body, and on a
    // plain object `allow["constructor"]` is truthy, which makes validate() skip
    // that field entirely rather than guard it.
    const allow: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const k of def.writeAllow ?? []) allow[k] = true;
    const violations = validate(def.fields, body, { allow, requireRequired: req.method === "POST" });
    if (violations.length) {
      writeAudit(ctx, `data:${entity}`, recordId, "rejected", violations[0]!.code);
      return guardEnvelope(violations, serverNow);
    }

    // Backend write. The owner field is the adapter's to set: the guard has
    // already refused a client that tried, because it is read-only.
    let stored;
    if (req.method === "POST") {
      stored = await binding.createRecord(entity, def.ownedBy ? { ...body, [def.ownedBy]: ctx.principal } : body);
    } else {
      if (!recordId) return err(400, "usage", "PATCH requires a record id.");
      if (ownedOnly(def, ctx) && !visible(def, ctx, await binding.getRecord(entity, recordId))) {
        return err(404, "record_not_found", `No ${entity} record "${recordId}".`);
      }
      stored = await binding.updateRecord(entity, recordId, body);
      if (!stored) return err(404, "record_not_found", `No ${entity} record "${recordId}".`);
    }

    // Read-back: did every non-blank requested value land?
    const lost = divergences(def.fields, body, (name) => (stored as Record<string, unknown>)[name]);
    if (lost.length) {
      writeAudit(ctx, `data:${entity}`, stored.id, "rejected", ERROR_CODES.NOT_STORED);
      return {
        status: 422,
        json: {
          a2app: true,
          ok: false,
          code: ERROR_CODES.NOT_STORED,
          message: describeIncomplete(lost),
          violations: lost.map((l) => ({ code: ERROR_CODES.NOT_STORED, field: l.field })),
          id: stored.id,
        },
      };
    }

    if (idemActive) store.idempotencyPut(idemScope, idemKey!, stored.id);
    writeAudit(ctx, `data:${entity}`, stored.id, "ok");
    markDataChanged();
    return ok(stored, 200);
  }

  /* ---------------------------------------------------------- operations */
  /**
   * A declared operation's parameters, in the shape the shared guard validates.
   *
   * An operation IS a write — many of them destructive — so its arguments belong
   * on the same rules as a record write rather than on a second, weaker path.
   * Without this the chain in this file's header skipped `guard` for every
   * operation: an undeclared parameter, a value outside a declared enum, a
   * malformed ref and a missing REQUIRED parameter all reached the binding and
   * came back `ok: true` — the silent success the protocol exists to prevent.
   */
  function paramFields(decl: OperationDecl): NormalizedField[] {
    return Object.entries(decl.params ?? {}).map(([name, p]) => {
      const field: NormalizedField = { name, type: p.type };
      if (p.required !== undefined) field.required = p.required;
      if (p.max !== undefined) field.max = p.max;
      if (p.values !== undefined) field.values = p.values;
      if (p.entity !== undefined) field.entity = p.entity;
      return field;
    });
  }



  /**
   * Why this call is refused by its operation's `appliesWhen`, or null.
   *
   * The record is the one the operation's target parameter names, which is how a
   * record's screen offers it; an operation that names no one record is not held
   * to it, and a record the caller cannot see is the runner's to answer. The app's
   * own page is not held to it either: what a person may press there is the
   * page's to decide, and a page built before this still works.
   *
   * The reason reads the record's values, so only a caller who may read it is
   * told; the rest are told that it does not apply.
   */
  async function blockedHere(
    decl: OperationDecl,
    args: Record<string, unknown>,
    ctx: CallContext,
    req: A2AppRequest,
  ): Promise<{ record: string; message: string } | null> {
    if (decl.appliesWhen === undefined || decl.entity === undefined) return null;
    if (ctx.credentialId === "ui" || ctx.credentialId === "session") return null;
    const def = binding.entities()[decl.entity];
    const target = targetParamOf(decl, decl.entity);
    const id = target === null ? undefined : args[target];
    if (!def || typeof id !== "string" || id === "") return null;
    const record = visible(def, ctx, await binding.getRecord(decl.entity, id));
    const reason = record === null ? null : operationBlocked(decl, def, record);
    if (reason === null) return null;
    const why = accessFor(req).canRead(decl.entity) ? reason : "its condition does not hold";
    return { record: id, message: `"${decl.name}" is not available on this record: ${why}` };
  }

  /**
   * The calls one request makes: the arguments as given, or, when the operation
   * does not declare its own `items` and the caller passed a list there, one set
   * of arguments per item, each item over the call's other arguments. Any
   * operation runs for many in one call this way, with no code of the app's.
   */
  function callsOf(decl: OperationDecl, args: Record<string, unknown>): Record<string, unknown>[] | A2AppReply | null {
    if (Object.hasOwn(decl.params ?? {}, "items") || !Object.hasOwn(args, "items")) return null;
    const list = args["items"];
    const shared = Object.fromEntries(Object.entries(args).filter(([k]) => k !== "items"));
    const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
    if (!Array.isArray(list) || list.length === 0 || !list.every(isObject)) {
      return err(400, ERROR_CODES.INVALID_STRING, "`items` is a non-empty list of argument objects, one per call: [{...}, {...}].", {
        field: "items",
        expected: "a list of objects",
      });
    }
    return list.map((item) => ({ ...shared, ...item }));
  }

  /** Every violation of every call, each naming its item; empty when all pass. */
  function guardCalls(decl: OperationDecl, calls: Record<string, unknown>[], batch: boolean): A2AppReply | null {
    const all: (Violation & { item?: number })[] = [];
    calls.forEach((args, i) => {
      for (const v of validate(paramFields(decl), args, { requireRequired: true })) all.push(batch ? { ...v, item: i } : v);
    });
    if (all.length === 0) return null;
    const reply = guardEnvelope(all, now().toISOString());
    if (batch) {
      const body = reply.json as Record<string, unknown>;
      body["item"] = all[0]!.item;
      body["message"] = `Item ${all[0]!.item}: ${String(body["message"])}`;
      body["violations"] = all.map((v) => ({ item: v.item, code: v.code, field: v.field, expected: v.expected, got: v.got }));
    }
    return reply;
  }

  /** An issued agent credential: its destructive calls wait for a person. A
   *  person's own call (their session, the app's View, the admin credential the
   *  host's tools use) is the person acting, and runs. */
  function isAgent(ctx: CallContext): boolean {
    if (ctx.credentialId === "ui" || ctx.credentialId === "session" || ctx.credentialId === "anonymous") return false;
    return store.grantById(ctx.credentialId)?.admin !== true;
  }

  /** What the operation's preview says these calls would do, as the caller. */
  async function previewOf(
    decl: OperationDecl,
    calls: Record<string, unknown>[],
    batch: boolean,
    ctx: CallContext,
  ): Promise<Preview | null | A2AppReply> {
    if (decl.preview === undefined || !binding.runOperation) return null;
    // Read-only and run with the caller's own reach, so it shows what this
    // caller's call would do. It takes no approval and is not audited.
    const previewer = opByName.get(decl.preview)!;
    const taken = previewer.params ?? {};
    const results: unknown[] = [];
    for (const args of calls) {
      const previewArgs = Object.fromEntries(Object.entries(args).filter(([k]) => Object.hasOwn(taken, k)));
      const refused = validate(paramFields(previewer), previewArgs, { requireRequired: true });
      if (refused.length) return guardEnvelope(refused, now().toISOString());
      try {
        results.push(plainJson(await binding.runOperation(decl.preview, previewArgs, ctx)));
      } catch (e) {
        // What cannot be previewed is not run: the person would be approving blind.
        if (e instanceof OperationError) return err(e.httpStatus, e.code, e.message, e.extra ?? {});
        return err(500, "operation_failed", `The preview of "${decl.name}" threw: ${(e as Error).message}`);
      }
    }
    return { operation: decl.preview, result: batch ? results : results[0] };
  }

  /** One call of the runner, as a reply: the result, or the refusal. */
  async function runOne(name: string, args: Record<string, unknown>, ctx: CallContext): Promise<{ ok: true; result: unknown } | { ok: false; reply: A2AppReply }> {
    try {
      return { ok: true, result: await binding.runOperation!(name, args, ctx) };
    } catch (e) {
      if (e instanceof OperationError) return { ok: false, reply: err(e.httpStatus, e.code, e.message, e.extra ?? {}) };
      return { ok: false, reply: err(500, "operation_failed", `Operation "${name}" threw: ${(e as Error).message}`) };
    }
  }

  /**
   * Run the calls in order, after every check has passed. One call answers its
   * result; a batch answers every result in order, or stops at the first that
   * fails and says which item and what ran before it.
   */
  async function runCalls(
    decl: OperationDecl,
    calls: Record<string, unknown>[],
    batch: boolean,
    ctx: CallContext,
    idem: { scope: string; key: string } | null,
  ): Promise<A2AppReply> {
    const name = decl.name;
    const results: unknown[] = [];
    for (let i = 0; i < calls.length; i++) {
      const ran = await runOne(name, calls[i]!, ctx);
      if (!ran.ok) {
        if (results.length > 0 && decl.readOnly !== true) markDataChanged();
        const body = ran.reply.json as Record<string, unknown>;
        writeAudit(ctx, `op:${name}`, null, "rejected", String(body["code"]));
        if (!batch) return ran.reply;
        return {
          status: ran.reply.status,
          json: { ...body, message: `Item ${i}: ${String(body["message"])}`, operation: name, item: i, results },
        };
      }
      results.push(ran.result);
    }
    if (idem) store.idempotencyPut(idem.scope, idem.key, name);
    // A declared read-only operation promises no side effects; everything else
    // is assumed to have touched data, because the adapter cannot see into the
    // binding to check. Erring towards "changed" costs an open tab one refetch;
    // erring the other way leaves it silently stale, which is the bug.
    if (decl.readOnly !== true) markDataChanged();
    writeAudit(ctx, `op:${name}`, null, "ok");
    return ok(batch ? { a2app: true, ok: true, operation: name, results } : { a2app: true, ok: true, operation: name, result: results[0] });
  }

  /** Where a person decides a request. */
  function approvalUrl(req: A2AppRequest, id: string): string {
    return `${publicOrigin(req)}${ACCOUNT_URL}#approval=${encodeURIComponent(id)}`;
  }

  /**
   * A destructive call by an agent: collect what a person decided, or open (or
   * find) the request they decide. Null when there is nothing to tell the agent
   * yet and the call should be asked for, which never happens: every path ends
   * in a reply.
   */
  async function viaApproval(
    req: A2AppRequest,
    decl: OperationDecl,
    args: Record<string, unknown>,
    calls: Record<string, unknown>[],
    batch: boolean,
    ctx: CallContext,
  ): Promise<A2AppReply> {
    const t = now().getTime();
    pruneApprovals(store, t);
    const call = callFingerprint(decl.name, args);
    const open = openApproval(store, ctx, call);
    if (open && open.status !== "pending" && open.status !== "changed") {
      // The person decided: the outcome is the agent's, once.
      store.putRow<ApprovalRow>("approvals", open.id, { ...open, collected: true });
      const approval = approvalWire(open, approvalUrl(req, open.id));
      if (open.status === "done") {
        const body: Record<string, unknown> = { a2app: true, ok: true, operation: decl.name, approval };
        if (batch) body["results"] = open.result;
        else body["result"] = open.result;
        return ok(body);
      }
      if (open.status === "declined") {
        return err(403, ERROR_CODES.APPROVAL_DECLINED, `${open.decidedBy ?? "A person"} declined "${decl.name}". It did not run.`, {
          operation: decl.name,
          approval,
        });
      }
      const failure = open.error ?? { status: 500, code: "operation_failed", message: `"${decl.name}" failed.` };
      return err(failure.status, failure.code, failure.message, { ...(failure.extra ?? {}), operation: decl.name, approval });
    }
    if (open && open.status === "changed") store.putRow<ApprovalRow>("approvals", open.id, { ...open, collected: true });

    let row = open && open.status === "pending" ? open : null;
    if (row === null) {
      const preview = await previewOf(decl, calls, batch, ctx);
      if (preview !== null && "status" in preview && "json" in preview) return preview as A2AppReply;
      row = askApproval(store, { operation: decl.name, args, call, ctx, preview: preview as Preview | null }, t);
      writeAudit(ctx, `op:${decl.name}`, null, "rejected", ERROR_CODES.APPROVAL_REQUIRED);
    }
    const url = approvalUrl(req, row.id);
    const wire = approvalWire(row, url);
    const extra: Record<string, unknown> = {
      operation: decl.name,
      approval: { id: row.id, status: row.status, url, expiresAt: row.expiresAt },
    };
    for (const k of ["preview", "previewOperation", "previewOmitted"]) if (wire[k] !== undefined) extra[k] = wire[k];
    return err(428, ERROR_CODES.APPROVAL_REQUIRED, approvalMessage(decl.name, url), extra);
  }

  async function handleOperation(req: A2AppRequest, name: string): Promise<A2AppReply> {
    const limited = rateGate(req, "ops");
    if (limited) return limited;
    const decl = opByName.get(name);
    if (!decl) return err(404, "unknown_operation", `No declared operation "${name}".`);
    const authz = authorize(req, { scope: `op:${name}`, isWrite: !decl.readOnly });
    if ("reply" in authz) return authz.reply;
    const ctx = authz.ctx;
    const args = (req.body ?? {}) as Record<string, unknown>;

    const many = callsOf(decl, args);
    if (many !== null && !Array.isArray(many)) return many;
    const batch = many !== null;
    const calls = many ?? [args];

    // Guard every call before anything acts on any, and before a person is asked:
    // nobody is asked to approve a call that cannot run. Every parameter is
    // supplied fresh on each invocation, so a declared `required` is enforced.
    const refused = guardCalls(decl, calls, batch);
    if (refused) {
      writeAudit(ctx, `op:${name}`, null, "rejected", String((refused.json as Record<string, unknown>)["code"]));
      return refused;
    }

    // Idempotency: a call carrying an Idempotency-Key must not run twice. A
    // replayed key is a 409, namespaced under `op:<name>` so keys never collide
    // with record keys, and recorded only after a success.
    const idemKey = req.headers["idempotency-key"];
    const idem = idemKey ? { scope: `op:${name}`, key: idemKey } : null;
    if (idem && store.idempotencyGet(idem.scope, idem.key)) {
      return err(409, ERROR_CODES.DUPLICATE_REQUEST, "This idempotency key already ran this operation.", { operation: name });
    }

    if (!binding.runOperation) {
      return err(501, "not_implemented", `This app declares "${name}" but implements no operation runner.`);
    }

    // Whether it applies to its record now, as the record's screen says: a
    // caller over any transport gets the one answer, before anyone is asked.
    for (let i = 0; i < calls.length; i++) {
      const blocked = await blockedHere(decl, calls[i]!, ctx, req);
      if (blocked) {
        writeAudit(ctx, `op:${name}`, blocked.record, "rejected", ERROR_CODES.OPERATION_BLOCKED);
        return err(409, ERROR_CODES.OPERATION_BLOCKED, batch ? `Item ${i}: ${blocked.message}` : blocked.message, {
          operation: name,
          record: blocked.record,
          ...(batch ? { item: i } : {}),
        });
      }
    }

    if (decl.destructive && isAgent(ctx)) return viaApproval(req, decl, args, calls, batch, ctx);
    return runCalls(decl, calls, batch, ctx, idem);
  }

  /**
   * Approval requests (spec/v0_2/approvals.md).
   *
   *   GET  /api/_a2app/approvals            a person: every request; an agent: its own
   *   GET  /api/_a2app/approvals/{id}       one request
   *   POST /api/_a2app/approvals/{id}       a person decides: {"approve": true|false}
   *
   * Approving runs the call as the agent that asked, with the arguments the
   * person was shown, after the checks it would have met then: the agent's
   * credential still good, the arguments still valid, the record still open to
   * it, and the preview still what the person saw.
   */
  async function handleApprovals(req: A2AppRequest, rest: string[]): Promise<A2AppReply> {
    pruneApprovals(store, now().getTime());
    const caller = resolve(req, { isWrite: req.method !== "GET" });
    if ("reply" in caller) return caller.reply;
    const agent = caller.grant !== null && caller.grant.admin !== true;
    if (caller.ctx.credentialId === "anonymous") {
      return unauthenticated(req, "Approvals are decided by a person, signed in to the app.");
    }
    const owner = !agent && caller.ctx.role === "owner";
    const sees = (row: ApprovalRow): boolean =>
      agent ? row.credentialId === caller.ctx.credentialId : owner || row.principal === caller.ctx.principal;

    if (rest.length === 0) {
      if (req.method !== "GET") return err(405, "method_not_allowed", "GET lists approval requests.");
      const status = req.query["status"];
      const rows = store
        .rows<ApprovalRow>("approvals")
        .map(([, row]) => row)
        .filter((row) => sees(row) && (status === undefined || row.status === status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return ok({ a2app: true, approvals: rows.map((row) => approvalWire(row, approvalUrl(req, row.id))) });
    }

    const id = rest[0]!;
    const row = store.row<ApprovalRow>("approvals", id);
    if (rest.length > 1 || !row || !sees(row)) {
      return err(404, ERROR_CODES.APPROVAL_NOT_FOUND, `No approval request "${id}".`);
    }
    if (req.method === "GET") return ok({ a2app: true, approval: approvalWire(row, approvalUrl(req, row.id)) });
    if (req.method !== "POST") return err(405, "method_not_allowed", "GET reads a request; POST decides it.");

    if (agent) {
      return err(403, "not_a_person", "A person decides an approval request, on the app's account page. An agent's credential cannot.", {
        url: approvalUrl(req, row.id),
      });
    }
    if (row.status !== "pending") {
      return err(409, ERROR_CODES.APPROVAL_DECIDED, `This request was decided already: ${row.status}.`, {
        approval: approvalWire(row, approvalUrl(req, row.id)),
      });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body["approve"] !== "boolean") {
      return err(400, "usage", 'Decide with {"approve": true} or {"approve": false}.');
    }
    const by = principalInfo(caller.ctx.principal)?.name ?? caller.ctx.principal;
    const decided = { ...row, decidedAt: now().toISOString(), decidedBy: by };
    const finish = (next: ApprovalRow): A2AppReply => {
      store.putRow<ApprovalRow>("approvals", next.id, next);
      return ok({ a2app: true, approval: approvalWire(next, approvalUrl(req, next.id)) });
    };
    const failed = (reply: A2AppReply): A2AppReply => {
      const j = reply.json as Record<string, unknown>;
      const { a2app, ok: okFlag, code, message, ...extra } = j;
      void a2app;
      void okFlag;
      return finish({
        ...decided,
        status: "failed",
        error: { status: reply.status, code: String(code), message: String(message), extra },
      });
    };

    if (body["approve"] === false) {
      writeAudit(caller.ctx, `approval:${row.operation}`, row.id, "rejected", ERROR_CODES.APPROVAL_DECLINED);
      return finish({ ...decided, status: "declined" });
    }

    // The call runs as the agent that asked, with what it holds now.
    const grant = store.grantById(row.credentialId);
    const t = now().getTime();
    if (!grant || grant.revokedAt !== null || (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= t)) {
      return failed(err(401, "credential_revoked", "The agent's credential ended before the approval: nothing ran. The agent can ask again."));
    }
    const info = principalInfo(row.principal);
    const allowed = permissions(info);
    if (!info || !allowed || !intersect(expandScopes(grant.scopes), allowed).has(`op:${row.operation}`)) {
      return failed(err(403, ERROR_CODES.INSUFFICIENT_SCOPE, `The agent no longer holds op:${row.operation}: nothing ran.`));
    }
    const decl = opByName.get(row.operation);
    if (!decl || !binding.runOperation) {
      return failed(err(404, "unknown_operation", `The app no longer has "${row.operation}": nothing ran.`));
    }
    const ctx: CallContext = { credentialId: row.credentialId, agentName: row.agentName, principal: row.principal, role: info.role };
    const many = callsOf(decl, row.args);
    if (many !== null && !Array.isArray(many)) return failed(many);
    const batch = many !== null;
    const calls = many ?? [row.args];
    const refused = guardCalls(decl, calls, batch);
    if (refused) return failed(refused);
    for (let i = 0; i < calls.length; i++) {
      const blocked = await blockedHere(decl, calls[i]!, ctx, req);
      if (blocked) return failed(err(409, ERROR_CODES.OPERATION_BLOCKED, blocked.message, { record: blocked.record }));
    }
    if (row.preview !== null) {
      const now2 = await previewOf(decl, calls, batch, ctx);
      if (now2 !== null && "status" in now2 && "json" in now2) return failed(now2 as A2AppReply);
      if (canonicalize((now2 as Preview).result) !== canonicalize(row.preview.result)) {
        writeAudit(caller.ctx, `approval:${row.operation}`, row.id, "rejected", ERROR_CODES.APPROVAL_CHANGED);
        return finish({ ...decided, status: "changed", preview: now2 as Preview });
      }
    }
    const reply = await runCalls(decl, calls, batch, ctx, null);
    writeAudit(caller.ctx, `approval:${row.operation}`, row.id, reply.status < 300 ? "ok" : "rejected");
    if (reply.status >= 300) return failed(reply);
    const j = reply.json as Record<string, unknown>;
    return finish({ ...decided, status: "done", result: batch ? j["results"] : j["result"] });
  }

  /* ------------------------------------------------------- tasks / events */

  function taskWire(t: StoredTask): Record<string, unknown> {
    return {
      id: t.id,
      app: t.app,
      event: t.event,
      status: t.status,
      request: { ...t.request, principal: t.request.principal ?? null },
      claim: t.claim,
      progress: t.progress,
      result: t.result,
      reason: t.reason,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      pollAfterMs: 2000,
    };
  }

  async function handleTasks(req: A2AppRequest, rest: string[]): Promise<A2AppReply> {
    const limited = rateGate(req, "data");
    if (limited) return limited;
    const caller = resolve(req, { isWrite: req.method !== "GET" });
    if ("reply" in caller) return caller.reply;
    const ctx = caller.ctx;

    /**
     * A task holds who asked and what was asked and answered, so it is reached
     * like a record (spec auth §6.3): an owner reaches every task, a task
     * credential its own, anyone else the tasks they queued.
     */
    const reaches = (t: StoredTask): boolean => {
      if (caller.grant?.task) return caller.grant.task === t.id;
      return ctx.role === "owner" || t.request.principal === ctx.principal;
    };
    /** Progress and completion come from whoever runs the task. */
    const runs = (t: StoredTask): boolean =>
      ctx.role === "owner" ||
      caller.grant?.task === t.id ||
      (t.claim !== null && t.claim.credentialId === ctx.credentialId && t.claim.principal === ctx.principal);
    const notHeld = (id: string): A2AppReply => {
      writeAudit(ctx, `task:${rest[1] ?? "read"}`, id, "rejected", ERROR_CODES.TASK_NOT_HELD);
      return err(403, ERROR_CODES.TASK_NOT_HELD, `Task ${id} is held by another credential; only the run that holds it reports on it.`);
    };

    store.sweep(TASK_TIMEOUT_MS, TASK_MAX_DELIVERIES);

    // GET /api/_a2app/tasks?status=submitted
    if (rest.length === 0 && req.method === "GET") {
      const status = req.query.status;
      const tasks = store.listTasks(status).filter(reaches).map(taskWire);
      return ok({ a2app: true, tasks, pollAfterMs: 2000 });
    }
    const taskId = rest[0];
    if (!taskId) return err(400, "usage", "Task id required.");
    const action = rest[1];

    // A task out of reach answers as one that does not exist: its existence is
    // itself something the caller may not learn.
    const task = store.getTask(taskId);
    if (!task || !reaches(task)) return err(404, ERROR_CODES.TASK_NOT_FOUND, `No task "${taskId}".`);

    // GET /api/_a2app/tasks/{id}
    if (action === undefined && req.method === "GET") return ok(taskWire(task));

    if (req.method !== "POST") return err(405, "usage", `${req.method} not allowed here.`);

    const body = (req.body ?? {}) as Record<string, unknown>;
    switch (action) {
      case "claim": {
        if (task.status !== "submitted") {
          writeAudit(ctx, `task:claim`, taskId, "rejected", ERROR_CODES.TASK_NOT_CLAIMABLE);
          return err(409, ERROR_CODES.TASK_NOT_CLAIMABLE, `Task ${taskId} is ${task.status}, not claimable.`);
        }
        // Honor an explicit principal in the body ONLY when it names the caller's
        // own authenticated credential (the SDK sends `{agent: <credentialId>}`).
        // A body naming a DIFFERENT credential is a claim-as-someone-else attempt —
        // refuse it rather than silently recording the true caller under a false
        // affordance. Absent/blank means "claim as me", the common path.
        const requested = typeof body.agent === "string" && body.agent ? body.agent : null;
        if (requested && requested !== ctx.credentialId && requested !== ctx.agentName) {
          writeAudit(ctx, `task:claim`, taskId, "rejected", "principal_mismatch");
          return err(403, "principal_mismatch", `Cannot claim task ${taskId} as "${requested}": the credential presented is ${ctx.credentialId}.`, {
            requested,
            actual: ctx.credentialId,
          });
        }
        task.status = "working";
        task.claim = { credentialId: ctx.credentialId, principal: ctx.principal, claimedAt: now().toISOString() };
        store.saveTask(task);
        writeAudit(ctx, `task:claim`, taskId, "ok");
        return ok(taskWire(task));
      }
      case "progress": {
        if (task.status === "canceled") return err(409, ERROR_CODES.TASK_CANCELED, `Task ${taskId} was canceled.`);
        if (task.status !== "working" && task.status !== "input-required") {
          return err(409, ERROR_CODES.TASK_NOT_CLAIMABLE, `Task ${taskId} is ${task.status}.`);
        }
        if (!runs(task)) return notHeld(taskId);
        if (typeof body.step === "string") task.progress.step = body.step;
        if (typeof body.percent === "number") task.progress.percent = body.percent;
        if (body.ask !== undefined) {
          task.ask = body.ask;
          task.status = "input-required";
        } else if (task.status === "input-required") {
          task.status = "working";
        }
        store.saveTask(task);
        writeAudit(ctx, `task:progress`, taskId, "ok");
        return ok(taskWire(task));
      }
      case "complete": {
        if (task.status === "canceled") return err(409, ERROR_CODES.TASK_CANCELED, `Task ${taskId} was canceled.`);
        // A terminal write belongs to the claimer: completion closes a claim, so
        // a task nobody claimed has no claim to close. Allowing `submitted ->
        // completed` would skip the claim that binds the run to a named principal
        // (section 6.5) and would let a task be reported done by a party that
        // never did the work.
        if (task.status !== "working" && task.status !== "input-required") {
          return err(409, ERROR_CODES.TASK_NOT_CLAIMABLE, `Task ${taskId} is ${task.status}, not in progress.`);
        }
        if (!runs(task)) return notHeld(taskId);
        const status = body.status;
        if (status === "completed") {
          task.status = "completed";
          task.result = (body.result as Record<string, unknown>) ?? {};
        } else if (status === "failed") {
          task.status = "failed";
          task.reason = typeof body.reason === "string" ? body.reason : "unspecified";
        } else {
          return err(400, "usage", 'complete requires status "completed" or "failed".');
        }
        store.saveTask(task);
        writeAudit(ctx, `task:complete`, taskId, "ok", task.status === "failed" ? "failed" : undefined);
        return ok(taskWire(task));
      }
      case "cancel": {
        // Terminal is terminal: every task reaches a terminal state once
        // (section 6.3). Re-labelling a completed or failed task as canceled
        // would move it backwards through the lifecycle and rewrite the recorded
        // outcome of work that already finished.
        if (task.status === "completed" || task.status === "failed" || task.status === "canceled") {
          return err(409, ERROR_CODES.TASK_NOT_CLAIMABLE, `Task ${taskId} already reached ${task.status}.`);
        }
        task.status = "canceled";
        store.saveTask(task);
        writeAudit(ctx, `task:cancel`, taskId, "ok");
        return ok(taskWire(task));
      }
      case "credential": {
        // What the bridge runs the task's harness with (spec §6.2): the person
        // who queued it, the capability's scopes, and no life past the task.
        const manager = managerOf(req, { write: true });
        if ("status" in manager) return manager;
        if (manager.role !== "owner") return err(403, "not_a_manager", "Only an owner issues a task's credential.");
        if (TERMINAL_TASK.has(task.status)) {
          return err(409, ERROR_CODES.TASK_NOT_CLAIMABLE, `Task ${taskId} already reached ${task.status}.`);
        }
        const principal = task.request.principal ?? OWNER.id;
        const info = principalInfo(principal);
        if (!info?.active) return err(401, "principal_inactive", "The person who queued this task is no longer active.");
        const agentName = parseAgentName(body.agentName);
        if (agentName !== null && typeof agentName === "object") return err(400, "usage", agentName.problem);
        const { token, grant } = mintCredential(store, now(), {
          principal,
          agentName,
          scopes: config.capabilities?.[task.request.capability]?.scopes ?? ["*"],
          expiresInSeconds: TASK_CREDENTIAL_SECONDS,
          task: task.id,
        });
        writeAudit(ctx, `task:credential`, taskId, "ok");
        return ok({ a2app: true, token, credential: credentialWire(grant, info.name) }, 201);
      }
      default:
        return err(404, "usage", `Unknown task action "${action}".`);
    }
  }

  function handleEvents(req: A2AppRequest): A2AppReply {
    const limited = rateGate(req, "data");
    if (limited) return limited;
    const authz = authorize(req, { scope: null, isWrite: false });
    if ("reply" in authz) return authz.reply;
    const since = req.query.since ?? null;
    const { events, nextCursor } = store.eventsSince(since);
    return ok({
      a2app: true,
      events: events.map((e) => ({ id: e.id, app: e.app, type: e.type, payload: e.payload, createdAt: e.createdAt })),
      nextCursor,
      pollAfterMs: 3000,
    });
  }

  /* -------------------------------------------------------------- router */

  async function handle(req: A2AppRequest): Promise<A2AppReply | null> {
    const path = req.path.replace(/\/+$/, "") || "/";

    // Before any route, including the unauthenticated identity document, which
    // is otherwise a free fingerprint of the app for a rebound page.
    const hostHeader = req.headers["host"];
    if (hostHeader !== undefined && !isAllowedHost(hostHeader)) {
      return err(403, "forbidden_host", `Refused: this app answers only on its own host, not "${hostHeader}".`);
    }

    // Identity (unauthenticated).
    if (path === "/.well-known/a2app.json" || path === "/api/_a2app") {
      // The update watcher polls this every few seconds anyway, so its "I am
      // still here" rides along as a header. Adding a second endpoint would have
      // doubled every open tab's request rate to learn the same fact.
      noteViewer(req);
      return ok(identityDoc());
    }
    // A caller that says which app it means is answered only by that app
    // (transports §5). Identity is above: it is how a caller learns the id.
    const meant = req.headers["x-a2app-app"];
    if (meant !== undefined && meant !== "" && meant !== binding.appId && isAdapterNamespace(path)) {
      return err(409, ERROR_CODES.APP_MISMATCH, `This call is for app "${meant}", and the app here is "${binding.appId}".`, {
        expected: meant,
        actual: binding.appId,
      });
    }
    if (mcpRoute) {
      const reply = await mcpRoute(req, path);
      if (reply) return reply;
    }
    // How many people have this app open. A COUNT only, and behind a credential:
    // unauthenticated, "how many people are using this right now" is a fact a
    // deployed app should not hand to anyone who asks.
    if (path === "/api/_a2app/viewers") {
      const authz = authorize(req, { scope: null, isWrite: false });
      if ("reply" in authz) return authz.reply;
      return ok({ a2app: true, viewers: countViewers(), ttlMs: VIEWER_TTL_MS });
    }
    // Describe is navigational: the bare path is the root level, and each extra
    // segment moves one level inward (A2APP-SPEC 3). Segments are decoded here
    // because a record id or entity name may legitimately contain an escaped
    // character, and the deeper levels look them up verbatim.
    if (path === "/api/_a2app/describe") return handleDescribe(req, []);
    if (path.startsWith(DESCRIBE_PREFIX)) {
      const segments = path.slice(DESCRIBE_PREFIX.length).split("/").map(decodeURIComponent);
      if (segments.length > 4) {
        return err(404, "usage", "describe goes at most four levels deep: {module}/{entity}/{id}/{relation}.");
      }
      if (segments.some((s) => s === "")) return err(404, "usage", "describe path has an empty segment.");
      return handleDescribe(req, segments);
    }
    if (path === "/api/_a2app/whoami") {
      // whoami answers whoever this app will actually serve, which is what
      // `authorize` decides — so it asks the same question, in the same words.
      //
      // It used to demand a credential of its own. That made it STRICTER than
      // the surface it reports on: an uncredentialled caller on a single-user
      // app reads records perfectly well, and was told 401 by the one endpoint
      // whose whole job is "what may I do here?". An agent that reads its grant
      // before planning — which is the documented order — stopped at the gate
      // and never learned it could have read everything.
      //
      // The 401 that remains is the honest one: on a multi-user app, or for a
      // write, `authorize` really would refuse, and the challenge still carries
      // the `how` the write path sends, because this is the first 401 many
      // agents meet and a bare one sends them back to a step whose whole input
      // is that field.
      const caller = resolve(req, { isWrite: false });
      if ("reply" in caller) return caller.reply;
      return ok({
        a2app: true,
        credentialId: caller.ctx.credentialId,
        agentName: caller.ctx.agentName,
        principal: caller.ctx.principal,
        principalName: principalInfo(caller.ctx.principal)?.name ?? null,
        role: caller.ctx.role,
        expiresAt: caller.grant?.expiresAt ?? null,
        // The reach the request was given: a credential's scopes intersected
        // with what its person may do now, or a person's own. An anonymous
        // read on a single-user app was never scope-checked, so it reports the
        // reach `accessFor` renders on describe — one source, so the two cannot
        // disagree.
        // Everything the app declares is written `*`: listing each would be one
        // line per operation, read by an agent that only needs to know it has
        // them all. A narrower reach is listed in full, since what is missing
        // is the point.
        scopes: (() => {
          const reach = caller.held === "anonymous" ? reachAsScopes(accessFor(req)) : caller.held;
          const everything = [...allScopes()].every((s) => reach.has(s));
          return everything ? ["*"] : [...reach].sort();
        })(),
        limited: isLimited(req),
      });
    }
    if (path.startsWith("/api/_a2app/auth/")) {
      // Unauthenticated by design (an agent starts here with nothing), so it is
      // metered like an operation before anything is looked up.
      const limited = rateGate(req, "ops");
      if (limited) return limited;
      const reply = deviceRoutes(req, path);
      if (reply) return reply;
    }
    if (path === "/api/_a2app/credentials" || path.startsWith("/api/_a2app/credentials/")) {
      return credentialRoutes(req, path)!;
    }
    const accountPath = ["/api/_a2app/session", "/api/_a2app/invites", "/api/_a2app/users"].some(
      (p) => path === p || path.startsWith(`${p}/`),
    );
    if (accountPath) {
      if (!multiUser) return err(404, "not_multi_user", "This app has no accounts: its authMode is none.");
      return (await accountRoutes(req, path))!;
    }
    if (path === "/api/_a2app/approvals" || path.startsWith("/api/_a2app/approvals/")) {
      const limitedHere = rateGate(req, "ops");
      if (limitedHere) return limitedHere;
      const rest = path === "/api/_a2app/approvals" ? [] : path.slice("/api/_a2app/approvals/".length).split("/").map(decodeURIComponent);
      return handleApprovals(req, rest);
    }
    if (path === "/api/_a2app/context") {
      const authz = authorize(req, { scope: null, isWrite: false });
      if ("reply" in authz) return authz.reply;
      const c = binding.context ? await binding.context() : { view: null, selected: [] };
      return ok({ a2app: true, view: c.view, selected: c.selected });
    }
    if (path === "/api/_a2app/events") return handleEvents(req);
    if (path === "/api/_a2app/tasks" || path.startsWith("/api/_a2app/tasks/")) {
      const rest = path === "/api/_a2app/tasks" ? [] : path.slice("/api/_a2app/tasks/".length).split("/");
      return handleTasks(req, rest);
    }

    // Records: /api/collections/{entity}/records[/{id}]
    const rec = path.match(/^\/api\/collections\/([^/]+)\/records(?:\/([^/]+))?$/);
    if (rec) return handleRecords(req, decodeURIComponent(rec[1]!), rec[2] ? decodeURIComponent(rec[2]) : null);

    // Operations: /api/ops/{name}
    const op = path.match(/^\/api\/ops\/([^/]+)$/);
    if (op) {
      if (req.method !== "POST") return err(405, "usage", "Operations are POST-only.");
      return handleOperation(req, decodeURIComponent(op[1]!));
    }

    // A miss in the adapter's own namespaces is the adapter's to answer. The rest
    // of /api/ stays the host's: this is middleware, and a host may mount routes
    // of its own there.
    if (isAdapterNamespace(path)) return err(404, "not_found", UNKNOWN_ROUTE_MESSAGE);

    return null; // not an A2App path — the host app handles it
  }

  return {
    handle,
    identity: identityDoc,
    store,
    trigger(input) {
      if (!eventTypes.has(input.type) && eventTypes.size > 0) {
        throw new Error(`event type "${input.type}" is not declared`);
      }
      const ev = store.appendEvent(input.type, input.payload);
      let taskId: string | null = null;
      if (input.capability) {
        const task = store.enqueueTask({
          event: ev.id,
          capability: input.capability,
          payload: input.payload,
          principal: input.principal ?? null,
          // Dedup is keyed on the OCCURRENCE, not on the event record: the same
          // trigger firing twice must make one task (section 6.2). `ev.id` is
          // freshly minted per emit, so defaulting to it deduplicates nothing.
          // The occurrence is what the app asked for — its type, the capability
          // it requests, and its payload — canonicalized so two identical
          // triggers hash identically regardless of key order.
          dedupKey:
            input.dedupKey ??
            sha256Prefixed(
              // Who asked is part of the occurrence: the same request from two
              // people is two tasks, each run as the person who asked.
              canonicalize({
                type: input.type,
                capability: input.capability,
                payload: input.payload ?? null,
                ...(input.principal ? { principal: input.principal } : {}),
              }),
            ),
        });
        taskId = task.id;
      }
      return { eventId: ev.id, taskId };
    },
  };
}

export type { Binding, A2AppConfig, EntityDef, OperationDecl, Grant, CallContext } from "./types.js";
