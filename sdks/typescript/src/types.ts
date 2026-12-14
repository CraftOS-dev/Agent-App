/**
 * A2App protocol wire types (protocol 0.1).
 *
 * These mirror the normative JSON Schemas in `spec/v0_2/schema/*.json`. Where
 * these types and a schema disagree, the schema wins.
 */
import type { ProtocolType, Transport } from "@a2app/rules";

export const PROTOCOL_VERSION = "0.2";

/** Wire `protocol` values this client accepts. 0.2 added accounts and
 *  delegated credentials (spec/v0_2/auth.md) without changing what a 0.1 app
 *  serves, so a 0.1 app is still operated. Some adapters may still report "1.0";
 *  it is an alias of "0.1" during the transition window. */
export const ACCEPTED_PROTOCOLS = ["0.1", "0.2", "1.0"] as const;

/** `GET /.well-known/a2app.json` and `GET /api/_a2app`. */
export interface Identity {
  a2app: true;
  protocol: string;
  adapterVersion: string;
  app: { id: string; name?: string | null };
  schemaVersion: string;
  serverNow: string;
  serverTzOffsetMinutes: number;
  /** 0.2: "none" (one principal, `owner`) or "multi-user" (accounts). Absent
   *  on a 0.1 app. */
  authMode?: "none" | "multi-user";
  /** 0.2: the path of the app's account page (sign in, approve an agent). */
  accountUrl?: string;
  /** the app's transports in the order it asks agents to try them, without any
   *  it does not serve. Absent on an app that predates them (transports.md §3). */
  transports?: Transport[];
  /** the path of the app's MCP endpoint, when it serves one. Resolve it with
   *  `mcpEndpoint`, which refuses anything but a path on the app's own origin. */
  mcpUrl?: string;
  /** non-normative extension used by safe-evolve: "dev" | "live" */
  env?: string;
  /**
   * Non-normative extension: an opaque marker of the app's own CODE version.
   *
   * `schemaVersion` fingerprints the model, so it is blind to anything that does
   * not change entities or operations — a View edit, reworded copy, an
   * operation's description. `appVersion` moves for those. A client that must
   * know whether the app it loaded has been superseded compares BOTH; one that
   * only caches describe still keys on `schemaVersion` alone. Absent on apps
   * that do not publish it.
   */
  appVersion?: string;
}

/** A field as `describe` reports it — protocol types, not the backend's. */
export interface DescribeField {
  type: ProtocolType;
  required?: boolean;
  readOnly?: boolean;
  max?: number;
  values?: string[];
  /** target entity for ref / list<ref> */
  entity?: string;
  /** e.g. "YYYY-MM-DD" for a day-key field */
  format?: string;
  /** what a parameter is for, on the operation level */
  description?: string;
}

export interface OperationDecl {
  name: string;
  description?: string;
  destructive: boolean;
  readOnly?: boolean;
  idempotent?: boolean;
  /** the entity this operation acts on; absent = module-level */
  entity?: string;
  /** a destructive operation's preview: the read-only operation whose answer
   *  comes with its 428 (spec/v0_2/approvals.md §3) */
  preview?: string;
  /** typed parameters, in the same vocabulary as entity fields */
  params: Record<string, DescribeField>;
  /** why this caller cannot run it: it is outside the caller's grant */
  blocked?: string;
}

/* ------------------------------------------------- describe: the six levels */

/**
 * `GET /api/_a2app/describe[/{path}]` — one level of the navigational surface
 * (A2APP-SPEC 3). Discriminated by `level`; every level carries `next`, the
 * legal moves from where the caller landed.
 */
export type DescribeLevel =
  | DescribeRoot
  | DescribeModule
  | DescribeOperation
  | DescribeEntity
  | DescribeRecord
  | DescribeRelation
  | DescribeFind
  | DescribeManual;

/** How much of a module the calling credential can use: everything in it, some
 *  of what changes it, nothing that changes it, or nothing. */
export type ModuleAccess = "full" | "partial" | "read-only" | "none";

/** The app's home screen: O(modules), never O(entities). */
export interface DescribeRoot {
  level: "root";
  app: { id: string; name?: string | null };
  modules: {
    name: string;
    summary?: string;
    entities: number;
    operations: number;
    access: ModuleAccess;
  }[];
  conventions: Record<string, unknown>;
  /** modules left off to fit the budget; always reported, never silent */
  truncated?: number;
  next: string[];
}

/** A module's contents: its entities by name, its operations as the line that
 *  calls each. */
