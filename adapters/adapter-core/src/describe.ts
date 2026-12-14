/**
 * Navigational describe (A2APP-SPEC 3): the app's self-description, answered one
 * level at a time.
 *
 * Six levels — root, module, entity, record, relation, find — each generated
 * from the live model on every request, each carrying the legal moves from
 * where it landed, and each bounded by the per-response budget. Nothing here
 * caches, and no level is hand-written; a level that disagreed with another
 * would be a drift bug of exactly the kind describe exists to prevent.
 *
 * Two rules shape the whole file:
 *
 * - **Detail is deferred, existence is not.** A level always says what is here;
 *   it withholds only the detail of things the caller has not opened. Names are
 *   cheap (a dozen characters), schemas are not (hundreds), and that asymmetry
 *   is the entire reason this scales where one flat document does not.
 * - **Nothing is omitted silently.** Where a list is trimmed to fit the budget,
 *   the response reports how many entries it dropped. A silent truncation is
 *   indistinguishable from a complete answer, which is worse than being long.
 */
import {
  DESCRIBE_BUDGET_CHARS,
  MANUAL_BUDGET_CHARS,
  MANUAL_PATH,
  evaluatePredicate,
  explainPredicate,
  indexFields,
  labelFieldOf,
  predicateFields,
  previewProblems,
  signatureOf,
  type NormalizedField,
} from "@a2app/rules";
import type { Binding, EntityDef, ModuleDecl, OperationDecl, StoredRecord } from "./types.js";

/* ------------------------------------------------------------------ access */

/**
 * What the calling credential may do. Resolved by the served surface from the
 * caller's grant, so a level can render access without re-deriving the scope
 * model — and so the root screen can tell an agent where it may not go before
 * it spends turns collecting refusals.
 */
export interface Access {
  canRead(entity: string): boolean;
  canWrite(entity: string): boolean;
  canRun(operation: string): boolean;
}

/** Unrestricted access, for callers the scope model exempts (the app's own UI,
 *  and anonymous reads on a single-user app). */
export const FULL_ACCESS: Access = {
  canRead: () => true,
  canWrite: () => true,
  canRun: () => true,
};

/** No access at all — an uncredentialled caller on a multi-user app. The root
 *  level still names every module, so such a caller learns the app's shape and
 *  that it needs a credential, rather than seeing an app that looks empty. */
export const NO_ACCESS: Access = {
  canRead: () => false,
  canWrite: () => false,
  canRun: () => false,
};

/* -------------------------------------------------------------------- deps */

export interface DescribeDeps {
  binding: Binding;
  operations: readonly OperationDecl[];
  modules: readonly ModuleDecl[];
  conventions(): Record<string, unknown>;
  /** The app's manual (its `AGENT_APP.md`), or null when it has none. */
  manual?(): string | null;
}

/** Every level carries this. */
type Level = Record<string, unknown> & { level: string; next: string[] };

/* ----------------------------------------------------------------- budget */

/** Serialized size of a level, in the same units the budget is stated in. */
export function levelSize(level: unknown): number {
  return JSON.stringify(level).length;
}

/**
 * Trim a list until the level fits, reporting what was dropped.
 *
 * Entries are dropped from the end so the order an app declared — which is
 * editorial, the most-used first — decides what survives. Binary search rather
 * than one-at-a-time because a large module would otherwise re-serialize
 * hundreds of times per request.
 */