export interface DescribeModule {
  level: "module";
  path: string;
  summary?: string;
  entities: { name: string; summary?: string }[];
  operations: {
    name: string;
    summary?: string;
    destructive: boolean;
    readOnly?: boolean;
    /** the parameters as a caller writes them: `--a <type> [--b <x|y>]` (absent on `?all=true`) */
    signature?: string;
    /** why this caller cannot run it: it is outside the caller's grant */
    blocked?: string;
  }[];
  /** entries omitted to fit the budget; always reported, never silent */
  truncated?: number;
  next: string[];
}

/** One operation in full: what it does, and every parameter with its meaning. */
export interface DescribeOperation {
  level: "operation";
  path: string;
  name: string;
  description?: string;
  destructive: boolean;
  readOnly?: boolean;
  idempotent?: boolean;
  entity?: string;
  appliesWhen?: unknown;
  preview?: string;
  params: Record<string, DescribeField>;
  signature: string;
  blocked?: string;
  next: string[];
}

/** The app's manual, its `AGENT_APP.md`: read once, before walking. */
export interface DescribeManual {
  level: "manual";
  app: { id: string; name?: string | null };
  chars: number;
  /** null: the app has no manual */
  text: string | null;
  /** characters left off a manual longer than its budget; `?all=true` returns them */
  truncated?: number;
  next: string[];
}

/** The first level carrying schemas — for one entity. */
export interface DescribeEntity {
  level: "entity";
  path: string;
  label: string | null;
  records: string;
  auth?: boolean;
  fields: Record<string, DescribeField>;
  operations: OperationDecl[];
  next: string[];
}

/** One record, and which operations its current state allows. */
export interface DescribeRecord {
  level: "record";
  path: string;
  id: string;
  label: string | null;
  operations: {
    name: string;
    available: boolean;
    destructive?: boolean;
    /** why, when `available` is false — derived from the record, never composed */
    blocked?: string;
    /** the parameter that takes this record, when the operation names one
     *  unambiguously; absent when the caller must pass the target explicitly */
    targetParam?: string;
  }[];
  relations?: { name: string; entity: string; count?: number }[];
  next: string[];
}

/** A record's sub-resource. */
export interface DescribeRelation {
  level: "relation";
  path: string;
  entity: string;
  items: { id: string; label?: string | null }[];
  truncated?: number;
  next: string[];
}

/** Name search across the app, returning locations only. */
export interface DescribeFind {
  level: "find";
  term: string;
  matches: { path: string; level?: "module" | "entity"; operation?: string }[];
  truncated?: number;
  next: string[];
}

/** A single guard rejection. */
export interface Violation {
  code: string;
  field: string;
  expected?: string;
  got?: unknown;
}

/** The error envelope on any rejection. */
export interface ErrorEnvelope {
  a2app: true;
  ok: false;
  code: string;
  field?: string;
  expected?: string;
  got?: unknown;
  required?: string;
  id?: string;
  message: string;
  violations?: Violation[];
}

/** `GET /api/_a2app/whoami`. */
export interface Whoami {
  a2app: true;
  credentialId: string;
  agentName?: string | null;
  /** who the caller acts for: `owner`, or an account id on a multi-user app */
  principal: string;
  /** 0.2: the principal's display name */
  principalName?: string | null;
  /** 0.2: the principal's role; an owner sees every record */
  role?: "owner" | "member";
  /** 0.2: when the presented credential stops working (null: never / none) */
  expiresAt?: string | null;
  /** effective scopes: the grant intersected with what the principal may do now;
   *  `["*"]` when that is everything the app declares */
  scopes: string[];
}

/** `GET /api/_a2app/context`. */
export interface Context {
  a2app: true;
  view: string | null;
  selected: { entity: string; id: string }[];
}

/** Event envelope. */
export interface A2AppEvent {
  id: string;
  app: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type TaskStatus =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "failed"
  | "canceled";

/** Task object. */
export interface Task {
  id: string;
  app: string;
  event?: string | null;
  status: TaskStatus;
  /** `principal`: who queued the work, whom its run acts as (null: the app itself, run as owner) */
  request: { capability: string; payload?: Record<string, unknown>; principal?: string | null };
  claim?: { credentialId: string; principal: string; claimedAt: string } | null;
  progress?: { step?: string | null; percent?: number | null };
  result?: Record<string, unknown> | null;
  reason?: string | null;
  createdAt: string;
  updatedAt: string;
  pollAfterMs?: number;
}

/** CLI/transport exit-code contract. */
export const EXIT = {
  OK: 0,
  REJECTED: 1,
  USAGE: 2,
  UNREACHABLE: 3,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];