function fitList<T>(
  build: (items: T[], truncated: number) => Level,
  items: readonly T[],
  budget: number,
): Level {
  const whole = build([...items], 0);
  if (levelSize(whole) <= budget) return whole;

  // Largest prefix that fits. `lo` is always known-good (the empty list plus a
  // truncation count is the floor, and it is tiny).
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (levelSize(build(items.slice(0, mid), items.length - mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return build(items.slice(0, lo), items.length - lo);
}

/* ------------------------------------------------------------------ fields */

/** One field as the wire publishes it. Write-only fields never reach here. */
function fieldDoc(f: NormalizedField): Record<string, unknown> {
  const field: Record<string, unknown> = { type: f.type };
  if (f.required) field.required = true;
  if (f.readOnly) field.readOnly = true;
  if (f.max !== undefined) field.max = f.max;
  if (f.values) field.values = f.values;
  if (f.entity) field.entity = f.entity;
  if (f.dayKey) field.format = "YYYY-MM-DD";
  return field;
}

/** The fields an entity advertises: everything except write-only.
 *
 *  This is load-bearing beyond describe. A client treats a field absent from
 *  describe as write-only and exempts it from the read-back check, so anything
 *  dropped here quietly disables that backstop. Only `writeOnly` may be dropped,
 *  and only because it is genuinely never readable. */
function readableFields(def: EntityDef): NormalizedField[] {
  return def.fields.filter((f) => !f.writeOnly);
}

/* -------------------------------------------------------------- operations */

function operationDoc(o: OperationDecl): Record<string, unknown> {
  const decl: Record<string, unknown> = { name: o.name, destructive: o.destructive, params: o.params };
  if (o.description) decl.description = o.description;
  if (o.readOnly) decl.readOnly = true;
  if (o.idempotent) decl.idempotent = true;
  if (o.entity) decl.entity = o.entity;
  if (o.preview) decl.preview = o.preview;
  return decl;
}

/**
 * Why this caller cannot run an operation it can see, or null when it can.
 *
 * An operation outside the caller's grant stays on its screen with this reason,
 * as a blocked operation does on a record: an agent that cannot see why it may
 * not run something retries it or invents a worse route, and a hidden operation
 * is indistinguishable from one the app does not have.
 */
export function notInGrant(o: OperationDecl, access: Access): string | null {
  return access.canRun(o.name) ? null : `not in your grant (op:${o.name}): ask the person for it`;
}

/** Operations attached to one entity, every one, in declaration order. */
function entityOperations(deps: DescribeDeps, entity: string): OperationDecl[] {
  return deps.operations.filter((o) => o.entity === entity);
}

/** Operations that belong to a module but no entity — the module's own screen. */
function moduleOperations(deps: DescribeDeps, module: string): OperationDecl[] {
  return deps.operations.filter((o) => o.module === module && o.entity === undefined);
}

/* ----------------------------------------------------------------- indexes */

/** Entities of one module, in declaration order. */
function entitiesOfModule(entities: Record<string, EntityDef>, module: string): [string, EntityDef][] {
  return Object.entries(entities).filter(([, def]) => def.module === module);
}

/**
 * How much of a module the caller can use. An agent plans on this word, so two
 * of them are kept to the letter: `full` is everything in the module, and
 * `read-only` is nothing that changes anything. What lies between is `partial`,
 * and whoami's scopes say which part. An ops-only module (an adopted foreign app
 * has no entities at all) is judged by its operations alone.
 */
function moduleAccess(entities: string[], ops: OperationDecl[], access: Access): "full" | "partial" | "read-only" | "none" {
  const readable = entities.filter((name) => access.canRead(name)).length;
  const writable = entities.filter((name) => access.canWrite(name)).length;
  const runnable = ops.filter((o) => access.canRun(o.name));
  if (readable === 0 && runnable.length === 0) return "none";
  if (readable === entities.length && writable === entities.length && runnable.length === ops.length) return "full";
  return writable === 0 && runnable.every((o) => o.readOnly === true) ? "read-only" : "partial";
}

/* -------------------------------------------------------------------- root */

/**
 * The app's home screen: what modules exist, how big each is, and whether the
 * caller can reach it.
 *
 * O(modules), never O(entities) — that is what makes the cost of arriving at an
 * app independent of the app's size. A module the caller cannot reach is still
 * named: its existence is not a secret, only its contents, and hiding it would
 * leave an agent unable to explain why it cannot do what it was asked.
 */
export function buildRoot(
  deps: DescribeDeps,
  access: Access,
  opts: { all?: boolean; budget?: number } = {},
): Level {
  const budget = opts.budget ?? DESCRIBE_BUDGET_CHARS;
  const entities = deps.binding.entities();
  const modules = deps.modules.map((m) => {
    const owned = entitiesOfModule(entities, m.name);
    const ops = deps.operations.filter((o) => o.module === m.name);
    const row: Record<string, unknown> = {
      name: m.name,
      entities: owned.length,
      operations: ops.length,
      access: moduleAccess(owned.map(([name]) => name), ops, access),
    };
    if (m.summary) row.summary = m.summary;
    return row;
  });

  // The manual comes first: read once, it answers what a walk would take many
  // screens to piece together.
  const first = deps.manual?.() ? [`describe/${MANUAL_PATH}`] : [];
  const build = (rows: Record<string, unknown>[], truncated: number, summaries: boolean): Level => {
    const level: Level = {
      level: "root",
      app: { id: deps.binding.appId, name: deps.binding.appName },
      modules: summaries ? rows : rows.map(({ summary, ...rest }) => (void summary, rest)),
      conventions: deps.conventions(),
      next: truncated > 0 ? [...first, ...ROOT_NEXT, "describe?all=true"] : [...first, ...ROOT_NEXT],
    };
    if (truncated > 0) level.truncated = truncated;
    return level;
  };

  if (opts.all === true) return build(modules, 0, true);

  const whole = build(modules, 0, true);
  if (levelSize(whole) <= budget) return whole;

  // Shed DETAIL before shedding EXISTENCE. A module's one-line summary is prose;
  // its name, counts, and access are what make it reachable and plannable. An app
  // wide enough to overflow its own root is exactly the app where knowing that a
  // module exists matters most, so the summaries go first and every module stays
  // named. Only if the bare names still do not fit are rows dropped — and then
  // the count is reported and `?all=true` returns them, because a root that
  // silently omitted a branch would leave a whole part of the app unreachable
  // with nothing to indicate it was there.
  const withoutSummaries = build(modules, 0, false);
  if (levelSize(withoutSummaries) <= budget) return withoutSummaries;

  return fitList((rows, truncated) => build(rows, truncated, false), modules, budget);
}

const ROOT_NEXT = ["describe/{module}", "describe?find={term}"];

/* ------------------------------------------------------------------ module */

/**
 * A module's contents: its entities by name and summary, and its operations as
 * the line that calls each (A2APP-SPEC 3.2).
 *
 * An operation's parameters are what an agent needs to call it, and a module is
 * where a module-level operation is found, so its signature is shown here: an
 * agent reads a module once and can call anything on it. Detail goes before
 * existence when the screen would overflow: operation summaries, then every
 * summary, then trailing operations and entities, counted in `truncated`.
 */
export function buildModule(
  deps: DescribeDeps,
  module: ModuleDecl,
  access: Access,
  opts: { all?: boolean; budget?: number } = {},
): Level {
  const budget = opts.budget ?? DESCRIBE_BUDGET_CHARS;
  const entities = deps.binding.entities();
  const owned = entitiesOfModule(entities, module.name)
    .filter(([name]) => access.canRead(name))
    .map(([name, def]) => {
      const row: Record<string, unknown> = { name };
      if (def.summary) row.summary = def.summary;
      return row;
    });
  const declared = moduleOperations(deps, module.name);
  const ops = declared.map((o) => {
    const row: Record<string, unknown> = { name: o.name };
    if (o.description) row.summary = o.description;
    row.destructive = o.destructive;
    if (o.readOnly) row.readOnly = true;
    row.signature = signatureOf(o.params);
    const blocked = notInGrant(o, access);
    if (blocked !== null) row.blocked = blocked;
    return row;
  });

  const next = [
    ...(owned.length > 0 ? [`describe/${module.name}/{entity}`] : []),
    // Each operation's own row is the line that calls it; the move here is to
    // open one in full.
    ...(ops.length > 0 ? [`describe/${module.name}/{operation}`] : []),
  ];

  const build = (entityRows: Record<string, unknown>[], opRows: Record<string, unknown>[], truncated: number): Level => {
    const level: Level = {
      level: "module",
      path: module.name,
      entities: entityRows,
      operations: opRows,
      next: truncated > 0 ? [...next, `describe/${module.name}?all=true`] : next,
    };
    if (module.summary) level.summary = module.summary;
    if (truncated > 0) level.truncated = truncated;
    return level;
  };

  // `?all=true` returns every name, without signatures or summaries: the escape
  // hatch that keeps a cut honest, bounded by being names only.
  if (opts.all) {
    return build(
      owned.map(({ name }) => ({ name })),
      ops.map(({ name, destructive }) => ({ name, destructive })),
      0,
    );
  }

  const fits = (level: Level): boolean => levelSize(level) <= budget;
  const whole = build(owned, ops, 0);
  if (fits(whole)) return whole;
  const bare = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
    rows.map(({ summary, ...rest }) => (void summary, rest));
  const opsBare = bare(ops);
  const withoutOpSummaries = build(owned, opsBare, 0);
  if (fits(withoutOpSummaries)) return withoutOpSummaries;
  const entitiesBare = bare(owned);
  if (fits(build(entitiesBare, opsBare, 0))) return build(entitiesBare, opsBare, 0);
  // Still too wide: drop trailing operations, then trailing entities. The order
  // the app declared decides what stays.
  const withEveryEntity = fitList((kept, cut) => build(entitiesBare, kept, cut), opsBare, budget);
  if (fits(withEveryEntity) && (withEveryEntity.operations as unknown[]).length > 0) return withEveryEntity;
  return fitList((kept, cut) => build(kept, [], cut + opsBare.length), entitiesBare, budget);
}

/**
 * One operation in full (A2APP-SPEC 3.3): what it does, and each parameter with
 * its description, values and target. Reached at `describe/{module}/{operation}`
 * and by `--help` after an operation, so the meaning of an argument is one call
 * from the line that names it.
 */
export function buildOperation(
  deps: DescribeDeps,
  module: string,
  o: OperationDecl,
  access: Access,
  budget = DESCRIBE_BUDGET_CHARS,
): Level {
  // Where it runs: an entity's operation at one of its records, a module's at
  // the module. The parameters are on this screen, in `signature`.
  const call = o.entity ? `describe/${module}/${o.entity}/{id}` : `${module} ${o.name}`;
  const build = (params: Record<string, unknown>, description: string | undefined): Level => {
    // `next` is set last, so it reads last.
    const level = { level: "operation", path: `${module}/${o.name}`, name: o.name } as Record<string, unknown> as Level;
    if (description) level.description = description;
    level.destructive = o.destructive;
    if (o.readOnly) level.readOnly = true;
    if (o.idempotent) level.idempotent = true;
    if (o.entity) level.entity = o.entity;
    if (o.appliesWhen) level.appliesWhen = o.appliesWhen;
    if (o.preview) level.preview = o.preview;
    level.params = params;
    level.signature = signatureOf(o.params);
    const blocked = notInGrant(o, access);
    if (blocked !== null) level.blocked = blocked;
    level.next = [call, `describe/${module}`];
    return level;
  };
  const whole = build((o.params ?? {}) as Record<string, unknown>, o.description);
  if (levelSize(whole) <= budget) return whole;
  // Too long: parameter descriptions go first, then the operation's own words
  // are cut to what fits. Types, values and targets always stay.
  const bareParams = Object.fromEntries(
    Object.entries(o.params ?? {}).map(([name, p]) => {
      const { description, ...rest } = p as Record<string, unknown>;
      void description;
      return [name, rest];
    }),
  );
  const shorter = build(bareParams, o.description);
  if (levelSize(shorter) <= budget || !o.description) return shorter;
  const room = Math.max(0, o.description.length - (levelSize(shorter) - budget) - 1);
  return build(bareParams, `${o.description.slice(0, room)}…`);
}

/**
 * The app's manual (A2APP-SPEC 3.7): its `AGENT_APP.md`. It is read once, at the
 * start, in place of the walk it saves, so it has its own budget,
 * {@link MANUAL_BUDGET_CHARS}, which the gate holds every app to. A manual
 * written before that budget is cut at the last section heading that fits, the
 * rest counted in `truncated` (characters) and returned by `?all=true`, as on
 * every other level: an agent reads what fits, and knows there is more.
 */
export function buildManual(deps: DescribeDeps, opts: { all?: boolean } = {}): Level {
  const whole = deps.manual?.() ?? null;
  let text = whole;
  let truncated = 0;
  if (whole !== null && opts.all !== true && whole.length > MANUAL_BUDGET_CHARS) {
    const head = whole.slice(0, MANUAL_BUDGET_CHARS);
    const section = head.lastIndexOf("\n## ");
    text = (section > 0 ? head.slice(0, section) : head).trimEnd();
    truncated = whole.length - text.length;
  }
  const level: Level = {
    level: "manual",
    app: { id: deps.binding.appId, name: deps.binding.appName },
    chars: whole === null ? 0 : whole.length,
    text,
    next: truncated > 0 ? [`describe/${MANUAL_PATH}?all=true`, "describe"] : ["describe"],
  };
  if (truncated > 0) level.truncated = truncated;
  return level;
}

/* ------------------------------------------------------------------ entity */

/** The first level carrying schemas — and it carries them for one entity. */
export function buildEntity(
  deps: DescribeDeps,
  module: string,
  entity: string,
  def: EntityDef,
  access: Access,
  opts: { all?: boolean; budget?: number } = {},
): Level {
  const budget = opts.budget ?? DESCRIBE_BUDGET_CHARS;
  const fields: Record<string, unknown> = {};
  for (const f of readableFields(def)) fields[f.name] = fieldDoc(f);

  const path = `${module}/${entity}`;
  const next = [`describe/${path}/{id}`, `data ${entity} list`];
  const ops = entityOperations(deps, entity).map((o) => {
    const row = operationDoc(o);
    const blocked = notInGrant(o, access);
    if (blocked !== null) row.blocked = blocked;
    return row;
  });

  const build = (operations: Record<string, unknown>[], truncated: number): Level => {
    const level: Level = {
      level: "entity",
      path,
      label: labelFieldOf(def.fields),
      records: `/api/collections/${entity}/records`,
      fields,
      operations,
      next: truncated > 0 ? [...next, `describe/${path}?all=true`] : next,
    };
    if (def.auth) level.auth = true;
    if (def.ownedBy) level.ownedBy = def.ownedBy;
    if (truncated > 0) level.truncated = truncated;
    return level;
  };

  // FIELDS ARE NEVER TRIMMED. A client treats a field absent from describe as
  // write-only and exempts it from the read-back check, so dropping one here
  // would silently disable the write-completeness backstop rather than fail
  // loudly. Operations can be trimmed — they are also reachable from the module
  // screen and from search, and the count is always reported.
  if (opts.all === true) return build(ops, 0);
  return fitList(build, ops, budget);
}

/* ------------------------------------------------------------------ record */

/**
 * The parameter that takes THIS record, when the operation names one
 * unambiguously: exactly one required `ref` pointing at this entity.
 *
 * The record screen invites the caller to invoke an operation at the record's
 * own path, so the path already carries the id — but the wire call is just
 * `{operation, args}` and cannot see the path. Naming the parameter here is
 * what lets a client fill it in without a second describe, and without any
 * client guessing a convention. Two candidate parameters (a `move` taking
 * `from` and `to`, say) means the record is genuinely ambiguous, so nothing is
 * named and the caller passes it explicitly — the framework never guesses which
 * record an operation meant.
 */
export function targetParamOf(op: OperationDecl, entity: string): string | null {
  const candidates = Object.entries(op.params ?? {})
    .filter(([, p]) => p.type === "ref" && p.entity === entity && p.required === true)
    .map(([name]) => name);
  return candidates.length === 1 ? candidates[0]! : null;
}

/**
 * Why an operation does not apply to this record now, or null when it does. The
 * record screen says it, and the operation's own route holds a call to it: one
 * answer, whichever transport asked.
 */
function blockedReason(op: OperationDecl, index: ReturnType<typeof indexFields>, record: StoredRecord): string | null {
  if (!op.appliesWhen || evaluatePredicate(op.appliesWhen, record, index)) return null;
  return explainPredicate(op.appliesWhen, record, index);
}

/** The same, for a caller that has the entity and not its index. */
export function operationBlocked(op: OperationDecl, def: EntityDef, record: StoredRecord): string | null {
  return op.appliesWhen ? blockedReason(op, indexFields(readableFields(def)), record) : null;
}

/**
 * One record, and the operations available *given its current state*.
 *
 * A blocked operation is shown with the reason it is blocked, never hidden: an
 * agent that cannot see why an action is unavailable will retry it, or invent a
 * worse route to the same goal, and a hidden action is indistinguishable from
 * one that does not exist. The reason is derived from the declared predicate and
 * the stored values — deterministic, and identical on every stack.
 *
 * Field VALUES are never echoed here beyond the record's label. This level
 * answers "what can I do to this record", and the data API answers "what is in
 * it"; keeping that line means describe cannot become a second, unguarded read
 * path around the scope model.
 */
export function buildRecord(
  deps: DescribeDeps,
  module: string,
  entity: string,
  def: EntityDef,
  record: StoredRecord,
  access: Access,
): Level {
  const fields = readableFields(def);
  const index = indexFields(fields);
  const labelField = labelFieldOf(def.fields);
  const labelValue = labelField === null ? null : record[labelField];

  const operations = entityOperations(deps, entity).map((o) => {
    const row: Record<string, unknown> = { name: o.name, available: true };
    if (o.destructive) row.destructive = true;
    const target = targetParamOf(o, entity);
    if (target !== null) row.targetParam = target;
    const blocked = notInGrant(o, access) ?? blockedReason(o, index, record);
    if (blocked !== null) {
      row.available = false;
      row.blocked = blocked;
    }
    return row;
  });

  // Sub-resources are the record's own `list<ref>` fields: a forward relation is
  // derivable from the type vocabulary alone, with no query grammar and no extra
  // read. A reverse relation would need a filtered scan of every other entity,
  // which the protocol deliberately does not standardise (the filter grammar is
  // the backend's own).
  const relations = fields
    .filter((f) => f.type === "list<ref>" && f.entity !== undefined)
    .map((f) => {
      const value = record[f.name];
      const row: Record<string, unknown> = { name: f.name, entity: f.entity };
      if (Array.isArray(value)) row.count = value.length;
      return row;
    });

  const path = `${module}/${entity}/${record.id}`;
  // An id in a move is one segment and one word, whatever it holds.
  const id = encodeURIComponent(record.id);
  const at = `${module}/${entity}/${id}`;
  const invocable = operations.filter((o) => o.available === true);
  return {
    level: "record",
    path,
    id: record.id,
    // A non-string label (a number, say) is stringified so the screen can show
    // it. Absence is NOT: `null` and `undefined` both mean "this entity has no
    // label field", and String() would turn that into the literal text "null",
    // rendering a record that appears to be named null. The Python and
    // PocketBase ports already drew this line here; this is the outlier being
    // brought back to them, so all three stacks label a record identically.
    label:
      typeof labelValue === "string"
        ? labelValue
        : labelValue === null || labelValue === undefined
          ? null
          : String(labelValue),
    operations,
    ...(relations.length > 0 ? { relations } : {}),
    next: [
      ...relations.map((r) => `describe/${at}/${String(r.name)}`),
      ...invocable.map((o) => `${at} ${String(o.name)}`),
      `data ${entity} get ${id}`,
    ],
  };
}

/* ---------------------------------------------------------------- relation */

/** A record's sub-resource: the referenced rows, by id and label. */
export function buildRelation(
  module: string,
  entity: string,
  recordId: string,
  relation: string,
  target: string,
  rows: readonly { id: string; label: string | null }[],
  budget = DESCRIBE_BUDGET_CHARS,
): Level {
  const path = `${module}/${entity}/${recordId}/${relation}`;
  const build = (items: { id: string; label: string | null }[], truncated: number): Level => {
    const level: Level = {
      level: "relation",
      path,
      entity: target,
      items,
      next: [`data ${target} get {id}`, `describe/${module}/${entity}/${encodeURIComponent(recordId)}`],
    };
    if (truncated > 0) level.truncated = truncated;
    return level;
  };
  return fitList(build, rows, budget);
}

/* -------------------------------------------------------------------- find */

/**
 * Name search across every level, returning locations only.
 *
 * Required, not a convenience. Without it the walk is a linked list: an agent
 * that guesses the wrong branch has to climb back out, and that backtrack costs
 * more than the flat document this replaces. Search restores random access
 * without restoring the cost, because it returns paths and never schemas.
 */
export function buildFind(
  deps: DescribeDeps,
  term: string,
  access: Access,
  budget = DESCRIBE_BUDGET_CHARS,
): Level {
  const needle = term.toLowerCase();
  const entities = deps.binding.entities();
  const matches: Record<string, unknown>[] = [];

  for (const m of deps.modules) {
    if (m.name.toLowerCase().includes(needle)) matches.push({ path: m.name, level: "module" });
  }
  for (const [name, def] of Object.entries(entities)) {
    if (!access.canRead(name)) continue;
    if (name.toLowerCase().includes(needle)) matches.push({ path: `${def.module}/${name}`, level: "entity" });
  }
  for (const o of deps.operations) {
    if (!access.canRun(o.name) || !o.name.toLowerCase().includes(needle)) continue;
    matches.push({
      path: o.entity ? `${o.module}/${o.entity}` : o.module,
      operation: o.name,
    });
  }

  const build = (items: Record<string, unknown>[], truncated: number): Level => {
    const level: Level = {
      level: "find",
      term,
      matches: items,
      next: ["describe/{path}"],
    };
    if (truncated > 0) level.truncated = truncated;
    return level;
  };
  return fitList(build, matches, budget);
}

/* ------------------------------------------------------------- model check */

/**
 * Everything wrong with an app's module/operation declarations, one message per
 * problem. Empty means the app part is internally consistent.
 *
 * Run at adapter construction so a malformed model fails at boot rather than at
 * a request, and reused verbatim by the build gate — one implementation, so the
 * gate can never pass a model the adapter would refuse.
 */
export function modelProblems(deps: DescribeDeps): string[] {
  const problems: string[] = [];
  const declared = new Set(deps.modules.map((m) => m.name));
  const entities = deps.binding.entities();

  if (deps.modules.length === 0) {
    problems.push("no modules declared: every entity and operation belongs to one, and the root screen lists them");
  }
  const seen = new Set<string>();
  for (const m of deps.modules) {
    if (seen.has(m.name)) problems.push(`duplicate module "${m.name}"`);
    if (m.name === MANUAL_PATH) problems.push(`a module may not be named "${MANUAL_PATH}": describe/${MANUAL_PATH} is the app's manual`);
    seen.add(m.name);
  }

  for (const [name, def] of Object.entries(entities)) {
    if (!def.module) problems.push(`entity "${name}" declares no module`);
    else if (!declared.has(def.module)) problems.push(`entity "${name}" names undeclared module "${def.module}"`);
    if (def.ownedBy !== undefined) {
      // The adapter writes the owner and the guard keeps clients from doing so,
      // which only holds for a declared, read-only string field.
      const owner = def.fields.find((f) => f.name === def.ownedBy);
      if (!owner) problems.push(`entity "${name}" is ownedBy "${def.ownedBy}", which is not one of its fields`);
      else if (owner.type !== "string" || owner.readOnly !== true) {
        problems.push(`entity "${name}" is ownedBy "${def.ownedBy}", which must be a readOnly string field`);
      }
    }
  }

  for (const o of deps.operations) {
    if (!o.module) problems.push(`operation "${o.name}" declares no module`);
    else if (!declared.has(o.module)) problems.push(`operation "${o.name}" names undeclared module "${o.module}"`);

    if (o.params === undefined || o.params === null || typeof o.params !== "object") {
      problems.push(`operation "${o.name}" declares no typed params (declare {} if it takes none)`);
    }
    if (o.entity !== undefined) {
      const def = entities[o.entity];
      if (!def) {
        problems.push(`operation "${o.name}" acts on unknown entity "${o.entity}"`);
      } else {
        if (def.module !== o.module) {
          problems.push(
            `operation "${o.name}" is in module "${o.module}" but acts on entity "${o.entity}" in module "${def.module}"`,
          );
        }
        if (o.appliesWhen) {
          const names = new Set(def.fields.map((f) => f.name));
          for (const referenced of predicateFields(o.appliesWhen)) {
            if (!names.has(referenced)) {
              problems.push(`operation "${o.name}" appliesWhen reads "${referenced}", not a field of "${o.entity}"`);
            }
          }
        }
      }
    } else if (o.appliesWhen) {
      problems.push(`operation "${o.name}" declares appliesWhen but no entity: there is no record to evaluate it against`);
    }
  }
  problems.push(...previewProblems(deps.operations).map((p) => `operation ${p}`));
  return problems;
}
