/// <reference path="../pb_data/types.d.ts" />
/**
 * A2App adapter implementation (SYSTEM-OWNED — hash-locked in the ownership canon).
 *
 * PocketBase runs every hook handler in an ISOLATED runtime: a handler like
 * `(e) => a2appDescribe(e)` throws `ReferenceError: a2appDescribe is not defined`,
 * because the serialized handler cannot see functions declared at hook-file scope.
 * So `_a2app.pb.js` keeps each handler a self-contained one-liner that `require()`s
 * THIS module and calls into it, and all real logic lives here. A required module
 * is evaluated normally (not serialized), so its functions may freely call one
 * another. The PocketBase globals ($app, $os, ApiError, __hooks) and require() are
 * all available here because this module is first loaded from inside a handler.
 *
 * Runtime: PocketBase JSVM (Goja) on the 0.39 line (pb-serve.mjs pins the binary
 * to v0.39.7): record hooks `onRecordCreateRequest`/`onRecordUpdateRequest` with
 * `e.next()`, DAO on `$app`, `collection.fields` (a FieldsList — iterate via
 * `fieldNames()`/`asMap()`, type via `field.type()`), request body via
 * `e.requestInfo().body`, routes via a RequestEvent `e` (`e.json`,
 * `e.request.pathValue`). `node --check` validates syntax in the gate; this file
 * only executes inside `pocketbase serve`.
 */

const A2APP = {
  ADAPTER_VERSION: "0.1.0",
  PROTOCOL_VERSION: "0.2",
};

/* --------------------------------------------------------------- identity */

function identity(e) {
  const doc = identityDoc();
  // Answering with an invented id would defeat the "verify the id before
  // writing" contract more subtly than an error does.
  if (doc === null) return e.json(500, { error: "manifest.json is unreadable or has no id — the app part is broken" });
  return e.json(200, doc);
}

/** The identity document, or null when the manifest does not say who this is. */
function identityDoc() {
  const rules = require(`${__hooks}/_a2app_rules.js`);

  // Map the live PocketBase collections onto protocol-typed fields. Reading the
  // live schema is why describe/schemaVersion can never drift.
  //
  // The module each collection belongs to comes from `manifest.modules[].entities`
  // (PocketBase collections cannot carry one), and it is part of the fingerprint:
  // moving an entity between modules changes what describe publishes, so a client
  // caching against schemaVersion has to be told.
  // The app's identity comes from manifest.json — NEVER from PocketBase's
  // settings.meta.appName. A fresh database answers "Acme" (PocketBase's
  // default) there, so an id derived from it breaks every identity check the
  // framework relies on (stop's pid-reuse guard, serve idempotency, dev-route
  // verification) on exactly the boots where the check matters most. `app.id`
  // must be stable across ports, URLs and database rebuilds; the manifest is
  // the one place that holds it.
  let manifest;
  try {
    manifest = JSON.parse(toString($os.readFile(`${__hooks}/../../manifest.json`)));
  } catch (_e) {
    manifest = null;
  }
  if (manifest === null || typeof manifest.id !== "string" || manifest.id === "") return null;

  const entityModule = {};
  const mods = manifest.modules || [];
  for (let i = 0; i < mods.length; i++) {
    const owned = mods[i].entities || [];
    for (let j = 0; j < owned.length; j++) entityModule[owned[j]] = mods[i].name;
  }

  const entities = {};
  const readOnly = readOnlyDeclared();
  const collections = $app.findAllCollections("base");
  for (let i = 0; i < collections.length; i++) {
    const col = collections[i];
    if (col.name.indexOf("_") === 0) continue; // skip system collections
    entities[col.name] = { fields: rules.markReadOnly(mapFields(col), readOnly[col.name]), module: entityModule[col.name] };
  }

  const doc = {
    a2app: true,
    protocol: A2APP.PROTOCOL_VERSION,
    adapterVersion: A2APP.ADAPTER_VERSION,
    app: { id: manifest.id, name: manifest.name || null },
    schemaVersion: rules.schemaVersion(entities, readDeclaredOperations()),
    serverNow: new Date().toISOString(),
    serverTzOffsetMinutes: 0,
    authMode: manifest.authMode === "multi-user" ? "multi-user" : "none",
    accountUrl: rules.AUTH.ACCOUNT_URL,
  };
  // Where people sign in, when it is not on the account page: that page reads
  // their sign-in from the browser, under the key the app's own pages keep it in.
  const kept = keptAccounts();
  if (kept !== null) doc.accounts = { collection: kept.collection, signInUrl: kept.signInUrl, tokenKey: kept.tokenKey };
  const transports = servedTransports(manifest);
  if (transports.length > 0) doc.transports = transports;
  if (transports.indexOf("mcp") !== -1) doc.mcpUrl = require(`${__hooks}/_a2app_mcp.js`).mcpPathFor(manifest.id);
  return doc;

  function mapFields(col) {
    const out = [];
    const names = col.fields.fieldNames();
    const byName = col.fields.asMap();
    for (let j = 0; j < names.length; j++) {
      const f = byName[names[j]];
      if (f.system) continue; // id/created/updated are not protocol fields
      out.push(normalize(f));
    }
    return out;
  }
  function normalize(f) {
    const nf = { name: f.name, type: protocolType(f) };
    if (f.required) nf.required = true;
    if (f.type() === "select" && f.values) nf.values = f.values;
    // A relation's TARGET is part of what describe publishes, so it has to be
    // part of what schemaVersion covers. `describe`'s own field mapping carries
    // it and this one did not — and this is the copy the fingerprint is built
    // from, so retargeting a ref at a different collection changed what describe
    // published without moving the hash. A client caching against it kept a
    // describe pointing the ref at the old collection, which the fingerprint's
    // contract names as exactly the case it must not allow.
    if (f.type() === "relation" && f.collectionId) {
      try {
        nf.entity = $app.findCollectionByNameOrId(f.collectionId).name;
      } catch (_unresolved) {
        /* a target that cannot be resolved is left absent, as before */
      }
    }
    if (isDayKeyField(f)) nf.dayKey = true;
    return nf;
  }
  function protocolType(f) {
    switch (f.type()) {
      case "number": return "number";
      case "bool": return "boolean";
      case "date": return "datetime";
      case "json": return "json";
      case "file": return "binary";
      case "select": return f.maxSelect && f.maxSelect > 1 ? "list<enum>" : "enum";
      case "relation": return f.maxSelect && f.maxSelect > 1 ? "list<ref>" : "ref";
      default: return "string";
    }
  }
  function isDayKeyField(f) {
    if (f.type() !== "text") return false;
    const max = f.max || 0;
    if (max <= 0 || max > 12) return false;
    return /^(due|day|date)$|_(date|day)$/i.test(f.name);
  }
}

/* --------------------------------------------------------------- describe */

// Describe is navigational: one request answers for one place in the app, never
// for the whole app (A2APP-SPEC 3). PocketBase collections cannot carry a module
// of their own, so the entity→module mapping is read from `manifest.modules[].entities`
// — the same app part that already supplies the declared operations. The served
// document is identical to every other stack's; only where the fact is written differs.

function describe(e, segments) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const BUDGET = rules.DESCRIBE_BUDGET_CHARS;
  const query = e.requestInfo().query || {};

  const appPart = readAppPart();
  const code = appCode();
  const entities = liveEntities();
  const problems = appPart.problems.concat(declarationProblems(code, entities, appPart.operations));
  if (problems.length > 0) {
    // Refuse rather than serve a describe that omits real capability while
    // answering 200 — the same refusal `createA2App` makes at boot on the stacks
    // that have a boot.
    return inconsistentAppPart(e, problems);
  }
  const modules = appPart.modules;
  const operations = appPart.operations;
  const entityModule = appPart.entityModule;

  // The scope model gates only the record levels here (they read real records);
  // the shallower levels publish shape, never values. The root says how much of
  // each module the caller can use, as whoami does.

  const find = query.find;
  if (find !== null && find !== undefined && find !== "" && segments.length === 0) {
    return e.json(200, fitList(
      (items, truncated) => {
        const level = { level: "find", term: find, matches: items, next: ["describe/{path}"] };
        if (truncated) level.truncated = truncated;
        return level;
      },
      findMatches(find),
    ));
  }

  if (segments.length === 0) return e.json(200, rootLevel());
  // The manual is a place of its own, read first; no module may take its name.
  if (segments.length === 1 && segments[0] === rules.MANUAL_PATH) {
    return e.json(200, rules.manualLevel(appPart.app, manualText(), query.all === "true"));
  }

  const moduleName = segments[0];
  const module = modules.filter((m) => m.name === moduleName)[0];
  if (!module) {
    return e.json(404, {
      a2app: true, ok: false, code: "unknown_module",
      message: `No module "${moduleName}".`,
      modules: modules.map((m) => m.name),
    });
  }
  if (segments.length === 1) return e.json(200, moduleLevel(module, query.all === "true"));

  const entityName = segments[1];
  const def = entities[entityName];
  // Not an entity of this module: an operation of this module opens as its own
  // level. An entity wins over an operation of the same name.
  if ((!def || entityModule[entityName] !== moduleName) && segments.length === 2) {
    const op = declaredOperation(operations, entityName);
    if (op && op.module === moduleName) {
      return e.json(200, rules.operationLevel(moduleName, op, callerAccess().run(op) ? null : rules.notInGrant(op.name), BUDGET));
    }
  }
  if (!def) {
    return e.json(404, {
      a2app: true, ok: false, code: "unknown_entity",
      message: `No entity or operation "${entityName}" in module "${moduleName}".`,
    });
  }
  if (entityModule[entityName] !== moduleName) {
    return e.json(404, {
      a2app: true, ok: false, code: "unknown_entity",
      message: `Entity "${entityName}" is in module "${entityModule[entityName]}", not "${moduleName}".`,
    });
  }
  if (segments.length === 2) return e.json(200, entityLevel(moduleName, entityName, def));

  // From here describe serves record VALUES, so the caller is checked as for
  // any other read of records — including whose records it may see (spec
  // §5): another member's record answers exactly like a missing one.
  const caller = authorizeCaller(e, { scope: `data:${entityName}:read`, isWrite: false });
  if (caller === null) return;
  const ctx = caller.ctx;
  const recordId = segments[2];
  let record = null;
  try {
    record = $app.findRecordById(entityName, recordId);
  } catch (_e) {
    record = null;
  }
  const ownerField = code.ownedBy[entityName];
  if (record && ownerField && isMultiUser() && ctx.role !== "owner" && record.getString(ownerField) !== ctx.principal) record = null;
  if (record && !maySee(record, caller.account)) record = null;
  if (!record) {
    return e.json(404, {
      a2app: true, ok: false, code: "record_not_found",
      message: `No ${entityName} record "${recordId}".`,
    });
  }
  const values = plainRecord(record, def);
  if (segments.length === 3) return e.json(200, recordLevel(moduleName, entityName, def, values));

  const relationName = segments[3];
  const field = def.filter((f) => f.name === relationName && f.type === "list<ref>")[0];
  if (!field) {
    return e.json(404, {
      a2app: true, ok: false, code: "unknown_relation",
      message: `"${relationName}" is not a sub-resource of ${entityName}.`,
    });
  }
  const target = field.entity;
  const targetDef = entities[target] || [];
  const targetLabel = rules.labelField(targetDef);
  const ids = values[relationName];
  const rows = [];
  for (let i = 0; i < (Array.isArray(ids) ? ids.length : 0); i++) {
    let referenced = null;
    try {
      referenced = $app.findRecordById(target, String(ids[i]));
    } catch (_e) {
      referenced = null;
    }
    // Which records this one names is its own to say; what they are called is theirs.
    if (referenced && !maySee(referenced, caller.account)) referenced = null;
    const label = referenced && targetLabel ? referenced.get(targetLabel) : null;
    rows.push({ id: String(ids[i]), label: label === undefined || label === null ? null : String(label) });
  }
  const relPath = `${moduleName}/${entityName}/${recordId}/${relationName}`;
  return e.json(200, fitList((items, truncated) => {
    const level = {
      level: "relation", path: relPath, entity: target, items: items,
      next: [`data ${target} get {id}`, `describe/${moduleName}/${entityName}/${encodeURIComponent(recordId)}`],
    };
    if (truncated) level.truncated = truncated;
    return level;
  }, rows));

  /* ------------------------------------------------------------ app part */

  function readAppPart() {
    // Other stacks refuse an inconsistent app part at construction; PocketBase
    // hooks have no such moment, so the problems are collected here and every
    // describe route reports them instead of serving a plausible-looking app
    // with no modules in it. An unreadable manifest is a broken app, not an app
    // that happens to be empty.
    const problems = [];
    let manifest = null;
    let ops = [];
    try {
      manifest = JSON.parse(toString($os.readFile(`${__hooks}/../../manifest.json`)));
    } catch (err) {
      problems.push("manifest.json is missing or not valid JSON: " + String(err));
    }
    try {
      const parsed = JSON.parse(toString($os.readFile(`${__hooks}/../../operations.json`)));
      ops = parsed.operations || [];
    } catch (_e) {
      ops = []; // operations.json is optional for a data-only app
    }

    const mods = (manifest && manifest.modules) || [];
    if (manifest && mods.length === 0) {
      problems.push("manifest.json declares no modules: every entity and operation belongs to one, and the root screen lists them");
    }
    const map = {};
    for (let i = 0; i < mods.length; i++) {
      const owned = mods[i].entities || [];
      for (let j = 0; j < owned.length; j++) map[owned[j]] = mods[i].name;
    }
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i];
      if (!o.module) problems.push('operation "' + o.name + '" declares no module');
      else if (!mods.some((m) => m.name === o.module)) {
        problems.push('operation "' + o.name + '" names undeclared module "' + o.module + '"');
      }
      if (!o.params || typeof o.params !== "object") {
        problems.push('operation "' + o.name + '" declares no typed params (declare {} if it takes none)');
      }
    }
    const declared = rules.appPartProblems(manifest, ops);
    for (let i = 0; i < declared.length; i++) problems.push(declared[i]);
    // The app's id and name come from the manifest, as in identity — never from
    // PocketBase's settings.meta.appName, which a fresh database answers "Acme".
    const app = manifest ? { id: manifest.id, name: manifest.name || null } : null;
    return { app: app, transports: manifest ? servedTransports(manifest) : [], modules: mods, operations: ops, entityModule: map, problems: problems };
  }

  /* ------------------------------------------------------------- levels */

  function callerIsLimited() {
    const env = accessEnv();
    return isLimited(resolve(e, false, env), env);
  }

  /** What this caller may do, from the same question `authorize` asks. */
  function callerAccess() {
    const caller = resolve(e, false, accessEnv());
    if (caller.refusal) return { read: () => false, write: () => false, run: () => false };
    if (caller.held === "anonymous") return { read: () => true, write: () => false, run: (o) => o.readOnly === true };
    const may = (scope) => caller.held.indexOf(scope) !== -1;
    return { read: (n) => may(`data:${n}:read`), write: (n) => may(`data:${n}:write`), run: (o) => may(`op:${o.name}`) };
  }

  /** How much of a module the caller can use. `full` is everything in it and
   *  `read-only` is nothing that changes anything; what lies between is
   *  `partial`, and whoami's scopes say which part. */
  function moduleAccess(owned, ops, access) {
    const readable = owned.filter((n) => access.read(n)).length;
    const writable = owned.filter((n) => access.write(n)).length;
    const runnable = ops.filter((o) => access.run(o));
    if (readable === 0 && runnable.length === 0) return "none";
    if (readable === owned.length && writable === owned.length && runnable.length === ops.length) return "full";
    return writable === 0 && runnable.every((o) => o.readOnly === true) ? "read-only" : "partial";
  }

  function rootLevel() {
    const access = callerAccess();
    const rows = [];
    for (let i = 0; i < modules.length; i++) {
      const m = modules[i];
      const owned = Object.keys(entities).filter((n) => entityModule[n] === m.name);
      const ops = operations.filter((o) => o.module === m.name);
      const row = { name: m.name, entities: owned.length, operations: ops.length, access: moduleAccess(owned, ops, access) };
      if (m.summary) row.summary = m.summary;
      rows.push(row);
    }
    // The manual comes first: read once, it answers what a walk would take many
    // screens to piece together.
    const first = manualText() === null ? [] : [`describe/${rules.MANUAL_PATH}`];
    return {
      level: "root",
      app: appPart.app,
      modules: rows,
      conventions: Object.assign(conventions(), { transports: require(`${__hooks}/_a2app_mcp.js`).transportOrderText(appPart.transports, callerIsLimited()) }),
      next: first.concat(["describe/{module}", "describe?find={term}"]),
    };
  }

  /** A module's entities by name, and its own operations as the line that calls
   *  each, every one of them: one outside the caller's grant says so. */
  function moduleLevel(module, showAll) {
    const owned = Object.keys(entities)
      .filter((n) => entityModule[n] === module.name)
      .map((n) => ({ name: n }));
    const ops = operations.filter((o) => o.module === module.name && !o.entity);
    return rules.moduleLevel(module, owned, ops, callerAccess().run, showAll, BUDGET);
  }

  function entityLevel(moduleName, name, def) {
    const fields = {};
    for (let i = 0; i < def.length; i++) {
      const f = def[i];
      const field = { type: f.type };
      if (f.required) field.required = true;
      if (f.readOnly) field.readOnly = true;
      if (f.values) field.values = f.values;
      if (f.entity) field.entity = f.entity;
      if (f.dayKey) field.format = "YYYY-MM-DD";
      fields[f.name] = field;
    }
    const access = callerAccess();
    const ops = operations.filter((o) => o.entity === name).map((o) => {
      const decl = { name: o.name, destructive: !!o.destructive, params: o.params };
      if (o.description) decl.description = o.description;
      if (o.readOnly) decl.readOnly = true;
      if (o.idempotent) decl.idempotent = true;
      decl.entity = name;
      if (o.preview) decl.preview = o.preview;
      // Outside the caller's grant it stays, with the reason.
      if (!access.run(o)) decl.blocked = rules.notInGrant(o.name);
      return decl;
    });
    const level = {
      level: "entity",
      path: `${moduleName}/${name}`,
      label: rules.labelField(def),
      records: `/api/collections/${name}/records`,
      fields: fields,
      operations: ops,
      next: [`describe/${moduleName}/${name}/{id}`, `data ${name} list`],
    };
    if (code.ownedBy[name]) level.ownedBy = code.ownedBy[name];
    return level;
  }

  function recordLevel(moduleName, name, def, values) {
    const labelField = rules.labelField(def);
    const label = labelField ? values[labelField] : null;
    const access = callerAccess();
    const ops = operations.filter((o) => o.entity === name).map((o) => {
      const row = { name: o.name, available: true };
      if (o.destructive) row.destructive = true;
      // The parameter that receives THIS record when the operation is invoked
      // at its path; without one, the caller passes it explicitly.
      const target = targetParamOf(o, name);
      if (target !== null) row.targetParam = target;
      if (!access.run(o)) {
        row.available = false;
        row.blocked = rules.notInGrant(o.name);
      } else if (o.appliesWhen && !rules.evaluatePredicate(o.appliesWhen, values, def)) {
        row.available = false;
        row.blocked = rules.explainPredicate(o.appliesWhen, values, def);
      }
      return row;
    });
    const relations = def
      .filter((f) => f.type === "list<ref>" && f.entity)
      .map((f) => {
        const row = { name: f.name, entity: f.entity };
        if (Array.isArray(values[f.name])) row.count = values[f.name].length;
        return row;
      });
    const path = `${moduleName}/${name}/${values.id}`;
    // An id in a move is one segment and one word, whatever it holds.
    const id = encodeURIComponent(values.id);
    const at = `${moduleName}/${name}/${id}`;
    const level = {
      level: "record",
      path: path,
      id: values.id,
      label: label === undefined || label === null ? null : String(label),
      operations: ops,
      next: relations
        .map((r) => `describe/${at}/${r.name}`)
        .concat(ops.filter((o) => o.available).map((o) => `${at} ${o.name}`))
        .concat([`data ${name} get ${id}`]),
    };
    if (relations.length) level.relations = relations;
    return level;
  }

  function findMatches(term) {
    const needle = term.toLowerCase();
    const out = [];
    for (let i = 0; i < modules.length; i++) {
      if (modules[i].name.toLowerCase().indexOf(needle) !== -1) {
        out.push({ path: modules[i].name, level: "module" });
      }
    }
    const names = Object.keys(entities);
    for (let i = 0; i < names.length; i++) {
      if (names[i].toLowerCase().indexOf(needle) !== -1) {
        out.push({ path: `${entityModule[names[i]]}/${names[i]}`, level: "entity" });
      }
    }
    for (let i = 0; i < operations.length; i++) {
      const o = operations[i];
      if (o.name.toLowerCase().indexOf(needle) === -1) continue;
      out.push({ path: o.entity ? `${o.module}/${o.entity}` : o.module, operation: o.name });
    }
    return out;
  }

  /* ------------------------------------------------------------ helpers */

  /** Trim a list until the level fits, always reporting what was dropped. */
  function fitList(build, items) {
    // The find and relation levels; the module level fits itself (rules.moduleLevel).
    const whole = build(items.slice(), 0);
    if (JSON.stringify(whole).length <= BUDGET) return whole;
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (JSON.stringify(build(items.slice(0, mid), items.length - mid)).length <= BUDGET) lo = mid;
      else hi = mid - 1;
    }
    return build(items.slice(0, lo), items.length - lo);
  }

  function liveEntities() {
    const out = {};
    const readOnly = readOnlyDeclared();
    const collections = $app.findAllCollections("base");
    for (let i = 0; i < collections.length; i++) {
      const col = collections[i];
      if (col.name.indexOf("_") === 0) continue; // skip system collections
      out[col.name] = rules.markReadOnly(mapFields(col), readOnly[col.name]);
    }
    return out;
  }

  function conventions() {
    return {
      writes: "Prefer a declared operation over a raw write where one exists.",
      labels: "Resolve a label to an id by a filtered read on the entity's label field; on multi-match, ask or fail — never pick.",
      dates: 'Relative words ("tomorrow") are rejected by the app; resolve them to ISO 8601 client-side.',
      honesty: "If the app cannot express what was asked, say so instead of approximating into a wrong field.",
      many:
        "Any operation runs for many in one call: pass `items`, a list of that operation's arguments (CLI: --items '[{...},{...}]'); other arguments apply to every item. Every item is checked before any runs.",
    };
  }
}

/** Whether the collection's own view rule lets this account see a record that the
 *  adapter reads for it, as it would where PocketBase serves the record. With no
 *  account the caller is the owner, or a single-user app's, and sees it. */
function maySee(record, account) {
  if (!account) return true;
  const info = new RequestInfo();
  info.method = "GET";
  info.auth = account;
  try {
    return $app.canAccessRecord(record, info, record.collection().viewRule);
  } catch (_unusable) {
    return false;
  }
}

/** The app's manual, its `AGENT_APP.md`, read fresh on every request: an edit to
 *  it is what the next agent reads. Null when it is missing or blank. */
function manualText() {
  try {
    const text = toString($os.readFile(`${__hooks}/../../AGENT_APP.md`));
    return text.trim() === "" ? null : text;
  } catch (_none) {
    return null;
  }
}

/** A record as a plain value bag, so predicates read the same shape on every
 *  stack. Only declared fields are read: a describe level must never become a
 *  second, unguarded route to data the data API would have gated. */
function plainRecord(record, def) {
  const out = { id: record.id };
  for (let i = 0; i < def.length; i++) out[def[i].name] = record.get(def[i].name);
  return out;
}

/** A collection's fields in the protocol's vocabulary, as describe publishes them. */
function mapFields(col) {
  const out = [];
  const names = col.fields.fieldNames();
  const byName = col.fields.asMap();
  for (let j = 0; j < names.length; j++) {
    const f = byName[names[j]];
    if (f.system) continue; // id/created/updated are not protocol fields
    const nf = { name: f.name, type: protocolType(f) };
    if (f.required) nf.required = true;
    if (f.type() === "select" && f.values) nf.values = f.values;
    if (f.type() === "relation" && f.collectionId) {
      nf.entity = collectionNameOf(f.collectionId);
    }
    if (isDayKeyField(f)) nf.dayKey = true;
    out.push(nf);
  }
  return out;
}
function collectionNameOf(id) {
  try {
    return $app.findCollectionByNameOrId(id).name;
  } catch (_e) {
    return undefined;
  }
}
function protocolType(f) {
  switch (f.type()) {
    case "number": return "number";
    case "bool": return "boolean";
    case "date": return "datetime";
    case "json": return "json";
    case "file": return "binary";
    case "select": return f.maxSelect && f.maxSelect > 1 ? "list<enum>" : "enum";
    case "relation": return f.maxSelect && f.maxSelect > 1 ? "list<ref>" : "ref";
    default: return "string";
  }
}
function isDayKeyField(f) {
  if (f.type() !== "text") return false;
  const max = f.max || 0;
  if (max <= 0 || max > 12) return false;
  return /^(due|day|date)$|_(date|day)$/i.test(f.name);
}

/* ----------------------------------------------------------------- guard */

/**
 * Validate the RAW submitted body before PocketBase coerces it. Rejecting here,
 * on the raw values, is the whole point: once PocketBase has coerced, an invalid
 * date and a deliberately-cleared field are indistinguishable.
 *
 * Only requests reach this hook. A runner writing through `a2app.app.save()`
 * does not, which is how it sets a field the app declares read-only.
 *
 * On create it also records whose record this is (spec/v0_2/auth.md §5): the
 * `ownedBy` field the app declares gets the caller's principal — the account
 * `nativeGate` made `e.auth`, or `owner`. PocketBase's collection rules then
 * decide who sees it. The create rule itself was checked before this hook ran
 * (PocketBase 0.27+), so it cannot depend on the owner set here.
 *
 * A write that came with an Idempotency-Key is marked on its record here, for
 * `keyedWrite` to record the key with the row it writes.
 */
const ACCOUNT_FIELDS = ["email", "password", "passwordConfirm", "oldPassword"];

function guard(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const col = e.record.collection();

  // Normalize this collection's fields to the protocol vocabulary.
  const fields = [];
  const names = col.fields.fieldNames();
  const byName = col.fields.asMap();
  for (let j = 0; j < names.length; j++) {
    const f = byName[names[j]];
    if (f.system) continue; // id/created/updated are not protocol fields
    const ftype = f.type();
    let type = "string";
    if (ftype === "number") type = "number";
    else if (ftype === "bool") type = "boolean";
    else if (ftype === "date") type = "datetime";
    else if (ftype === "json") type = "json";
    else if (ftype === "file") type = "binary";
    else if (ftype === "select") type = f.maxSelect > 1 ? "list<enum>" : "enum";
    else if (ftype === "relation") type = f.maxSelect > 1 ? "list<ref>" : "ref";
    const nf = { name: f.name, type: type };
    if (f.required) nf.required = true;
    if (ftype === "select" && f.values) nf.values = f.values;
    if (ftype === "text") {
      const max = f.max || 0;
      if (max > 0 && max <= 12 && /^(due|day|date)$|_(date|day)$/i.test(f.name)) nf.dayKey = true;
    }
    fields.push(nf);
  }

  // An accounts collection's own fields are system ones too, but they are what a
  // sign-up or a change of password sends. Which of them this caller may write
  // PocketBase decides itself (`verified` is a superuser's, say).
  if (String(col.type) === "auth") {
    for (let i = 0; i < ACCOUNT_FIELDS.length; i++) fields.push({ name: ACCOUNT_FIELDS[i], type: "string" });
    fields.push({ name: "emailVisibility", type: "boolean" }, { name: "verified", type: "boolean" });
  }

  // Fields the app declares read-only are written by its own runners, never by
  // a client. The PocketBase dashboard is the exception: a signed-in superuser
  // is the owner editing by hand, and the dashboard sends every field on save.
  // `nativeGate` marks that request; an agent acting for the owner is also
  // a superuser to PocketBase, but it is held to the app's rules.
  const dashboard = e.hasSuperuserAuth() && e.get(DASHBOARD) === true;
  const code = appCode();
  if (!dashboard) {
    if (code.problem !== null) {
      // Fail closed: which fields are read-only is declared in operations.js,
      // so while it cannot load, a client write could overwrite one unnoticed.
      // Thrown, not written: inside a batch only an error rolls the batch back.
      throw new ApiError(503, `Writes are paused (app_code_unavailable): pb/pb_hooks/operations.js could not be loaded (${code.problem}).`, {});
    }
    rules.markReadOnly(fields, readOnlyOf(code)[col.name]);
  }

  // The raw submitted data (before coercion).
  const info = e.requestInfo();
  const body = info.body || {};

  const violations = rules.validate(fields, body, {});
  if (violations.length) {
    const first = violations[0];
    const serverNow = new Date().toISOString();
    throw new ApiError(400, rules.describeViolation(first, serverNow), {
      a2app: true,
      code: first.code,
      field: first.field,
      expected: first.expected,
      got: first.got,
      violations: violations,
    });
  }

  // The owner is the adapter's to set, and the guard has already refused a
  // client that tried. The dashboard may name one by hand.
  const ownerField = code.ownedBy[col.name];
  if (ownerField && e.record.isNew() && !(dashboard && body[ownerField])) {
    const auth = info.auth;
    e.record.set(ownerField, auth && auth.collection().name === accountsCollection() ? auth.id : OWNER);
  }

  // Only `nativeGate` marks a write: a mark in the body is an unknown field.
  const keyed = e.get(KEYED_WRITE);
  if (!keyed) return e.next();
  e.record.set(KEYED_WRITE, String(keyed));
  try {
    e.next();
  } catch (err) {
    // Another write with the same key got there first, after `nativeGate` looked.
    const taken = takenBy(e.record);
    if (taken === null) throw err;
    return duplicateRecord(e, taken);
  }
}

/* ---------------------------------------------- idempotent record writes */

/*
 * An Idempotency-Key on a record create or update, as adapter-core: a key that
 * already made a write is a 409 naming the record, scoped to the entity on a
 * create and to the record on an update.
 *
 * PocketBase makes these writes itself, so it takes three steps. `nativeGate`
 * refuses a key already used and marks the request; `guard` moves the mark to
 * the record; and `keyedWrite`, around the statement that writes the row, puts
 * the key in the same transaction. A write that is refused or fails on the way
 * there never holds a key, and of two at once with one key, the second finds it
 * taken. Only that statement is in the transaction: an app's own record hooks
 * run outside it, as they do without a key, so one that writes through `$app`
 * does not wait on it forever.
 *
 * A batch, and the PocketBase dashboard, go without: neither is marked.
 */

/** Where a write's mark is kept: on the request, then on its record (as data
 *  PocketBase neither stores nor serves, since it is no field of it). */
const KEYED_WRITE = "a2app.keyedWrite";
const RECORD_WRITE_PATH = /^\/api\/collections\/([^/]+)\/records(?:\/([^/]+))?$/;

/** The key this record write came with, as `{ scope, key }`, or null. */
function keyOf(e, method, path) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const key = header(e, "Idempotency-Key");
  const at = path.match(RECORD_WRITE_PATH);
  if (key === "" || !at) return null;
  const name = collectionName(at[1]);
  const scope = name === null ? null : rules.recordKeyScope(method, name, at[2]);
  return scope === null ? null : { scope: scope, key: key };
}

/** The record a key made or changed, or null when it is not in use. */
function keyHolder(db, keyed) {
  const found = rows(
    db,
    "SELECT record FROM _a2app_record_keys WHERE scope = {:scope} AND key = {:key} AND created >= {:cutoff}",
    { scope: keyed.scope, key: keyed.key, cutoff: Date.now() - IDEMPOTENCY_TTL_MS },
    { record: "" },
  );
  return found.length ? found[0].record : null;
}

/** Around the statement that writes a record, created or updated. */
function keyedWrite(e) {
  const mark = e.record.get(KEYED_WRITE);
  if (!mark) return e.next();
  // Once: an app's hook may save the same record again.
  e.record.set(KEYED_WRITE, null);
  const keyed = JSON.parse(String(mark));
  const app = e.app;
  let taken = null;
  let failed = null;
  try {
    app.runInTransaction((tx) => {
      const db = tx.db();
      taken = keyHolder(db, keyed);
      if (taken !== null) throw new Error("a2app: rolled back");
      db.newQuery("DELETE FROM _a2app_record_keys WHERE created < {:cutoff}").bind({ cutoff: Date.now() - IDEMPOTENCY_TTL_MS }).execute();
      db.newQuery("INSERT INTO _a2app_record_keys (scope, key, record, created) VALUES ({:scope}, {:key}, {:record}, {:now})")
        .bind({ scope: keyed.scope, key: keyed.key, record: e.record.id, now: Date.now() })
        .execute();
      e.app = tx;
      try {
        e.next();
      } catch (err) {
        failed = err; // crossing runInTransaction would lose its fields
        throw err;
      }
    });
  } catch (err) {
    if (taken !== null) e.record.set(KEYED_WRITE, JSON.stringify({ taken: taken }));
    throw failed || err;
  } finally {
    e.app = app;
  }
}

/** The record that has the key this one's write came with, or null when that is
 *  not why the write failed. */
function takenBy(record) {
  const mark = record.get(KEYED_WRITE);
  const held = mark ? JSON.parse(String(mark)).taken : undefined;
  return held === undefined ? null : held;
}

/** In PocketBase's shape, which clients of its records read, and the adapter's
 *  own, as every refusal `nativeGate` makes. Written, not thrown: PocketBase
 *  rewrites the data of an error. */
function duplicateRecord(e, id) {
  const said = envelope("duplicate_request", "This idempotency key was already applied.", { id: id });
  return e.json(409, Object.assign(said, { status: 409, data: { code: "duplicate_request", id: id } }));
}

/**
 * Refuse to delete a record that other records still point at.
 *
 * PocketBase serves records natively, so writes are guarded by hooking the
 * request — and delete was not hooked at all. An app that refuses to delete a
 * client with invoices inside its own operation guards one way in;
 * `DELETE /api/collections/clients/records/{id}` is the other, and it went
 * straight through, leaving invoices pointing at nothing and reporting success.
 *
 * The relationships are read from PocketBase itself: a `relation` field already
 * names the collection it targets, so nothing extra is asked of the app. So is
 * what a delete does to them, which the app also declares there: `cascadeDelete`
 * takes the referencing record with it, and an optional relation is cleared.
 * Neither is left pointing at nothing, so neither blocks. A required one that
 * does not cascade does, unless the record names others beside this one:
 * PocketBase would refuse it too, but without saying which records are in the way.
 *
 * FAILS OPEN, deliberately. If the scan cannot run — an API shape this adapter
 * did not expect, a collection it cannot read — the delete proceeds rather than
 * being blocked. A guard that cannot run must not be able to brick every delete
 * in an app: the worst case here is the behaviour that existed before this hook,
 * never an app that can no longer delete anything.
 */
function deleteGuard(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const target = e.record.collection().name;
  const recordId = e.record.id;
  // Examples, not an inventory: a caller does not need every blocking row.
  const LIMIT = 10;

  const blockers = [];
  try {
    // Relation targets, read live. Built here rather than shared because this
    // module is required fresh inside each pooled runtime.
    const entities = {};
    const collections = $app.findAllCollections("base");
    for (let i = 0; i < collections.length; i++) {
      const col = collections[i];
      if (col.name.indexOf("_") === 0) continue; // skip system collections
      const names = col.fields.fieldNames();
      const byName = col.fields.asMap();
      const mapped = [];
      for (let j = 0; j < names.length; j++) {
        const f = byName[names[j]];
        if (f.system || f.type() !== "relation" || !f.collectionId) continue;
        if (f.cascadeDelete || !f.required) continue;
        let targetName;
        try {
          targetName = $app.findCollectionByNameOrId(f.collectionId).name;
        } catch (_unresolved) {
          continue; // a relation whose target cannot be resolved blocks nothing
        }
        mapped.push({ name: f.name, type: f.maxSelect > 1 ? "list<ref>" : "ref", entity: targetName });
      }
      entities[col.name] = { fields: mapped };
    }

    const pointing = rules.referencingFields(entities, target);
    for (let k = 0; k < pointing.length; k++) {
      const p = pointing[k];
      // `~` matches inside a multi-relation, where only the last reference left
      // blocks; `=` is exact for a single one. The id travels as a bound
      // parameter, never spliced into the filter string.
      const expr = p.list ? `${p.field}:length = 1 && ${p.field} ~ {:id}` : `${p.field} = {:id}`;
      const rows = $app.findRecordsByFilter(p.entity, expr, "", LIMIT, 0, { id: recordId });
      if (rows && rows.length) {
        const ids = [];
        for (let r = 0; r < rows.length; r++) ids.push(rows[r].id);
        blockers.push({ entity: p.entity, field: p.field, ids: ids });
      }
    }
  } catch (err) {
    try {
      console.log(`a2app: referential delete check could not run for ${target} — allowing the delete: ${err}`);
    } catch (_ignored) {
      /* a logger that is not there must not become the failure */
    }
    return e.next();
  }

  if (blockers.length) {
    let total = 0;
    const where = [];
    for (let i = 0; i < blockers.length; i++) {
      total += blockers[i].ids.length;
      where.push(`${blockers[i].entity}.${blockers[i].field}`);
    }
    const said = total === 1 ? "a record still references" : `${total} records still reference`;
    throw new ApiError(409, `Cannot delete ${target} "${recordId}": ${said} it (${where.join(", ")}).`, {
      a2app: true,
      ok: false,
      code: "record_referenced",
      referencedBy: blockers,
      resolution:
        "Remove or repoint the referencing records first, or run an operation the app provides for this. " +
        "An app that means a delete to go through makes the relation optional (it is cleared) or sets cascadeDelete (the referencing record goes too).",
    });
  }

  e.next();
}

/* ------------------------------------------------- the app→agent plane */

/*
 * Operations, the task queue and the event log (A2APP-SPEC 5–6), served with
 * the same wire format as every other adapter. Parity oracle: adapter-core's
 * `handleOperation`/`handleTasks`/`handleEvents`; the lifecycle rules
 * themselves live in `_a2app_rules.js`, where the gate's self-test holds them.
 *
 * STORAGE. Tasks, events and approval requests are adapter state, not records, so
 * they are not collections: an agent must not be able to list, edit or delete
 * them through the records API, and describe must not publish them. They are
 * tables of their own in PocketBase's data.db, created at bootstrap. That puts
 * them in the app's data directory — they survive a restart, ride along in a
 * backup, and a dev boot (fresh data directory) starts with an empty queue.
 *
 * ATOMICITY. PocketBase runs hooks on a pool of runtimes, so two requests can
 * race. Every read-modify-write runs inside `runInTransaction`, which
 * PocketBase serialises on its single write connection: of two simultaneous
 * claims, the second reads the first one's result and gets the 409. A raw
 * write through `$app.db()` goes to that same connection (PocketBase 0.28+),
 * so inside a transaction every write goes through the transaction's own
 * `tx.db()`: one through `$app.db()` would wait on the transaction forever.
 */

const TOKEN_FILE = ".agent-token";
const CREDENTIAL_HINT = "A credential for this app goes in X-A2App-Token: the value of A2APP_TOKEN where it is this app's, or one a person creates at /_a2app/account. The a2app CLI in the app's directory uses the app's own.";
/** Said to an agent whose credential stopped working (revoked, expired, or its
 *  person deactivated): a new one is the person's to give. */
const RENEW_HINT = "Ask the person this agent acts for to approve it again (a2app <app> login), or the app's owner for a new credential.";

/** The principal of the admin credential and of an `authMode: none` app. */
const OWNER = "owner";
const OWNER_INFO = { id: OWNER, name: "Owner", role: "owner", active: true };
/** The app's own `.agent-token`: the admin credential (spec/v0_2/auth.md §2.3). */
const ADMIN_GRANT = { credentialId: "cred_local", agentName: "local", principal: OWNER, scopes: ["*"] };
/** PocketBase's auth collection that holds the accounts of a multi-user app. */
const ACCOUNTS = "users";
/** Request-store key `nativeGate` sets on a request it passed as the PocketBase
 *  dashboard (a signed-in superuser, not an agent acting for the owner). */
const DASHBOARD = "a2app.dashboard";

/**
 * Create the adapter's own tables. Idempotent; runs on every bootstrap.
 *
 * Credentials, sessions, invites and device requests are adapter state like
 * the queue (spec/v0_2/auth.md): tables in data.db, never collections, every
 * secret stored as its SHA-256. Accounts are the one exception, kept as
 * records of PocketBase's `users` collection so collection rules can name them
 * (`@request.auth.id`); the accounts migration locks that collection.
 *
 * An app that moved here from the marketplace's kit has tables by two of these
 * names already: they are moved aside first, and what is still in use is copied
 * over (_a2app_upgrade.js), in the one transaction that makes the new ones.
 *
 * Then the app's `.agent-token` is seeded as the admin credential, hashed on
 * the way in — again at every boot, so a rotated file replaces the old token
 * and a deleted one revokes it — and credentials that ended more than 30 days
 * ago are pruned.
 */
function ensureStore(app) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const statements = [
    "CREATE TABLE IF NOT EXISTS _a2app_tasks (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, dedup TEXT, body TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS _a2app_tasks_status ON _a2app_tasks (status)",
    "CREATE UNIQUE INDEX IF NOT EXISTS _a2app_tasks_dedup ON _a2app_tasks (dedup) WHERE dedup IS NOT NULL",
    // AUTOINCREMENT, not a plain rowid: a pruned seq must never be handed out
    // again, or a client holding an old cursor would skip the new event.
    "CREATE TABLE IF NOT EXISTS _a2app_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, body TEXT NOT NULL)",
    // Approval requests a person decides, keyed by their id (see viaApproval).
    `CREATE TABLE IF NOT EXISTS ${APPROVALS} (key TEXT PRIMARY KEY, body TEXT NOT NULL)`,
    "CREATE TABLE IF NOT EXISTS _a2app_idempotency (scope TEXT NOT NULL, key TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (scope, key))",
    // The same for record writes (see keyedWrite), which name the record.
    "CREATE TABLE IF NOT EXISTS _a2app_record_keys (scope TEXT NOT NULL, key TEXT NOT NULL, record TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (scope, key))",
    // Credentials are found by the SHA-256 of their token, never the token.
    "CREATE TABLE IF NOT EXISTS _a2app_grants (credential_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, body TEXT NOT NULL)",
    // Keyed by the SHA-256 of the session secret, invite code or device code.
    "CREATE TABLE IF NOT EXISTS _a2app_sessions (key TEXT PRIMARY KEY, body TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS _a2app_invites (key TEXT PRIMARY KEY, body TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS _a2app_devices (key TEXT PRIMARY KEY, body TEXT NOT NULL)",
  ];
  const create = (db) => {
    for (let i = 0; i < statements.length; i++) db.newQuery(statements[i]).execute();
  };
  const upgrade = require(`${__hooks}/_a2app_upgrade.js`);
  const old = upgrade.oldCollections(app);
  if (old.length === 0) create(app.db());
  else {
    let moved = null;
    app.runInTransaction((tx) => {
      upgrade.moveAside(tx, old);
      create(tx.db());
      const manifest = readManifest();
      moved = upgrade.carryOver(tx.db(), manifest && manifest.id ? String(manifest.id) : "", isMultiUser() ? accountsCollection() : null);
    });
    console.log(`a2app: moved this app's agent state to the current adapter: ${moved.tasks} task(s), ${moved.events} event(s), ${moved.credentials} agent credential(s). The old rows are kept in _kit_a2app_* collections.`);
  }

  const db = app.db();
  const nowMs = Date.now();
  let token = "";
  try {
    token = toString($os.readFile(`${__hooks}/../../${TOKEN_FILE}`)).trim();
  } catch (_none) {
    token = ""; // no credential minted yet
  }
  const existing = grantById(db, ADMIN_GRANT.credentialId);
  if (token === "") {
    if (existing) deleteGrant(db, ADMIN_GRANT.credentialId);
  } else {
    putGrant(db, {
      credentialId: ADMIN_GRANT.credentialId,
      tokenHash: $security.sha256(token),
      principal: ADMIN_GRANT.principal,
      agentName: ADMIN_GRANT.agentName,
      scopes: ADMIN_GRANT.scopes,
      createdAt: existing ? existing.createdAt : new Date(nowMs).toISOString(),
      expiresAt: null,
      lastUsedAt: existing ? existing.lastUsedAt : null,
      revokedAt: null,
      task: null,
      admin: true,
    });
  }
  const all = listGrants(db);
  for (let i = 0; i < all.length; i++) if (rules.grantPrunable(all[i], nowMs)) deleteGrant(db, all[i].credentialId);
}

/* ------------------------------------------------------------- envelopes */

function envelope(code, message, extra) {
  const body = { a2app: true, ok: false, code: code, message: message };
  const more = extra || {};
  for (const k in more) if (Object.prototype.hasOwnProperty.call(more, k)) body[k] = more[k];
  return body;
}

function fail(e, status, code, message, extra) {
  return e.json(status, envelope(code, message, extra));
}

/** The request body as plain JS. PocketBase hands it over as a Go map; a JSON
 *  round trip makes it the same shape the rules were written against. */
function bodyOf(e) {
  let raw;
  try {
    raw = e.requestInfo().body;
  } catch (_e) {
    raw = null;
  }
  if (raw === null || raw === undefined) return {};
  const plain = JSON.parse(JSON.stringify(raw));
  return plain && typeof plain === "object" && !Array.isArray(plain) ? plain : {};
}

function header(e, name) {
  const v = e.request.header.get(name);
  return v === undefined || v === null ? "" : String(v);
}

function queryParam(e, name) {
  const v = e.request.url.query().get(name);
  return v === undefined || v === null ? "" : String(v);
}

function readManifest() {
  try {
    return JSON.parse(toString($os.readFile(`${__hooks}/../../manifest.json`)));
  } catch (_e) {
    return null;
  }
}

function readDeclaredOperations() {
  try {
    return JSON.parse(toString($os.readFile(`${__hooks}/../../operations.json`))).operations || [];
  } catch (_e) {
    return [];
  }
}

/** The declaration an operation's name means, or null. One answer for whatever
 *  asks, so what a call is judged by is what it runs. */
function declaredOperation(decls, name) {
  let decl = null;
  for (let i = 0; i < decls.length; i++) if (decls[i].name === name) decl = decls[i];
  return decl;
}

/** The app-owned seam: `pb/pb_hooks/operations.js` exports `{ events, runners,
 *  handlers?, readOnly, ownedBy, capabilities, permissionsOf?, onTask?,
 *  accounts?, publicRoutes? }`. Absent is a valid app (no operations, no
 *  events); broken is reported. */
function appCode() {
  const none = (problem) => ({
    events: [], runners: {}, handlers: {}, readOnly: {}, ownedBy: {}, capabilities: {},
    permissionsOf: null, onTask: null, accounts: null, publicRoutes: [], problem: problem,
  });
  try {
    if (!$os.stat(`${__hooks}/operations.js`)) return none(null);
  } catch (_absent) {
    return none(null);
  }
  try {
    const mod = require(`${__hooks}/operations.js`);
    return {
      events: mod.events || [],
      runners: mod.runners || {},
      handlers: mod.handlers || {},
      readOnly: mod.readOnly || {},
      ownedBy: mod.ownedBy || {},
      capabilities: mod.capabilities || {},
      permissionsOf: typeof mod.permissionsOf === "function" ? mod.permissionsOf : null,
      onTask: typeof mod.onTask === "function" ? mod.onTask : null,
      accounts: mod.accounts || null,
      publicRoutes: mod.publicRoutes || [],
      problem: null,
    };
  } catch (err) {
    return none(String(err));
  }
}

/** The fields clients may not write, as `{ collection: [field, ...] }`: those
 *  the app declares read-only, and the field each owned collection records its
 *  owner in (`ownedBy`). PocketBase has no read-only flag for a field, so the
 *  app says it in operations.js, the same thing a schema's `readOnly: true`
 *  says on the other stacks. Describe publishes it, the fingerprint covers it,
 *  and the guard refuses a client write to it. */
function readOnlyOf(code) {
  const out = {};
  for (const name in code.readOnly) out[name] = code.readOnly[name].slice();
  for (const name in code.ownedBy) (out[name] = out[name] || []).push(code.ownedBy[name]);
  return out;
}

function readOnlyDeclared() {
  return readOnlyOf(appCode());
}

/** The declarations in operations.js that do not fit the app — an `ownedBy`
 *  naming no string field, a capability needing scopes the app does not declare,
 *  an operation run two ways, accounts kept in a collection that holds none.
 *  adapter-core refuses these at construction; here, like the rest of the app
 *  part, they are reported by describe (`entities` maps a collection to its
 *  protocol fields). */
function declarationProblems(code, entities, operations) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const shaped = {};
  for (const name in entities) shaped[name] = { fields: entities[name] };
  const declared = rules.declaredScopes(Object.keys(entities), operations.map((o) => o.name));
  const problems = rules.ownedByProblems(shaped, code.ownedBy).concat(rules.capabilityProblems(code.capabilities, declared));
  for (const name in code.handlers) if (code.runners[name]) problems.push(`operation "${name}" has both a runner and a handler`);
  const kept = keptAccounts();
  if (kept !== null) {
    let type = "";
    try {
      type = String($app.findCollectionByNameOrId(kept.collection).type);
    } catch (_missing) {
      type = "";
    }
    if (type !== "auth") problems.push(`accounts.collection "${kept.collection}" is not one of this app's auth collections`);
  }
  return problems;
}

function inconsistentAppPart(e, problems) {
  return e.json(500, inconsistentBody(problems));
}

function inconsistentBody(problems) {
  return {
    a2app: true,
    ok: false,
    code: "inconsistent_app_part",
    message: "The app's declarations are inconsistent and cannot be served.",
    problems: problems,
  };
}

/* ---------------------------------------------------------------- access */

/*
 * Who is calling, decided in the order spec/v0_2/auth.md §9 gives — the same
 * for PocketBase's own routes (`nativeGate`) and the adapter's (`authorize`):
 *
 *   host        a loopback name, or the host of A2APP_PUBLIC_URL. A page on
 *               evil.com whose DNS re-resolves to 127.0.0.1 is same-origin as
 *               far as the browser knows and sends no Origin on a GET; its
 *               Host header still says evil.com.
 *   app         X-A2App-App, when the caller says which app it means: a call
 *               for another app is refused (spec/v0_2/transports.md §5).
 *   origin      a foreign browser origin is refused.
 *   credential  X-A2App-Token, found by its SHA-256: unknown, revoked (or its
 *               task is over), expired, then whether its person may still act.
 *               It reaches its own scopes ∩ what its person may do now.
 *   session     multi-user: the account behind the session cookie, and a
 *               change must carry the app's own Origin (CSRF). Single-user:
 *               the app's own View, as the owner.
 *   nothing     single-user reads proceed as the owner; anything else is 401,
 *               `sign_in_required` when it came from the app's own page.
 *
 * What a principal may do — `permissionsOf` in operations.js, `*` by default —
 * is read on every request, never cached across requests. While operations.js
 * cannot load, nothing that depends on it is served (503 app_code_unavailable).
 */

/** What one request's access decision reads: the mode, the app code, and every
 *  scope the app declares (what `*` means). */
function accessEnv() {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  return {
    multiUser: isMultiUser(),
    code: appCode(),
    declared: rules.declaredScopes(entityNames(), readDeclaredOperations().map((o) => o.name)),
  };
}

function isMultiUser() {
  const manifest = readManifest();
  return !!manifest && manifest.authMode === "multi-user";
}

/** The entities: the app's base collections (PocketBase's own start with `_`). */
function entityNames() {
  const out = [];
  const collections = $app.findAllCollections("base");
  for (let i = 0; i < collections.length; i++) if (collections[i].name.indexOf("_") !== 0) out.push(collections[i].name);
  return out;
}

function callCtx(credentialId, agentName, info) {
  return { credentialId: credentialId, agentName: agentName, principal: info.id, role: info.role };
}

/** What a principal may do now (spec §3), expanded; null when it may do
 *  nothing — an unknown principal, or an account that is not active. */
function permissions(info, env) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (!info || !info.active) return null;
  const granted = env.code.permissionsOf
    ? env.code.permissionsOf({ id: info.id, name: info.name, role: info.role, active: info.active })
    : ["*"];
  return rules.expandScopes(Array.isArray(granted) ? granted : [], env.declared);
}

/** The X-A2App-Token this request presents, or "". */
function presentedToken(e) {
  return header(e, "X-A2App-Token") || header(e, "X-LUI-Token");
}

/**
 * The credential this request presents, checked: null when none was presented,
 * `{ refusal }` when it cannot be used, else the caller it makes — with the
 * account it acts for (null for the owner) and its effective scopes.
 */
function credentialOf(e, env) {
  return credentialFor(presentedToken(e), env);
}

/** The same for a token, however it was presented ("": none was). */
function credentialFor(token, env) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (token === "") return null;
  const db = $app.db();
  const grant = grantByTokenHash(db, $security.sha256(token));
  if (grant === null) {
    return { refusal: refusal(401, "credential_invalid", "This credential is not one this app issued.", { how: RENEW_HINT }) };
  }
  const nowMs = Date.now();
  const state = rules.grantRefusal(grant, grant.task === null ? null : loadTask(db, grant.task), nowMs);
  if (state === "credential_revoked") return { refusal: refusal(401, state, "This credential was revoked.", { how: RENEW_HINT }) };
  if (state === "token_expired") {
    return { refusal: refusal(401, state, `This credential expired at ${grant.expiresAt}.`, { how: RENEW_HINT }) };
  }
  if (env.code.problem !== null) return { refusal: codeUnavailable(env.code.problem) };
  const account = grant.principal !== OWNER && env.multiUser ? accountById(grant.principal) : null;
  const info = grant.principal === OWNER ? OWNER_INFO : account ? infoOf(account) : null;
  const allowed = permissions(info, env);
  if (allowed === null) {
    return { refusal: refusal(401, "principal_inactive", "The person this credential acts for is no longer active.") };
  }
  if (rules.lastUsedDue(grant, nowMs)) {
    grant.lastUsedAt = new Date(nowMs).toISOString();
    putGrant(db, grant);
  }
  return {
    ctx: callCtx(grant.credentialId, grant.agentName, info),
    held: rules.intersectScopes(rules.expandScopes(grant.scopes, env.declared), allowed),
    grant: grant,
    account: account,
  };
}

/** The signed-in account behind this request's session cookie, if it is still
 *  active (a deactivated account's sessions stop on its next request). On an app
 *  that keeps its own accounts, the account PocketBase signed in, active or not:
 *  the app has a page for someone it has not let in yet. `key` is the session's,
 *  null for the app's own sign-in. */
function sessionOf(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const kept = keptAccounts();
  if (kept !== null) return e.auth && e.auth.collection().name === kept.collection ? { key: null, account: e.auth } : null;
  const secret = rules.parseCookies(header(e, "Cookie"))[sessionCookieName()];
  if (!secret) return null;
  const db = $app.db();
  const key = $security.sha256(secret);
  const session = rowBody(db, "_a2app_sessions", key);
  if (session === null) return null;
  if (Date.parse(session.expiresAt) <= Date.now()) {
    deleteRow(db, "_a2app_sessions", key);
    return null;
  }
  const account = accountById(session.principal);
  return account && account.getBool("active") ? { key: key, account: account } : null;
}

/**
 * The caller, or `{ refusal }`. `held` is the caller's effective scopes, or
 * "anonymous" for an uncredentialled read on a single-user app, which the scope
 * check does not apply to. `account` is the `users` record it acts for.
 */
function resolve(e, isWrite, env) {
  if (originOf(e) === "foreign") return { refusal: FOREIGN_ORIGIN };
  const presented = credentialOf(e, env);
  if (presented !== null) return presented;
  if (env.multiUser) {
    const session = sessionOf(e);
    if (session === null) return { refusal: unauthenticated(e, true, "This app needs a credential.") };
    if (isWrite && session.key !== null && originOf(e) !== "own") return { refusal: CROSS_SITE_CHANGE };
    if (env.code.problem !== null) return { refusal: codeUnavailable(env.code.problem) };
    const info = infoOf(session.account);
    if (!info.active) return { refusal: refusal(403, "principal_inactive", "Your account in this app is not active.") };
    return { ctx: callCtx("session", null, info), held: permissions(info, env) || [], grant: null, account: session.account };
  }
  // The app's own View is trusted as the owner. A browser sends Origin only on
  // a change; on a read it marks the request with Sec-Fetch-Site, which a web
  // page cannot forge. A local program can, but on this mode it already reads
  // everything without a credential, so only a change needs the Origin.
  if (originOf(e) === "own" || (!isWrite && fromOwnPage(e))) {
    if (env.code.problem !== null) return { refusal: codeUnavailable(env.code.problem) };
    return { ctx: callCtx("ui", null, OWNER_INFO), held: permissions(OWNER_INFO, env) || [], grant: null, account: null };
  }
  if (isWrite) return { refusal: unauthenticated(e, false, "This write requires an agent credential.") };
  return { ctx: callCtx("anonymous", null, OWNER_INFO), held: "anonymous", grant: null, account: null };
}

/**
 * The adapter's routes: host, then the caller, then the scope. Returns the
 * call context `{ credentialId, agentName, principal, role }`, or null once the
 * refusal has been written — the caller must then return without writing
 * anything else. (`e.json` returns nothing to pass along, so a refusal cannot
 * be handed back as a value.)
 */
function authorize(e, opts) {
  const caller = authorizeCaller(e, opts);
  return caller === null ? null : caller.ctx;
}

/** `authorize`, answering the whole caller (`{ ctx, held, grant, account }`). */
function authorizeCaller(e, opts) {
  const caller = callerOf(e, opts.isWrite);
  if (caller === null) return null;
  if (opts.scope && caller.held !== "anonymous" && caller.held.indexOf(opts.scope) === -1) return deny(e, insufficientScope(opts.scope));
  return caller;
}

/** An issued agent credential: its destructive calls wait for a person. A
 *  person's own call (their session, the app's View, the admin credential the
 *  host's tools use) is the person acting, and runs. */
function isAgent(caller) {
  return !!caller.grant && caller.grant.admin !== true;
}

/** Host, then the caller: what `resolve` found (`{ ctx, held, grant, account }`),
 *  or null once the refusal has been written. The task routes read the grant
 *  as well as the context, since a task credential reaches only its own task. */
function callerOf(e, isWrite) {
  const hostRefusal = refuseHost(e);
  if (hostRefusal) return deny(e, hostRefusal);
  const caller = resolve(e, isWrite, accessEnv());
  return caller.refusal ? deny(e, caller.refusal) : caller;
}

/**
 * The caller as a manager of accounts and credentials (spec §2.4): a signed-in
 * person, the app's own View on a single-user app, or the admin credential —
 * never an agent's delegated credential. `{ principal, role }`, or null once
 * the refusal has been written.
 */
function managerOf(e, write) {
  const env = accessEnv();
  const caller = resolve(e, write, env);
  if (caller.refusal) return deny(e, caller.refusal);
  if (caller.grant) {
    if (!caller.grant.admin) return deny(e, refusal(403, "not_a_manager", "An agent's credential cannot manage accounts or credentials."));
    return { principal: OWNER, role: "owner" };
  }
  if (caller.ctx.credentialId === "anonymous") return deny(e, unauthenticated(e, env.multiUser, "Managing this app needs a credential."));
  return { principal: caller.ctx.principal, role: caller.ctx.role };
}

/**
 * The same rule in front of PocketBase's OWN routes — records, realtime, file
 * downloads, batch — which never pass through `authorize`. PocketBase serves
 * those itself and decides what each caller sees with collection rules
 * evaluated against `e.auth`, so this is where the caller becomes `e.auth`:
 *
 *   an account (its session, or a credential acting for it)
 *               that `users` record — the collection rules decide what it sees;
 *   the owner (the admin credential, or one minted for `owner`)
 *               the app's superuser, the one pb-serve.mjs ensures from
 *               `.superuser`: the owner sees everything;
 *   the single-user View, an anonymous single-user read
 *               nobody, as before: the starter's rules are public there.
 *
 * The app's OWN routes under /api (`routerAdd` in its hooks) are held to the
 * same caller check, since nothing else is in front of them. One that takes no
 * credential of ours (a webhook, a calendar feed) is listed in operations.js
 * under `publicRoutes`.
 *
 * Before that, the caller's scopes are enforced here, as they are on every
 * adapter route: `data:<collection>:read` for record and file reads,
 * `data:<collection>:write` for record writes and for every request in a
 * batch. Realtime is for signed-in people, not agent credentials: its
 * subscriptions are not per-scope. A signed-in superuser — the PocketBase
 * dashboard, by its own Authorization header — passes as itself. Auth
 * endpoints carry their own credentials and only get the host and origin
 * checks; the accounts migration turns off sign-in on `users`, so the
 * adapter's session is the only way in. An app that keeps its own accounts
 * signs people in there itself, and `keptPerson` says what that changes.
 *
 * The adapter's own routes get the host, app and origin checks here too
 * (identity and describe would otherwise answer a rebound Host); their handlers
 * decide the caller with `authorize`. The static View passes untouched. The MCP
 * endpoint is one of them, so the `Authorization` a harness sends there is never
 * taken for a PocketBase login: only `mcp` reads it, as an A2App credential.
 *
 * Last, a record write whose Idempotency-Key was already applied is refused here,
 * once the caller is known and before PocketBase or the guard look at it.
 *
 * This middleware wraps the whole request, so a realtime connection holds a
 * hook runtime for as long as it is open; pb-serve.mjs sizes the pool for it.
 */
function nativeGate(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  // Who may embed the app's pages: every response says, the View's own files
  // (which PocketBase serves itself) included. pb-serve.mjs refused a bad value.
  e.response.header().set("Content-Security-Policy", "frame-ancestors " + rules.frameAncestorsOf($os.getenv("A2APP_FRAME_ANCESTORS")));
  const method = String(e.request.method || "GET").toUpperCase();
  if (method === "OPTIONS") return e.next(); // CORS preflight: --origins answers it
  const path = String(e.request.url.path || "");
  // The View's page names its files by their content, so a browser that kept an
  // old page would keep asking for a build that is gone: it checks every time.
  if (path.indexOf("/api/") !== 0 && /(^|\/)([^./]*|[^/]*\.html?)$/i.test(path)) e.response.header().set("Cache-Control", "no-cache");
  const isWrite = method !== "GET" && method !== "HEAD";
  let kind = null;
  if (RECORDS_PATH.test(path)) kind = isWrite ? "write" : "read";
  else if (path === "/api/realtime") kind = "realtime";
  else if (path.indexOf("/api/files/") === 0) kind = "read";
  else if (path === "/api/batch") kind = "write";
  else if (path.indexOf("/api/collections/") === 0) kind = "auth";
  else if (path === "/api/_a2app" || path.indexOf("/api/_a2app/") === 0 || path === rules.AUTH.ACCOUNT_URL || isOperation(path)) kind = "adapter";
  else if (path.indexOf("/api/") === 0 && !POCKETBASE_API.test(path)) kind = "app";
  if (kind === null) return e.next();
  // Open to anyone, as the app says: a webhook or a feed carries what it needs
  // in its own address, and is not sent by the app's pages.
  if (kind === "app" && rules.routeListed(appCode().publicRoutes, path)) {
    const elsewhere = refuseHost(e);
    return elsewhere ? failWith(e, elsewhere) : logged(e);
  }

  const early = refuseHost(e) || refuseApp(e, path) || (originOf(e) === "foreign" ? FOREIGN_ORIGIN : null);
  if (early) return failWith(e, early);
  if (kind === "adapter" || kind === "auth") return e.next();

  if (presentedToken(e) === "" && e.hasSuperuserAuth()) {
    e.set(DASHBOARD, true);
    return kind === "app" ? logged(e) : e.next();
  }
  if (presentedToken(e) === "" && keptAccounts() !== null) return keptPerson(e, kind, isWrite);

  const caller = resolve(e, isWrite, accessEnv());
  if (caller.refusal) return failWith(e, caller.refusal);
  if (kind === "realtime" && caller.grant) {
    return failWith(e, refusal(403, "insufficient_scope", "Realtime is for signed-in people: an agent credential reads records through the records API, where its scopes apply."));
  }
  if (caller.held !== "anonymous") {
    const needed = requiredScopes(e, kind, path);
    for (let i = 0; i < needed.length; i++) if (caller.held.indexOf(needed[i]) === -1) return failWith(e, insufficientScope(needed[i]));
  }
  if (kind === "app" && caller.grant && caller.grant.scopes.indexOf("*") === -1) {
    return failWith(e, refusal(403, "insufficient_scope", "This is one of the app's own routes. It names no scope, so only a credential for everything may use it: run the app's declared operations instead.", { required: "*" }));
  }
  const unusable = actAs(e, caller);
  if (unusable !== null) return failWith(e, unusable);
  noteCaller(e, caller.ctx);
  if (kind === "app") return logged(e);
  const keyed = kind === "write" ? keyOf(e, method, path) : null;
  if (keyed !== null) {
    const held = keyHolder($app.db(), keyed);
    if (held !== null) return duplicateRecord(e, held);
    e.set(KEYED_WRITE, JSON.stringify(keyed));
  }
  return e.next();
}

const RECORDS_PATH = /^\/api\/collections\/([^/]+)\/records(\/|$)/;
/** PocketBase's own API beside the paths nativeGate names. Its collections,
 *  settings, SQL console, logs and backups are for its superuser signed in to the
 *  dashboard, which PocketBase checks itself. They must never be taken for routes
 *  of the app's own: `actAs` makes the owner's agent a superuser there, and it
 *  would then have the whole database, past every scope, guard and approval. The
 *  list is this PocketBase line's; test/own-code.mjs reads the binary for others. */
const POCKETBASE_API = /^\/api\/(collections|settings|sql|logs|backups|crons|health|oauth2-redirect)(\/|$)/;

/** Whether this is a declared operation's address, which `runOperation` answers
 *  and authorizes. Anything else under /api/ops is a route of the app's own. */
function isOperation(path) {
  const at = path.match(/^\/api\/ops\/([^/]+)$/);
  return at !== null && declaredOperation(readDeclaredOperations(), decodeSegment(at[1])) !== null;
}

function decodeSegment(text) {
  try {
    return decodeURIComponent(text);
  } catch (_malformed) {
    return text;
  }
}

/** Make the caller PocketBase's `e.auth`, which collection rules and the app's
 *  own code read: the account it acts for, or the app's superuser for a
 *  credential acting for the owner. A caller with neither (the single-user View,
 *  an anonymous read) leaves it as PocketBase found it. A refusal, or null. */
function actAs(e, caller) {
  if (caller.account) e.auth = caller.account;
  else if (caller.grant) {
    const superuser = ownerAuth();
    if (superuser === null) return NO_OWNER;
    e.auth = superuser;
  }
  return null;
}

const CALLER = "a2app.caller";

/** Keep who is calling on the request, for the app's own code (`caller`). As
 *  text: PocketBase runs each handler in a runtime of its own. */
function noteCaller(e, ctx) {
  const person = ["ui", "session", "anonymous"].indexOf(ctx.credentialId) !== -1;
  e.set(CALLER, JSON.stringify(Object.assign({}, ctx, { agent: !person })));
}

/**
 * Who makes this request, for the app's own code: what a runner is handed as
 * `ctx`, with `agent`, which is true when a credential makes the call: an
 * agent's, or the app's own token, which the host's tools use. A call someone
 * approved is still the agent's. Null where there is no such caller: outside a
 * request, in the dashboard, and in a route or a record hook for a person on an
 * app that keeps its own accounts, whose record is `e.auth`.
 *
 * Ask this rather than compare the token a request carries: an agent may hold a
 * credential of its own, and an approved call comes with the request of the
 * person who approved it, which carries none.
 */
function caller(e) {
  const kept = e.get(CALLER);
  return typeof kept === "string" && kept !== "" ? JSON.parse(kept) : null;
}

const NO_OWNER = { status: 503, code: "owner_unavailable", message: "The app's superuser (.superuser) cannot be found, so a credential acting for the owner cannot be served.", extra: {} };

/**
 * A request with no agent credential, on an app that keeps its own accounts.
 * PocketBase has read the person's sign-in into `e.auth`, and the app's own
 * collection rules and code decide what they get, as they were written to: that
 * includes someone waiting to be let in, and on PocketBase's routes someone on
 * the app's own page with no account yet, who is signing in or up. What is
 * refused here is a program that shows neither a sign-in nor a credential, and
 * any use of the app's own routes by nobody.
 *
 * The sign-in travels in a header that no other site can make a browser send, so
 * unlike a session cookie it needs no Origin to prove where it came from.
 */
function keptPerson(e, kind, isWrite) {
  if (!e.auth && (kind === "app" || !(isWrite ? originOf(e) === "own" : fromOwnPage(e)))) {
    return failWith(e, unauthenticated(e, true, "This app needs a credential."));
  }
  return kind === "app" ? logged(e) : e.next();
}

/** Run one of the app's own routes. PocketBase answers a handler that throws with
 *  a general error and says nothing in the log, so what broke is said here. */
function logged(e) {
  try {
    return e.next();
  } catch (err) {
    const status = err && typeof err.status === "number" ? err.status : 500;
    if (status >= 500) console.error(`a2app: ${e.request.method} ${e.request.url.path} failed: ${err && err.message ? err.message : err}`);
    throw err;
  }
}

/** The scopes a request to PocketBase's own routes needs. A collection that
 *  does not exist needs none: PocketBase answers it with a 404. */
function requiredScopes(e, kind, path) {
  const scopes = [];
  const need = (idOrName, access) => {
    const name = collectionName(idOrName);
    if (name !== null) scopes.push(`data:${name}:${access}`);
  };
  const records = path.match(RECORDS_PATH);
  const file = path.match(/^\/api\/files\/([^/]+)\//);
  if (records) need(records[1], kind === "write" ? "write" : "read");
  else if (file) need(file[1], "read");
  else if (path === "/api/batch") {
    const requests = bodyOf(e).requests;
    for (let i = 0; Array.isArray(requests) && i < requests.length; i++) {
      const url = String((requests[i] && requests[i].url) || "").split("?")[0];
      const sub = url.match(RECORDS_PATH);
      if (sub) need(sub[1], "write");
    }
  }
  return scopes;
}

/** A collection's name from the id or name a route was given, or null. */
function collectionName(idOrName) {
  try {
    return $app.findCachedCollectionByNameOrId(idOrName).name;
  } catch (_missing) {
    return null;
  }
}

/** The superuser pb-serve.mjs ensures from `.superuser`: who the owner is to
 *  PocketBase's collection rules. */
function ownerAuth() {
  try {
    const su = JSON.parse(toString($os.readFile(`${__hooks}/../../.superuser`)));
    return $app.findAuthRecordByEmail("_superusers", String(su.email));
  } catch (_missing) {
    return null;
  }
}

const FOREIGN_ORIGIN = { status: 403, code: "forbidden_origin", message: "Refused: request Origin is not this app's own.", extra: {} };
/** A signed-in change must come from this app's own page (CSRF, spec §4). */
const CROSS_SITE_CHANGE = { status: 403, code: "forbidden_origin", message: "A signed-in change must come from this app's own page.", extra: {} };

function refusal(status, code, message, extra) {
  return { status: status, code: code, message: message, extra: extra || {} };
}

function insufficientScope(scope) {
  return refusal(403, "insufficient_scope", `This credential does not hold ${scope}.`, { required: scope });
}

function codeUnavailable(problem) {
  return refusal(503, "app_code_unavailable", `Requests are paused (app_code_unavailable): pb/pb_hooks/operations.js could not be loaded (${problem}).`);
}

/** No usable caller: from the app's own page on a multi-user app, the person is
 *  asked to sign in; anything else is told how to get a credential. */
function unauthenticated(e, multiUser, message) {
  if (multiUser && fromOwnPage(e)) return refusal(401, "sign_in_required", "Sign in to use this app.", { signInUrl: signInUrl() });
  return refusal(401, "agent_token_required", message, { how: CREDENTIAL_HINT });
}

/** Whether a request came from one of the app's own pages. Only ever used to
 *  pick which 401 to send, on a single-user app to trust a View read, and on one
 *  with its own accounts to let its page read before anyone has signed in, held to
 *  the app's collection rules — a browser marks same-origin fetches, GETs included, with Sec-Fetch-Site. */
function fromOwnPage(e) {
  return originOf(e) === "own" || header(e, "Sec-Fetch-Site") === "same-origin";
}

/** A refusal if the Host is not one this app answers to, else null: a loopback
 *  name, or the host of A2APP_PUBLIC_URL. */
function refuseHost(e) {
  const host = String(e.request.host || "").toLowerCase();
  const name = hostnameOf(host);
  const pub = publicOrigin();
  if (isLoopbackName(name) || (pub !== "" && name === hostnameOf(pub.slice(pub.indexOf("//") + 2)))) return null;
  return refusal(403, "forbidden_host", `Refused: this app answers only on its own host, not "${host}".`);
}

/** A refusal if the caller says it means another app (X-A2App-App), else null.
 *  Identity answers whatever is named, since it is how a caller learns the id;
 *  the account page is a person's, not the protocol's. */
function refuseApp(e, path) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const meant = header(e, "X-A2App-App");
  if (meant === "" || path === "/api/_a2app" || path === rules.AUTH.ACCOUNT_URL) return null;
  const manifest = readManifest();
  const actual = manifest && typeof manifest.id === "string" ? manifest.id : "";
  if (meant === actual) return null;
  return refusal(409, "app_mismatch", `This call is for app "${meant}", and the app here is "${actual}".`, { expected: meant, actual: actual });
}

/** "none" (a program, or a same-origin GET), "own" (this app's View) or "foreign".
 *  The View is reached on loopback (`http://<Host>`) or at the public URL. */
function originOf(e) {
  const origin = header(e, "Origin").toLowerCase();
  if (origin === "") return "none";
  const host = String(e.request.host || "").toLowerCase();
  if (origin === publicOrigin()) return "own";
  return isLoopbackName(hostnameOf(host)) && origin === `http://${host}` ? "own" : "foreign";
}

/** The origin people and agents reach the app at, normalized by pb-serve.mjs
 *  (which refuses an unsafe one before PocketBase starts), or "". */
function publicOrigin() {
  return String($os.getenv("A2APP_PUBLIC_URL") || "").toLowerCase();
}

/** Where this app is reached, for links handed to a person (an invite, a device
 *  approval). The Host header has passed the host check by now. */
function publicLink(e) {
  return publicOrigin() || `http://${String(e.request.host || "")}`;
}

/** The host name in a Host value: `name`, `name:port`, or `[v6]:port`. */
function hostnameOf(host) {
  return host.indexOf("[") === 0 ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
}

function isLoopbackName(name) {
  if (name === "localhost" || name === "[::1]") return true;
  const parts = name.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (parts[i] === "" || !Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

function failWith(e, r) {
  return fail(e, r.status, r.code, r.message, r.extra);
}

/** Write a refusal and return null, which tells the caller to stop. */
function deny(e, r) {
  failWith(e, r);
  return null;
}

/* ----------------------------------------------------------------- store */

function rows(db, sql, params, shape) {
  const out = arrayOf(new DynamicModel(shape));
  db.newQuery(sql).bind(params || {}).all(out);
  return out;
}

function loadTask(db, id) {
  const found = rows(db, "SELECT body FROM _a2app_tasks WHERE id = {:id}", { id: id }, { body: "" });
  return found.length ? JSON.parse(found[0].body) : null;
}

function saveTask(db, task) {
  db.newQuery("UPDATE _a2app_tasks SET status = {:status}, body = {:body} WHERE id = {:id}")
    .bind({ id: task.id, status: task.status, body: JSON.stringify(task) })
    .execute();
}

/* Keyed tables — sessions, invites, device requests — hold one JSON body per
 * key, the key being the SHA-256 of the secret that finds the row. `table` is
 * always one of the names in ensureStore, never caller input. */

function rowBody(db, table, key) {
  const found = rows(db, `SELECT body FROM ${table} WHERE key = {:key}`, { key: key }, { body: "" });
  return found.length ? JSON.parse(found[0].body) : null;
}

function putRowBody(db, table, key, body) {
  db.newQuery(`INSERT OR REPLACE INTO ${table} (key, body) VALUES ({:key}, {:body})`).bind({ key: key, body: JSON.stringify(body) }).execute();
}

/** Delete one row; returns how many went, so a single-use row is used once. */
function deleteRow(db, table, key) {
  return db.newQuery(`DELETE FROM ${table} WHERE key = {:key}`).bind({ key: key }).execute().rowsAffected();
}

function allRows(db, table) {
  const found = rows(db, `SELECT key, body FROM ${table}`, {}, { key: "", body: "" });
  const out = [];
  for (let i = 0; i < found.length; i++) out.push({ key: found[i].key, body: JSON.parse(found[i].body) });
  return out;
}

/* Grants (spec/v0_2/auth.md §2.1): one row per credential, found by the hex
 * SHA-256 of its token. No token is ever stored. */

function grantByTokenHash(db, tokenHash) {
  const found = rows(db, "SELECT body FROM _a2app_grants WHERE token_hash = {:hash}", { hash: tokenHash }, { body: "" });
  return found.length ? JSON.parse(found[0].body) : null;
}

function grantById(db, credentialId) {
  const found = rows(db, "SELECT body FROM _a2app_grants WHERE credential_id = {:id}", { id: credentialId }, { body: "" });
  return found.length ? JSON.parse(found[0].body) : null;
}

function putGrant(db, grant) {
  db.newQuery("INSERT OR REPLACE INTO _a2app_grants (credential_id, token_hash, body) VALUES ({:id}, {:hash}, {:body})")
    .bind({ id: grant.credentialId, hash: grant.tokenHash, body: JSON.stringify(grant) })
    .execute();
}

function deleteGrant(db, credentialId) {
  db.newQuery("DELETE FROM _a2app_grants WHERE credential_id = {:id}").bind({ id: credentialId }).execute();
}

function listGrants(db) {
  const found = rows(db, "SELECT body FROM _a2app_grants", {}, { body: "" });
  const out = [];
  for (let i = 0; i < found.length; i++) out.push(JSON.parse(found[i].body));
  return out;
}

/** 256 random bits, base64url (43 characters): a token, session, invite or
 *  device code. Returned once; only its SHA-256 is kept. */
function newSecret() {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  return $security.randomStringWithAlphabet(42, rules.SECRET_ALPHABET) + $security.randomStringWithAlphabet(1, rules.SECRET_LAST_ALPHABET);
}

/** `XXXX-XXXX` from the user-code alphabet: a device request's user code, or
 *  the confirmation code its approval issues. */
function newUserCode() {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  return rules.formatUserCode($security.randomStringWithAlphabet(8, rules.USER_CODE_ALPHABET));
}

/** An id that is not a secret: `prefix_` + 64 random bits, hex. */
function newId(prefix) {
  return `${prefix}_${$security.randomStringWithAlphabet(16, "0123456789abcdef")}`;
}

/**
 * Issue a credential (spec §2): a token returned once, its SHA-256 stored, bound
 * to one principal, always expiring. `input` is { principal, agentName, scopes,
 * expiresInSeconds, task? }. Every credential this app issues is made here.
 */
function mintCredential(db, input) {
  const token = "a2a_" + newSecret();
  const nowMs = Date.now();
  const grant = {
    credentialId: newId("cred"),
    tokenHash: $security.sha256(token),
    principal: input.principal,
    agentName: input.agentName,
    scopes: input.scopes,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + input.expiresInSeconds * 1000).toISOString(),
    lastUsedAt: null,
    revokedAt: null,
    task: input.task || null,
    admin: false,
  };
  putGrant(db, grant);
  return { token: token, grant: grant };
}

/** Return abandoned claims to the queue (or fail them, once exhausted). Read
 *  first without a transaction: on almost every poll nothing is due, and a poll
 *  should not take the write lock to find that out. */
function sweep(app) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const Q = rules.QUEUE;
  const nowMs = Date.now();
  const working = rows(app.db(), "SELECT body FROM _a2app_tasks WHERE status = 'working'", {}, { body: "" });
  const due = [];
  for (let i = 0; i < working.length; i++) {
    const t = JSON.parse(working[i].body);
    if (rules.sweepTask(t, nowMs, Q.TASK_TIMEOUT_MS, Q.TASK_MAX_DELIVERIES)) due.push(t.id);
  }
  if (due.length === 0) return;
  const moved = [];
  app.runInTransaction((tx) => {
    for (let i = 0; i < due.length; i++) {
      // Re-read inside the transaction: a heartbeat may have landed since.
      const current = loadTask(tx.db(), due[i]);
      const swept = current && rules.sweepTask(current, Date.now(), Q.TASK_TIMEOUT_MS, Q.TASK_MAX_DELIVERIES);
      if (swept) {
        saveTask(tx.db(), swept);
        moved.push(swept);
      }
    }
  });
  for (let i = 0; i < moved.length; i++) taskMoved(moved[i], null);
}

/**
 * Tell the app that one of its tasks moved: claimed, reported on, finished,
 * canceled, or taken back from a run that went quiet. `onTask(task, a2app)` in
 * operations.js is how an app keeps a record of its own in step with the work it
 * asked for, whether or not a page is open to follow it.
 *
 * It runs after the move is saved, in a transaction of its own, so what the app
 * does about a move cannot undo it: one that throws is logged, and what it wrote is
 * rolled back. (With `tx` it runs inside that one, as a runner that looks at a task
 * may find it abandoned; there, what it wrote before it threw stays.)
 */
function taskMoved(task, tx) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const code = appCode();
  if (code.onTask === null) return;
  const tell = (app) => code.onTask(rules.taskWire(task), runnerHandle(app, { principal: task.request.principal }, runEnv(code)));
  try {
    if (tx) tell(tx);
    else inTransaction(tell);
  } catch (err) {
    console.error(`a2app: onTask in pb/pb_hooks/operations.js threw on ${task.id} (${task.status}): ${err && err.message ? err.message : err}`);
  }
}

/**
 * Emit a declared event and, when `capability` is given, queue a task for an
 * agent. The same occurrence (type, capability, payload, who asked) joins its
 * task while that task is open; once it is completed, failed or canceled, it
 * queues a new one. `principal` is who asked (spec/v0_2/auth.md §6.1): the
 * caller of the operation that fires it, null for work the app queues on its
 * own; the agent that takes the task acts as them. `app` is the app (or the
 * transaction) to write through; `env` is what `triggerEnv()` read, so a runner
 * that fires many times reads it once.
 *
 * An event that declares a payload or limits is held to them first, and one that
 * does not fit is refused as an operation refuses (`operationError`). How often
 * it was emitted is read from the event log, so an emission that is rolled back
 * does not count and a restart forgets nothing.
 */
function triggerWith(app, env, type, payload, capability, principal) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (typeof type !== "string" || type === "") throw new Error("trigger needs an event type");
  if (!rules.eventDeclared(env.events, type)) {
    throw new Error(`event type "${type}" is not declared (add it to \`events\` in pb/pb_hooks/operations.js)`);
  }
  const plain = payload === undefined || payload === null ? {} : JSON.parse(JSON.stringify(payload));
  const appId = env.appId;
  const now = new Date().toISOString();
  const hex = "0123456789abcdef";

  const db = app.db();
  const declared = rules.declaredEvent(env.events, type);
  if (declared !== null) {
    const refused = rules.eventRefusal(declared, plain, rules.eventLimited(declared) ? recentEvents(db, type) : [], Date.now());
    if (refused !== null) throw operationError(refused.status, refused.code, refused.message, refused.extra);
  }
  const event = { id: "evt_" + $security.randomStringWithAlphabet(16, hex), app: appId, type: type, payload: plain, createdAt: now };
  db.newQuery("INSERT INTO _a2app_events (id, body) VALUES ({:id}, {:body})")
    .bind({ id: event.id, body: JSON.stringify(event) })
    .execute();
  db.newQuery("DELETE FROM _a2app_events WHERE seq <= (SELECT MAX(seq) FROM _a2app_events) - {:keep}")
    .bind({ keep: rules.QUEUE.EVENT_RETENTION })
    .execute();

  let taskId = null;
  if (typeof capability === "string" && capability !== "") {
    const dedup = "sha256:" + $security.sha256(rules.occurrenceText(type, capability, plain, principal));
    const existing = rows(db, "SELECT id, status FROM _a2app_tasks WHERE dedup = {:dedup}", { dedup: dedup }, { id: "", status: "" });
    if (existing.length && rules.OPEN_TASK.indexOf(existing[0].status) !== -1) {
      taskId = existing[0].id;
    } else {
      // A finished task gives its key up to the new one: the key is unique,
      // and it is the open task a repeated request joins.
      if (existing.length) {
        db.newQuery("UPDATE _a2app_tasks SET dedup = NULL WHERE id = {:id}").bind({ id: existing[0].id }).execute();
      }
      const task = rules.newTask({
        id: "tsk_" + $security.randomStringWithAlphabet(16, hex),
        app: appId, event: event.id, capability: capability, payload: plain, principal: principal, dedupKey: dedup, now: now,
      });
      db.newQuery("INSERT INTO _a2app_tasks (id, status, dedup, body) VALUES ({:id}, {:status}, {:dedup}, {:body})")
        .bind({ id: task.id, status: task.status, dedup: dedup, body: JSON.stringify(task) })
        .execute();
      taskId = task.id;
    }
  }
  return { eventId: event.id, taskId: taskId };
}

/** When this type was emitted in the past hour, in ms, newest first. */
function recentEvents(db, type) {
  const found = rows(
    db,
    "SELECT json_extract(body, '$.createdAt') AS at FROM _a2app_events WHERE json_extract(body, '$.type') = {:type} AND json_extract(body, '$.createdAt') > {:since} ORDER BY seq DESC",
    { type: type, since: new Date(Date.now() - 60 * 60 * 1000).toISOString() },
    { at: "" },
  );
  const out = [];
  for (let i = 0; i < found.length; i++) out.push(Date.parse(found[i].at));
  return out;
}

/** `fn(tx)` in one transaction, answering what it answers. A JS exception that
 *  crosses runInTransaction comes back as a Go error without its fields, so it
 *  is carried around it. */
function inTransaction(fn) {
  let answer = null;
  let thrown = null;
  try {
    $app.runInTransaction((tx) => {
      try {
        answer = fn(tx);
      } catch (err) {
        thrown = { err: err };
        throw new Error("a2app: rolled back");
      }
    });
  } catch (err) {
    if (thrown === null) throw err;
  }
  if (thrown !== null) throw thrown.err;
  return answer;
}

/** The declared event types and the app id, read from disk once per call site. */
function triggerEnv() {
  const manifest = readManifest();
  return { events: appCode().events, appId: manifest && manifest.id ? String(manifest.id) : "" };
}

/** `trigger` for code outside an operation (a record hook, a cron job). Inside
 *  an operation, use the `a2app.trigger` the runner is handed instead. Work
 *  queued this way is the app's own: nobody asked for it, so it runs as the
 *  owner.
 *
 *  It runs in a transaction of its own, so the event and its task land together
 *  or not at all. Code already inside a transaction passes it as `txApp`:
 *  opening a second one there would wait forever on the first, because
 *  PocketBase writes through a single connection.
 *
 *  A hook that knows who asked (`e.auth` of the request that saved the record)
 *  passes their account id as `principal`, and the task is theirs. What the
 *  event's declaration refuses is thrown as an ApiError, which a request hook
 *  answers its request with. */
function trigger(type, payload, capability, txApp, principal) {
  const fire = (tx) => triggerWith(tx, triggerEnv(), type, payload, capability, principal || null);
  try {
    return txApp ? fire(txApp) : inTransaction(fire);
  } catch (err) {
    if (err && err.a2appOperationError) throw new ApiError(err.status, `${err.message} (${err.code})`, {});
    throw err;
  }
}

/* ------------------------------------------------------------ operations */

/**
 * POST /api/ops/{name}: guard the arguments, then run the app's own runner from
 * `pb/pb_hooks/operations.js`: once, or once per item when the call passes
 * `items` and the operation declares no `items` of its own. A destructive call by
 * an agent's issued credential does not run here: it opens a request a person
 * decides (spec/v0_2/approvals.md; see `viaApproval`).
 *
 * Each run happens inside ONE transaction with everything it writes (records
 * through `a2app.app`, tasks through `a2app.trigger`), so a run either happened
 * or did not: a runner that throws leaves no half-written record and no task
 * queued for work that never started. In a batch each item is its own run, in
 * order, and the first that fails stops the rest.
 *
 * An operation listed under `handlers` instead is run by a PocketBase route
 * handler the app already has (_a2app_handlers.js). Every check above is the
 * same; the run is not a transaction.
 */
function runOperation(e, name) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const decls = readDeclaredOperations();
  const decl = declaredOperation(decls, name);
  if (!decl) return fail(e, 404, "unknown_operation", `No declared operation "${name}".`);

  const caller = authorizeCaller(e, { scope: `op:${name}`, isWrite: decl.readOnly !== true });
  if (caller === null) return;
  const ctx = caller.ctx;
  const args = bodyOf(e);

  // Guard every call before anything acts on any, and before a person is
  // asked: nobody is asked to approve a call that cannot run.
  const made = rules.callsOf(decl.params || {}, args);
  if (made.refusal) return failWith(e, made.refusal);
  const refused = rules.guardCalls(decl.params || {}, made.calls, made.batch, new Date().toISOString());
  if (refused !== null) return e.json(400, refused);

  // Idempotency, as adapter-core: a retried call carrying a key that already
  // ran is a 409, not a second run. Checked before a person is asked; checked
  // again inside the run's transaction, where it counts.
  const idemKey = header(e, "Idempotency-Key");
  if (idemKey !== "" && idempotencySeen($app.db(), `op:${name}`, idemKey)) return duplicateRequest(e, name);

  const code = appCode();
  if (code.problem !== null) return sendReply(e, codeFailure(code));
  const work = workOf(code, name);
  if (work === null) return noRunner(e, name);
  const env = runEnv(code);
  // A handler reads its caller from the request.
  if (work.handler !== null || (decl.preview !== undefined && code.handlers[decl.preview])) {
    const unusable = actAs(e, caller);
    if (unusable !== null) return failWith(e, unusable);
  }

  // Whether it applies to its record now, as the record's screen says: a caller
  // over any transport gets the one answer. After the replay check, so a
  // repeated call that already ran is told that; before anyone is asked.
  for (let i = 0; i < made.calls.length; i++) {
    const blocked = blockedHere(e, decl, made.calls[i], ctx, code, caller.held);
    if (blocked !== null) {
      const why = `"${name}" is not available on this record: ${blocked.why}`;
      const extra = { operation: name, record: blocked.record };
      if (made.batch) extra.item = i;
      return fail(e, 409, "operation_blocked", made.batch ? `Item ${i}: ${why}` : why, extra);
    }
  }

  if (decl.destructive && isAgent(caller)) return viaApproval(e, decl, decls, args, made, ctx, code, env);
  return sendReply(e, runCalls(decl, work, made.calls, made.batch, ctx, env, idemKey, { e: e, as: null }));
}

/** What runs an operation, `{ runner, handler }` with one of them null, or null
 *  when the app has neither. */
function workOf(code, name) {
  if (typeof code.runners[name] === "function") return { runner: code.runners[name], handler: null };
  if (typeof code.handlers[name] === "function") return { runner: null, handler: code.handlers[name] };
  return null;
}

/** The declared event types and the app id, as a runner's `a2app.trigger` reads them. */
function runEnv(code) {
  const manifest = readManifest();
  return { events: code.events, appId: manifest && manifest.id ? String(manifest.id) : "" };
}

/**
 * Run the calls in order, after every check has passed: `{ status, json }`. One
 * call answers its result; a batch answers every result in order, or stops at
 * the first that fails and says which item it was and what ran before it.
 *
 * `on` is `{ e, as }` for a handler: the request, and who makes the call where
 * that is not whoever sent it (see _a2app_handlers.js). One that answers with a
 * file has written it, and `{ written }` is what is left to return.
 */
function runCalls(decl, work, calls, batch, ctx, env, idemKey, on) {
  const name = decl.name;
  const scope = `op:${name}`;
  const duplicate = { status: 409, json: envelope("duplicate_request", "This idempotency key already ran this operation.", { operation: name }) };
  // A handler is no transaction to check and record a key in, so the call takes
  // the key before it runs, and gives it back if it fails.
  const holdsKey = work.handler !== null && idemKey !== "";
  if (holdsKey && !takeKey(scope, idemKey)) return duplicate;
  const results = [];
  for (let i = 0; i < calls.length; i++) {
    let ran;
    if (work.handler !== null) ran = runHandler(name, work.handler, calls[i], ctx, env, on, batch);
    else ran = runOne(work.runner, calls[i], ctx, env, idemKey === "" ? null : { scope: scope, key: idemKey, first: i === 0, last: i === calls.length - 1 });
    if (ran.duplicate) return duplicate;
    if (ran.written !== undefined) return { written: ran.written };
    if (ran.failed) {
      if (holdsKey) giveKeyBack(scope, idemKey);
      const reply = ran.reply || runnerFailure(ran.thrown, `Operation "${name}" threw`);
      if (!batch) return reply;
      const json = Object.assign({}, reply.json, { message: `Item ${i}: ${reply.json.message}`, operation: name, item: i, results: results });
      return { status: reply.status, json: json };
    }
    results.push(ran.result);
  }
  const done = { a2app: true, ok: true, operation: name };
  if (batch) done.results = results;
  else done.result = results[0];
  return { status: 200, json: done };
}

/**
 * One run of a runner, in a transaction of its own: `{ result }`, `{ failed,
 * thrown }` or `{ duplicate }`. With an Idempotency-Key, the first run of a call
 * checks the key and the last records it, each inside its transaction, so a
 * call that throws leaves its key unused.
 */
function runOne(runner, args, ctx, env, idem) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  // A JS exception crossing runInTransaction comes back as a Go error and loses
  // its fields, so the runner's own failure is caught inside and carried out.
  let result = null;
  let thrown = null;
  let failed = false;
  let duplicate = false;
  try {
    $app.runInTransaction((tx) => {
      if (idem !== null && idem.first && idempotencySeen(tx.db(), idem.scope, idem.key)) {
        duplicate = true;
        return;
      }
      if (idem !== null && idem.last) {
        tx.db().newQuery("DELETE FROM _a2app_idempotency WHERE created < {:cutoff}")
          .bind({ cutoff: Date.now() - IDEMPOTENCY_TTL_MS })
          .execute();
        tx.db().newQuery("INSERT OR REPLACE INTO _a2app_idempotency (scope, key, created) VALUES ({:scope}, {:key}, {:now})")
          .bind({ scope: idem.scope, key: idem.key, now: Date.now() })
          .execute();
      }
      try {
        result = runner(args, ctx, runnerHandle(tx, ctx, env));
      } catch (err) {
        thrown = err;
        failed = true;
        throw new Error("a2app: rolled back");
      }
    });
  } catch (err) {
    if (!failed) {
      thrown = err;
      failed = true;
    }
  }
  if (duplicate) return { duplicate: true };
  if (failed) return { failed: true, thrown: thrown };
  return { result: require(`${__hooks}/_a2app_handlers.js`).resultJson(result) };
}

/**
 * One run of a handler: `{ result }`, `{ failed, reply }` or `{ failed, thrown }`,
 * or `{ written }` when it sent a file itself. Only a call that is the request it
 * came in can do that: a batch answers once for every item, and an approved call
 * answers the person who approved it.
 */
function runHandler(name, handler, args, ctx, env, on, batch) {
  const direct = !batch && on.as === null && on.preview !== true;
  noteCaller(on.e, ctx);
  const ran = require(`${__hooks}/_a2app_handlers.js`).call({ e: on.e, as: on.as, direct: direct, name: name }, handler, args, ctx, handlerHandle(ctx, env));
  if (ran.thrown) return { failed: true, thrown: ran.thrown };
  if (ran.refusal) return { failed: true, reply: { status: ran.refusal.status, json: envelope(ran.refusal.code, ran.refusal.message, ran.refusal.extra) } };
  if (!ran.file) return { result: ran.result };
  if (direct) return { written: ran.written === undefined ? null : ran.written };
  if (batch) return { failed: true, reply: { status: 400, json: envelope("usage", `"${name}" answers with a file, so it runs one call at a time.`) } };
  return { result: { file: true, note: "It ran, and its answer is a file, which cannot be handed over here." } };
}

/** What a handler is handed: a runner's `a2app`, outside a transaction. */
function handlerHandle(ctx, env) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  return {
    app: $app,
    trigger: (type, payload, capability) => inTransaction((tx) => triggerWith(tx, env, type, payload, capability, ctx.principal)),
    task: (id) => {
      sweep($app);
      const found = loadTask($app.db(), String(id));
      return found ? rules.taskWire(found) : null;
    },
    error: operationError,
  };
}

/** Take an Idempotency-Key for a call about to run; false when it is taken. */
function takeKey(scope, key) {
  const db = $app.db();
  const now = Date.now();
  db.newQuery("DELETE FROM _a2app_idempotency WHERE created < {:cutoff}").bind({ cutoff: now - IDEMPOTENCY_TTL_MS }).execute();
  return db.newQuery("INSERT OR IGNORE INTO _a2app_idempotency (scope, key, created) VALUES ({:scope}, {:key}, {:now})").bind({ scope: scope, key: key, now: now }).execute().rowsAffected() === 1;
}

function giveKeyBack(scope, key) {
  $app.db().newQuery("DELETE FROM _a2app_idempotency WHERE scope = {:scope} AND key = {:key}").bind({ scope: scope, key: key }).execute();
}

/**
 * What the operation's preview says these calls would do, run as `ctx`:
 * `{ preview }` (`{ operation, result }`, or null when it names none), or
 * `{ reply }` to answer instead. What cannot be previewed is not run: the
 * person would be approving blind.
 */
function previewOf(decl, decls, calls, batch, ctx, code, env, on) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (decl.preview === undefined) return { preview: null };
  const problems = rules.appPartProblems(null, decls);
  if (problems.length > 0) return { reply: { status: 500, json: inconsistentBody(problems) } };
  const target = declaredOperation(decls, decl.preview);
  const previewer = workOf(code, decl.preview);
  if (previewer === null) return { reply: noRunnerReply(decl.preview) };
  const results = [];
  for (let i = 0; i < calls.length; i++) {
    const given = rules.previewArgs(target, calls[i]);
    // Held to its own declaration, as a call of it is.
    const unfit = rules.validateArgs(target.params || {}, given);
    if (unfit.length) return { reply: argsRefusal(unfit) };
    // A handler's preview is no transaction to roll back: it is held to being
    // read-only by its declaration.
    const shown = previewer.handler !== null
      ? runHandler(decl.preview, previewer.handler, given, ctx, env, { e: on.e, as: on.as, preview: true }, false)
      : runPreview(previewer.runner, given, ctx, env);
    if (shown.reply) return { reply: shown.reply };
    if ("thrown" in shown) return { reply: runnerFailure(shown.thrown, `The preview of "${decl.name}" threw`) };
    results.push(shown.result);
  }
  return { preview: { operation: decl.preview, result: batch ? results : results[0] } };
}

/**
 * Why this call is refused by its operation's `appliesWhen`, with the record's
 * id, or null.
 *
 * The record is the one the operation's target parameter names; an operation that
 * names no one record is not held to it, and a record the caller cannot see is
 * the runner's to answer. Nor is the app's own page: what a person may press
 * there is the page's to decide. The reason reads the record's values, so only a
 * caller who may read it is told: `held` is the caller's effective scopes (or
 * "anonymous"), the agent's own when a person approves its call.
 */
function blockedHere(e, decl, args, ctx, code, held) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (!decl.appliesWhen || !decl.entity || ctx.credentialId === "ui" || ctx.credentialId === "session") return null;
  const target = targetParamOf(decl, decl.entity);
  const id = target === null ? undefined : args[target];
  if (typeof id !== "string" || id === "") return null;
  let record;
  let def;
  try {
    const col = $app.findCollectionByNameOrId(decl.entity);
    def = rules.markReadOnly(mapFields(col), readOnlyDeclared()[col.name]);
    record = $app.findRecordById(decl.entity, id);
  } catch (_e) {
    return null;
  }
  const ownerField = code.ownedBy[decl.entity];
  if (ownerField && isMultiUser() && ctx.role !== "owner" && record.getString(ownerField) !== ctx.principal) return null;
  if (ctx.principal !== OWNER && !maySee(record, accountById(ctx.principal))) return null;
  const values = plainRecord(record, def);
  if (rules.evaluatePredicate(decl.appliesWhen, values, def)) return null;
  const readable = held === "anonymous" || (Array.isArray(held) && held.indexOf(`data:${decl.entity}:read`) !== -1);
  return { record: id, why: readable ? rules.explainPredicate(decl.appliesWhen, values, def) : "its condition does not hold" };
}

/** The parameter that takes THIS record: the one required `ref` to this entity.
 *  With none, or more than one, nothing is named, and nothing is guessed. */
function targetParamOf(o, entity) {
  const targets = Object.keys(o.params || {}).filter((p) => {
    const decl = o.params[p] || {};
    return decl.type === "ref" && decl.entity === entity && decl.required === true;
  });
  return targets.length === 1 ? targets[0] : null;
}

/** What a runner is handed, inside its transaction. */
function runnerHandle(tx, ctx, env) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  return {
    app: tx,
    // The caller is who asked for the work, so the agent that takes the
    // task acts as them (spec/v0_2/auth.md §6).
    trigger: (type, payload, capability) => triggerWith(tx, env, type, payload, capability, ctx.principal),
    task: (id) => {
      const found = loadTask(tx.db(), String(id));
      if (!found) return null;
      // A claim abandoned since the last poll is settled here, so a dead
      // run is not reported as open. (sweep() would open a second
      // transaction and wait on this one forever.)
      const swept = rules.sweepTask(found, Date.now(), rules.QUEUE.TASK_TIMEOUT_MS, rules.QUEUE.TASK_MAX_DELIVERIES);
      if (swept) {
        saveTask(tx.db(), swept);
        taskMoved(swept, tx);
      }
      return rules.taskWire(swept || found);
    },
    error: operationError,
  };
}

/**
 * Run the operation a destructive one names as its preview, as the caller, so it
 * shows what this caller's call would do. It needs no scope or approval of its
 * own, and no idempotency key applies: it is part of asking, and of approving.
 * Its transaction is always rolled back: a preview changes nothing.
 *
 * `{ result }` as plain JSON, or `{ thrown }`.
 */
function runPreview(runner, args, ctx, env) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  let outcome = null;
  try {
    $app.runInTransaction((tx) => {
      try {
        outcome = { result: require(`${__hooks}/_a2app_handlers.js`).resultJson(runner(args, ctx, runnerHandle(tx, ctx, env))) };
      } catch (err) {
        outcome = { thrown: err || new Error("no reason given") };
      }
      throw new Error("a2app: rolled back");
    });
  } catch (err) {
    if (outcome === null) outcome = { thrown: err };
  }
  return outcome;
}

/* ------------------------------------------------------------- approvals */

/*
 * A person's approval (spec/v0_2/approvals.md). An agent's call to a destructive
 * operation does not run: it opens a request, and a person decides it on the
 * app's account page. Approving runs the call, as the agent that asked, with the
 * arguments the person saw. The agent collects the outcome by making the same
 * call again. Nothing the agent holds can approve anything: there is no key.
 *
 * Requests are rows of `_a2app_approval_requests` in data.db, one JSON body per
 * request id, so they survive a restart. The rules of a request (`newApproval`,
 * `openApproval`, `approvalGone`, `approvalWire`) are in _a2app_rules.js.
 */

const APPROVALS = "_a2app_approval_requests";
/** How long one decision holds a request while it runs the call. Of two people
 *  deciding at once, the second is told it is being decided; a claim left by a
 *  run that never finished lapses after this. */
const APPROVAL_CLAIM_MS = 5 * 60 * 1000;

function approvalRows(db) {
  return allRows(db, APPROVALS).map((r) => r.body);
}

/** Drop the requests nobody can use any more. */
function pruneApprovals() {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const db = $app.db();
  const nowMs = Date.now();
  const all = approvalRows(db);
  for (let i = 0; i < all.length; i++) if (rules.approvalGone(all[i], nowMs)) deleteRow(db, APPROVALS, all[i].id);
}

/** Where a person decides a request: the account page, at its public origin. */
function approvalUrl(e, id) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  return `${publicLink(e)}${rules.AUTH.ACCOUNT_URL}#approval=${encodeURIComponent(id)}`;
}

function claimLive(row) {
  return typeof row.claimedAt === "string" && Date.parse(row.claimedAt) + APPROVAL_CLAIM_MS > Date.now();
}

/**
 * A destructive call by an agent's issued credential: collect what a person
 * decided, or open (or find) the request they decide. Every path ends in a
 * reply. The reference adapter's `viaApproval`, on this adapter's tables.
 */
function viaApproval(e, decl, decls, args, made, ctx, code, env) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const name = decl.name;
  pruneApprovals();
  const call = $security.sha256(rules.callText(name, args));
  const open = rules.openApproval(approvalRows($app.db()), ctx, call);
  let row = open !== null && open.status === "pending" ? open : null;
  if (open !== null && open.status !== "pending") {
    // A person decided (or what the call would do changed): the outcome is the
    // agent's, once. Read and marked in one transaction, so it is handed out once.
    let taken = null;
    $app.runInTransaction((tx) => {
      const current = rowBody(tx.db(), APPROVALS, open.id);
      if (current === null || current.collected) return;
      current.collected = true;
      putRowBody(tx.db(), APPROVALS, current.id, current);
      taken = current;
    });
    if (taken !== null && taken.status !== "changed") return collected(e, name, taken, made.batch);
  }
  if (row === null) {
    const shown = previewOf(decl, decls, made.calls, made.batch, ctx, code, env, { e: e, as: null });
    if (shown.reply) return sendReply(e, shown.reply);
    $app.runInTransaction((tx) => {
      // Of two calls at once, the second finds the request the first opened.
      const again = rules.openApproval(approvalRows(tx.db()), ctx, call);
      if (again !== null && again.status === "pending") {
        row = again;
        return;
      }
      const id = `apr_${$security.randomStringWithAlphabet(24, "0123456789abcdef")}`;
      row = rules.newApproval({ id: id, operation: name, args: args, call: call, ctx: ctx, preview: shown.preview }, Date.now());
      putRowBody(tx.db(), APPROVALS, row.id, row);
    });
  }
  const url = approvalUrl(e, row.id);
  const wire = rules.approvalWire(row, url);
  const extra = { operation: name, approval: { id: row.id, status: row.status, url: url, expiresAt: row.expiresAt } };
  ["preview", "previewOperation", "previewOmitted"].forEach((k) => {
    if (wire[k] !== undefined) extra[k] = wire[k];
  });
  return fail(e, 428, "approval_required", rules.approvalMessage(name, url), extra);
}

/** What the agent is told when it collects a decided request. */
function collected(e, name, row, batch) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const approval = rules.approvalWire(row, approvalUrl(e, row.id));
  if (row.status === "done") {
    const body = { a2app: true, ok: true, operation: name, approval: approval };
    const result = row.result === undefined ? null : row.result;
    if (batch) body.results = result;
    else body.result = result;
    return e.json(200, body);
  }
  if (row.status === "declined") {
    return fail(e, 403, "approval_declined", `${row.decidedBy || "A person"} declined "${name}". It did not run.`, { operation: name, approval: approval });
  }
  const failure = row.error || { status: 500, code: "operation_failed", message: `"${name}" failed.` };
  return fail(e, failure.status, failure.code, failure.message, Object.assign({}, failure.extra || {}, { operation: name, approval: approval }));
}

/**
 * Approval requests:
 *
 *   GET  /api/_a2app/approvals[?status=]   a person: every request; an agent: its own
 *   GET  /api/_a2app/approvals/{id}        one request
 *   POST /api/_a2app/approvals/{id}        a person decides: {"approve": true|false}
 *
 * A person is the app's View on a single-user app, a signed-in person on a
 * multi-user one, or the admin credential (`.agent-token`, what the host's tools
 * use). An issued agent credential sees its own requests and decides none.
 * `id` is null for the list.
 */
function approvals(e, id) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  pruneApprovals();
  const method = String(e.request.method || "GET").toUpperCase();
  const caller = callerOf(e, method !== "GET");
  if (caller === null) return;
  if (caller.ctx.credentialId === "anonymous") {
    return failWith(e, unauthenticated(e, isMultiUser(), "Approvals are decided by a person, signed in to the app."));
  }
  const agent = isAgent(caller);
  const owner = !agent && caller.ctx.role === "owner";
  const sees = (row) => (agent ? row.credentialId === caller.ctx.credentialId : owner || row.principal === caller.ctx.principal);

  if (id === null) {
    if (method !== "GET") return fail(e, 405, "method_not_allowed", "GET lists approval requests.");
    const status = queryParam(e, "status");
    const rows = approvalRows($app.db())
      .filter((row) => sees(row) && (status === "" || row.status === status))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return e.json(200, { a2app: true, approvals: rows.map((row) => rules.approvalWire(row, approvalUrl(e, row.id))) });
  }

  const row = rowBody($app.db(), APPROVALS, id);
  if (row === null || !sees(row)) return fail(e, 404, "approval_not_found", `No approval request "${id}".`);
  if (method === "GET") return e.json(200, { a2app: true, approval: rules.approvalWire(row, approvalUrl(e, row.id)) });
  if (agent) {
    return fail(e, 403, "not_a_person", "A person decides an approval request, on the app's account page. An agent's credential cannot.", {
      url: approvalUrl(e, row.id),
    });
  }
  if (row.status !== "pending" || claimLive(row)) return decidedAlready(e, row);
  const body = bodyOf(e);
  if (typeof body.approve !== "boolean") return fail(e, 400, "usage", 'Decide with {"approve": true} or {"approve": false}.');
  const info = principalInfo(caller.ctx.principal);
  return decide(e, row.id, body.approve, info ? info.name : caller.ctx.principal);
}

/** A request that is not this person's to decide now: decided, or being decided. */
function decidedAlready(e, row) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const said = row.status === "pending" ? "This request is being decided now." : `This request was decided already: ${row.status}.`;
  return fail(e, 409, "approval_decided", said, { approval: rules.approvalWire(row, approvalUrl(e, row.id)) });
}

/**
 * Decide a pending request: decline it, or run the call as the agent that
 * asked. The decision claims the request first, in a transaction, so of two
 * people deciding at once only one decides.
 */
function decide(e, id, approve, by) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const at = new Date().toISOString();
  let claimed = null;
  let taken = null;
  $app.runInTransaction((tx) => {
    const current = rowBody(tx.db(), APPROVALS, id);
    if (current === null) return;
    if (current.status !== "pending" || claimLive(current)) {
      taken = current;
      return;
    }
    current.claimedAt = at;
    putRowBody(tx.db(), APPROVALS, id, current);
    claimed = current;
  });
  if (taken !== null) return decidedAlready(e, taken);
  if (claimed === null) return fail(e, 404, "approval_not_found", `No approval request "${id}".`);

  const decided = Object.assign({}, claimed, { decidedAt: at, decidedBy: by });
  delete decided.claimedAt;
  let next = null;
  try {
    next = approve ? approvedOutcome(e, decided) : Object.assign({}, decided, { status: "declined" });
  } finally {
    // Settled, or given back for someone to decide again when running it broke.
    const settled = next;
    $app.runInTransaction((tx) => {
      const current = rowBody(tx.db(), APPROVALS, id);
      if (current === null) return;
      if (settled !== null) putRowBody(tx.db(), APPROVALS, id, settled);
      else if (current.status === "pending") {
        delete current.claimedAt;
        putRowBody(tx.db(), APPROVALS, id, current);
      }
    });
  }
  return e.json(200, { a2app: true, approval: rules.approvalWire(next, approvalUrl(e, id)) });
}

/**
 * What approving a request comes to: `done` with its result, `failed` with its
 * error, or `changed` with what the call would do now (and nothing ran). The
 * call runs as the agent that asked, with what that agent holds now, after the
 * checks it would have met then: its credential still good and still holding
 * the operation, the arguments still valid, the record still open to it, and
 * the preview still what the person saw.
 */
function approvedOutcome(e, row) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const failed = (reply) => failedRequest(row, reply);
  const refused = (status, code, message, extra) => failed({ status: status, json: envelope(code, message, extra) });
  const db = $app.db();

  const grant = grantById(db, row.credentialId);
  if (grant === null || rules.grantRefusal(grant, grant.task === null ? null : loadTask(db, grant.task), Date.now()) !== null) {
    return refused(401, "credential_revoked", "The agent's credential ended before the approval: nothing ran. The agent can ask again.");
  }
  const env = accessEnv();
  const code = env.code;
  if (code.problem !== null) return failed(codeFailure(code));
  const info = principalInfo(row.principal);
  const allowed = permissions(info, env);
  const held = allowed === null ? [] : rules.intersectScopes(rules.expandScopes(grant.scopes, env.declared), allowed);
  if (held.indexOf(`op:${row.operation}`) === -1) {
    return refused(403, "insufficient_scope", `The agent no longer holds op:${row.operation}: nothing ran.`);
  }
  const decls = readDeclaredOperations();
  const decl = declaredOperation(decls, row.operation);
  if (!decl) return refused(404, "unknown_operation", `The app no longer has "${row.operation}": nothing ran.`);
  const work = workOf(code, row.operation);
  if (work === null) return failed(noRunnerReply(row.operation));
  // A handler reads its caller from the request, which here is the person's who
  // approved: it is shown the agent instead.
  const auth = info.id === OWNER ? ownerAuth() : accountById(info.id);
  if (auth === null && (work.handler !== null || (decl.preview !== undefined && code.handlers[decl.preview]))) return refused(NO_OWNER.status, NO_OWNER.code, NO_OWNER.message);
  const on = { e: e, as: { auth: auth, headers: { x_a2app_agent: row.agentName || "" } } };

  const ctx = callCtx(row.credentialId, row.agentName, info);
  const made = rules.callsOf(decl.params || {}, row.args);
  if (made.refusal) return refused(made.refusal.status, made.refusal.code, made.refusal.message, made.refusal.extra);
  const unfit = rules.guardCalls(decl.params || {}, made.calls, made.batch, new Date().toISOString());
  if (unfit !== null) return failed({ status: 400, json: unfit });
  for (let i = 0; i < made.calls.length; i++) {
    const blocked = blockedHere(e, decl, made.calls[i], ctx, code, held);
    if (blocked !== null) {
      return refused(409, "operation_blocked", `"${row.operation}" is not available on this record: ${blocked.why}`, { record: blocked.record });
    }
  }
  const env2 = runEnv(code);
  if (row.preview !== null && row.preview !== undefined) {
    const now = previewOf(decl, decls, made.calls, made.batch, ctx, code, env2, on);
    if (now.reply) return failed(now.reply);
    if (now.preview === null || rules.canonicalize(now.preview.result) !== rules.canonicalize(row.preview.result)) {
      return Object.assign({}, row, { status: "changed", preview: now.preview });
    }
  }
  const reply = runCalls(decl, work, made.calls, made.batch, ctx, env2, "", on);
  if (reply.status >= 300) return failed(reply);
  return Object.assign({}, row, { status: "done", result: made.batch ? reply.json.results : reply.json.result });
}

/** A request that failed with this reply: its error, as the agent will be told it. */
function failedRequest(row, reply) {
  const extra = {};
  for (const k in reply.json) if (["a2app", "ok", "code", "message"].indexOf(k) === -1) extra[k] = reply.json[k];
  return Object.assign({}, row, {
    status: "failed",
    error: { status: reply.status, code: String(reply.json.code), message: String(reply.json.message), extra: extra },
  });
}

/* ------------------------------------------------------------- replies */

/** Write a `{ status, json }` reply; `{ written }` has been. */
function sendReply(e, reply) {
  if (reply.written !== undefined) return reply.written;
  return e.json(reply.status, reply.json);
}

function codeFailure(code) {
  return { status: 500, json: envelope("operation_failed", `pb/pb_hooks/operations.js could not be loaded: ${code.problem}`) };
}

function argsRefusal(violations) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const first = violations[0];
  return {
    status: 400,
    json: {
      a2app: true, ok: false, code: first.code, field: first.field, expected: first.expected, got: first.got,
      message: rules.describeViolation(first, new Date().toISOString()), violations: violations,
    },
  };
}

function noRunnerReply(name) {
  return { status: 501, json: envelope("not_implemented", `This app declares "${name}" but implements no operation runner.`) };
}

function noRunner(e, name) {
  return sendReply(e, noRunnerReply(name));
}

/** A runner's own refusal, or the error it threw, as `{ status, json }`. */
function runnerFailure(thrown, what) {
  if (thrown && thrown.a2appOperationError) return { status: thrown.status, json: envelope(thrown.code, thrown.message, thrown.extra) };
  const message = `${what}: ${thrown && thrown.message ? thrown.message : String(thrown)}`;
  console.error(`a2app: ${message}`);
  return { status: 500, json: envelope("operation_failed", message) };
}

/** How long an Idempotency-Key is remembered. A retry comes within seconds; a
 *  day covers a harness that retries after being restarted. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function idempotencySeen(db, scope, key) {
  return rows(db, "SELECT key FROM _a2app_idempotency WHERE scope = {:scope} AND key = {:key}", { scope: scope, key: key }, { key: "" }).length > 0;
}

function duplicateRequest(e, name) {
  return fail(e, 409, "duplicate_request", "This idempotency key already ran this operation.", { operation: name });
}

/** What a runner throws to refuse with its own status and code:
 *  `throw a2app.error(409, "already_done", "That task is already done.")`. */
function operationError(status, code, message, extra) {
  return { a2appOperationError: true, status: status, code: code, message: message, extra: extra || {} };
}

/* ----------------------------------------------------------------- tasks */

/*
 * A task holds who asked and what was asked and answered, so it is reached like
 * a record (spec/v0_2/auth.md §6.3): an owner reaches every task, a task
 * credential its own, anyone else the tasks they queued (`rules.reachesTask`).
 * A task out of reach is left out of the list and answers as one that does not
 * exist: its existence is itself something the caller may not learn.
 */

function taskNotFound(e, id) {
  return fail(e, 404, "task_not_found", `No task "${id}".`);
}

/** GET /api/_a2app/tasks[?status=] */
function listTasks(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const caller = callerOf(e, false);
  if (caller === null) return;
  sweep($app);
  const status = queryParam(e, "status");
  const found = status
    ? rows($app.db(), "SELECT body FROM _a2app_tasks WHERE status = {:status} ORDER BY seq", { status: status }, { body: "" })
    : rows($app.db(), "SELECT body FROM _a2app_tasks ORDER BY seq", {}, { body: "" });
  const tasks = [];
  for (let i = 0; i < found.length; i++) {
    const task = JSON.parse(found[i].body);
    if (rules.reachesTask(task, caller.ctx, caller.grant)) tasks.push(rules.taskWire(task));
  }
  return e.json(200, { a2app: true, tasks: tasks, pollAfterMs: rules.QUEUE.POLL_AFTER_MS });
}

/** GET /api/_a2app/tasks/{id} */
function getTask(e, id) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const caller = callerOf(e, false);
  if (caller === null) return;
  sweep($app);
  const task = loadTask($app.db(), id);
  if (!task || !rules.reachesTask(task, caller.ctx, caller.grant)) return taskNotFound(e, id);
  return e.json(200, rules.taskWire(task));
}

/** POST /api/_a2app/tasks/{id}/{claim|progress|complete|cancel|credential} */
function taskAction(e, id, action) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const caller = callerOf(e, true);
  if (caller === null) return;
  sweep($app);
  const body = bodyOf(e);
  if (action === "credential") return taskCredential(e, id, body, caller);
  let outcome = null;
  $app.runInTransaction((tx) => {
    const task = loadTask(tx.db(), id);
    if (!task || !rules.reachesTask(task, caller.ctx, caller.grant)) return;
    outcome = rules.applyTaskAction(task, action, body, caller.ctx, new Date().toISOString(), caller.grant);
    if (outcome.task) saveTask(tx.db(), outcome.task);
  });
  if (outcome === null) return taskNotFound(e, id);
  if (outcome.error) return fail(e, outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
  taskMoved(outcome.task, null);
  return e.json(200, rules.taskWire(outcome.task));
}

/**
 * POST /api/_a2app/tasks/{id}/credential — what the bridge runs the task's
 * harness with (spec/v0_2/auth.md §6.2): a credential for the person who
 * queued the task, holding the scopes the app declares its capability needs
 * (`capabilities` in operations.js, else `*`) and always limited by what that
 * person may do; an hour at most, and dead once the task ends.
 */
function taskCredential(e, id, body, caller) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const task = loadTask($app.db(), id);
  if (!task || !rules.reachesTask(task, caller.ctx, caller.grant)) return taskNotFound(e, id);
  const manager = managerOf(e, true);
  if (manager === null) return;
  if (manager.role !== "owner") return fail(e, 403, "not_a_manager", "Only an owner issues a task's credential.");
  if (rules.TERMINAL.indexOf(task.status) !== -1) {
    return fail(e, 409, "task_not_claimable", `Task ${id} already reached ${task.status}.`);
  }
  const principal = task.request.principal || OWNER;
  const info = principalInfo(principal);
  if (!info || !info.active) return fail(e, 401, "principal_inactive", "The person who queued this task is no longer active.");
  const agentName = rules.parseAgentName(body.agentName);
  if (agentName !== null && typeof agentName === "object") return fail(e, 400, "usage", agentName.problem);
  const env = accessEnv();
  const problems = rules.capabilityProblems(env.code.capabilities, env.declared);
  if (problems.length > 0) return inconsistentAppPart(e, problems);
  const minted = mintCredential($app.db(), {
    principal: principal,
    agentName: agentName,
    scopes: rules.capabilityScopes(env.code.capabilities, task.request.capability),
    expiresInSeconds: rules.AUTH.TASK_CREDENTIAL_SECONDS,
    task: task.id,
  });
  return e.json(201, { a2app: true, token: minted.token, credential: rules.credentialWire(minted.grant, info.name) });
}

/* ---------------------------------------------------------------- events */

/** GET /api/_a2app/events[?since=<cursor>] */
function listEvents(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (authorize(e, { scope: null, isWrite: false }) === null) return;
  const since = Number(queryParam(e, "since")) || 0;
  const found = rows($app.db(), "SELECT seq, body FROM _a2app_events WHERE seq > {:since} ORDER BY seq", { since: since }, { seq: 0, body: "" });
  const events = [];
  for (let i = 0; i < found.length; i++) {
    const ev = JSON.parse(found[i].body);
    events.push({ id: ev.id, app: ev.app, type: ev.type, payload: ev.payload, createdAt: ev.createdAt });
  }
  const nextCursor = String(found.length ? found[found.length - 1].seq : since);
  return e.json(200, { a2app: true, events: events, nextCursor: nextCursor, pollAfterMs: rules.QUEUE.EVENTS_POLL_AFTER_MS });
}

/** GET /api/_a2app/context — what the person is looking at. This View does not
 *  publish a selection, so the answer is the honest empty one. */
function context(e) {
  if (authorize(e, { scope: null, isWrite: false }) === null) return;
  return e.json(200, { a2app: true, view: null, selected: [] });
}

/** Anything but POST on an operation: say how it is invoked, rather than
 *  leaving the router's bare 405 or the View's index page to answer. */
function operationMethod(e) {
  return fail(e, 405, "usage", "Operations are POST-only.");
}

/* ---------------------------------------------------------------- whoami */

/**
 * GET /api/_a2app/whoami — who this app will serve this caller as, asking the
 * same question `authorize` asks: the credential, its person, until when, and
 * its effective scopes. An anonymous read on a single-user app was never
 * scope-checked, so it reports what it may actually do there: read, and run
 * read-only operations. Every scope the app declares is written `*`: a narrower
 * reach is listed in full, since what is missing is the point.
 */
function whoami(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const env = accessEnv();
  const caller = resolve(e, false, env);
  if (caller.refusal) return failWith(e, caller.refusal);
  let scopes = caller.held;
  if (scopes === "anonymous") {
    const reads = entityNames().map((name) => `data:${name}:read`);
    const ops = readDeclaredOperations().filter((o) => o.readOnly === true).map((o) => `op:${o.name}`);
    scopes = reads.concat(ops);
  }
  const info = caller.ctx.principal === OWNER ? OWNER_INFO : caller.account ? infoOf(caller.account) : null;
  return e.json(200, {
    a2app: true,
    credentialId: caller.ctx.credentialId,
    agentName: caller.ctx.agentName,
    principal: caller.ctx.principal,
    principalName: info ? info.name : null,
    role: caller.ctx.role,
    expiresAt: caller.grant ? caller.grant.expiresAt : null,
    scopes: env.declared.every((scope) => scopes.indexOf(scope) !== -1) ? ["*"] : scopes.slice().sort(),
    limited: isLimited(caller, env),
  });
}

/** Whether this caller was given less than the app's owner has: a credential for
 *  someone else, or with fewer scopes than the owner's. A caller with no
 *  credential was given nothing, so nothing of its own is narrower. */
function isLimited(caller, env) {
  if (caller.refusal || !caller.grant || caller.grant.admin) return false;
  return caller.ctx.role !== "owner" || env.declared.some((scope) => caller.held.indexOf(scope) === -1);
}

/* ------------------------------------------------------------------- MCP */

/*
 * The app's MCP endpoint (spec/v0_2/transports.md §6). The protocol is in
 * `_a2app_mcp.js`; here is what it needs of this runtime, and one decision:
 *
 * EVERY TOOL CALL IS A REQUEST TO THE APP'S OWN ADDRESS (`loopback`). The other
 * adapters hand a tool call to their router in process. This one has no router
 * to hand it to: PocketBase serves records itself, behind the middleware
 * (`nativeGate`) and the record hooks (`guard`, `deleteGuard`), none of which a
 * handler can call. The adapter's own routes could be called as functions, but
 * they answer by writing to the request they were given, and a second way in
 * would be a second set of rules to keep. So every tool takes the one path every
 * HTTP caller takes, and its answer is the JSON that caller would get.
 *
 * A nested request cannot starve: while it waits, the outer one holds hook
 * runtimes, and PocketBase builds one more when its pool is empty rather than
 * making a request wait for one (pb-serve.mjs sizes the pool). Nothing is sent
 * from inside a transaction, so the write lock is never held across it either.
 *
 * It cannot leave the app: the address is the one pb-serve.mjs bound (never the
 * caller's Host), and the path is fixed text with each value escaped as one
 * segment (`segment` in _a2app_mcp.js). Both matter because $http.send follows
 * redirects, credential and all: PocketBase redirects a path holding `..` or
 * `//`, and no path made here holds one.
 */

const NO_ROUTE = "No such route. Operations are invoked with POST /api/ops/<name>; GET /api/_a2app/describe lists them.";

/** How long a tool call may take. An operation's runner may be slow; a request
 *  nothing answers must still end. */
const LOOPBACK_TIMEOUT_SECONDS = 300;

/** The app's own address, as pb-serve.mjs bound it: a loopback name, which is a
 *  Host the app answers to. "" where it listens on one other address only, or
 *  was not started by that launcher: the app can't call itself there. */
function selfUrl() {
  return String($os.getenv("A2APP_SELF_URL") || "");
}

/** The declared order, without MCP where this app cannot serve it. */
function servedTransports(manifest) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  return rules.transportsOf(manifest.transports).filter((t) => t !== "mcp" || selfUrl() !== "");
}

/** POST /api/_a2app/mcp/{app id} (any other method: 405). */
function mcp(e, named) {
  const binding = require(`${__hooks}/_a2app_mcp.js`);
  const manifest = readManifest();
  if (manifest === null || typeof manifest.id !== "string" || servedTransports(manifest).indexOf("mcp") === -1) {
    return fail(e, 404, "not_found", NO_ROUTE);
  }
  const reply = binding.answer(
    {
      appId: manifest.id,
      appName: manifest.name,
      adapterVersion: A2APP.ADAPTER_VERSION,
      identity: identityDoc,
      modules: () => (manifest.modules || []).map((m) => m.name),
      operationReadOnly: (name) => {
        const decl = declaredOperation(readDeclaredOperations(), name);
        return decl ? decl.readOnly === true : null;
      },
      // A credential that is not good is refused at once, as on every other
      // route; on an app with accounts, so is having none. Elsewhere a caller
      // with no credential reads, and its writes meet their own refusal.
      refusal: (token) => {
        const env = accessEnv();
        const presented = credentialFor(token, env);
        let r = presented === null ? null : presented.refusal || null;
        if (presented === null && env.multiUser) r = refusal(401, "agent_token_required", "This app needs a credential.", { how: CREDENTIAL_HINT });
        return r === null ? null : { status: r.status, json: envelope(r.code, r.message, r.extra) };
      },
      send: loopback,
    },
    { method: String(e.request.method).toUpperCase(), named: named, headers: plainHeaders(e), text: readerToString(e.request.body) },
  );
  const headers = reply.headers || {};
  for (const name in headers) e.response.header().set(name, headers[name]);
  return reply.json === undefined ? e.noContent(reply.status) : e.json(reply.status, reply.json);
}

/** One request to the app's own routes: `{ status, text }`, the text being the
 *  JSON it answered. */
function loopback(method, path, headers, body) {
  const res = $http.send({
    method: method,
    url: selfUrl() + path,
    headers: headers,
    body: body === undefined ? "" : body,
    timeout: LOOPBACK_TIMEOUT_SECONDS,
  });
  const text = toString(res.body).trim();
  // An answer with no body (a deleted record's) is JSON's null, which is what
  // the HTTP clients make of it too.
  if (text === "") return { status: res.statusCode, text: "null" };
  // Not the adapter's: where no route takes the path, PocketBase answers with
  // the View's own page.
  const type = String((res.headers["Content-Type"] || [])[0] || "");
  if (type.indexOf("application/json") !== 0 && method === "POST" && path.indexOf("/api/ops/") === 0) {
    // An operation that answers with a file. A tool's answer is text, so this
    // says what came back and where to get it.
    const message = `This operation answers with a file, which a tool call does not carry. Fetch it over HTTP: POST ${path} with the same arguments.`;
    return { status: res.statusCode, json: { a2app: true, ok: res.statusCode < 300, file: { type: type, bytes: res.body.length }, message: message } };
  }
  if (type.indexOf("application/json") !== 0) return { status: 404, json: envelope("not_found", NO_ROUTE) };
  return { status: res.statusCode, text: text };
}

/** The request's headers by lower-case name; one sent more than once is joined,
 *  so no reader is left to choose which of them was meant. */
function plainHeaders(e) {
  const sent = JSON.parse(toString(e.request.header));
  const out = {};
  for (const name in sent) out[name.toLowerCase()] = sent[name].join(", ");
  return out;
}

/* -------------------------------------------------------------- accounts */

/*
 * Accounts, sessions and invites on a multi-user app (spec/v0_2/auth.md §4):
 *
 *   GET/POST/DELETE /api/_a2app/session        who is signed in · sign in · sign out
 *   POST /api/_a2app/invites                    a one-time setup link (owner manager)
 *   GET/POST /api/_a2app/invites/{code}         read · accept (creates the account)
 *   GET /api/_a2app/users                       every account (owner manager)
 *   PATCH /api/_a2app/users/{id}                activate/deactivate, change role
 *
 * An account is a record of PocketBase's `users` collection — so collection
 * rules can say `@request.auth.id` and `@request.auth.role` — which the
 * accounts migration locks: no rule lets anyone list, create or change one, and
 * PocketBase's own sign-in is off. These routes are the only way in.
 *
 * Passwords use that collection's password field. bcrypt reads at most 72
 * bytes and a password may be 256 characters, so the field holds the bcrypt of
 * the password's SHA-256 (`passwordKey`).
 *
 * AN APP MAY KEEP ITS OWN ACCOUNTS instead (`accounts` in operations.js): one
 * that had people, roles and a sign-in page before it had this adapter. Then the
 * migration leaves the collection alone, PocketBase's sign-in stays on, and this
 * adapter only reads who someone is: `accounts.person(record)` says their role
 * and whether they are active. Everything built on a person works the same —
 * agents acting for them, approvals, whose task it is — while signing in,
 * inviting and changing people answer `accounts_kept_by_app`.
 */

/** How this app keeps its own accounts, or null when the adapter keeps them (or
 *  there are none). */
function keptAccounts() {
  const own = appCode().accounts;
  if (own === null || !isMultiUser()) return null;
  return {
    collection: own.collection || ACCOUNTS,
    signInUrl: own.signInUrl || "/",
    // Where the app's pages keep PocketBase's sign-in; this is its SDK's own name.
    tokenKey: own.tokenKey || "pocketbase_auth",
    person: typeof own.person === "function" ? own.person : () => ({}),
  };
}

function accountsCollection() {
  const kept = keptAccounts();
  return kept === null ? ACCOUNTS : kept.collection;
}

/** Where a person signs in to this app. */
function signInUrl() {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const kept = keptAccounts();
  return kept === null ? `${rules.AUTH.ACCOUNT_URL}#sign-in` : kept.signInUrl;
}

function accountsKeptByApp(e, kept) {
  return fail(e, 409, "accounts_kept_by_app", `This app keeps its own accounts: people join, sign in and are managed on its own pages (${kept.signInUrl}).`, { signInUrl: kept.signInUrl });
}

function notMultiUser(e) {
  return fail(e, 404, "not_multi_user", "This app has no accounts: its authMode is none.");
}

function sessionCookieName() {
  const manifest = readManifest();
  return `a2app_session_${manifest && manifest.id ? manifest.id : ""}`;
}

/** Session cookies are `Secure` when the app is reached over https. */
function secureCookies() {
  return publicOrigin().indexOf("https:") === 0;
}

function passwordKey(password) {
  return $security.sha256(password);
}

function accountById(id) {
  try {
    return $app.findRecordById(accountsCollection(), String(id));
  } catch (_missing) {
    return null;
  }
}

function accountByLogin(app, login) {
  try {
    return app.findFirstRecordByData(ACCOUNTS, "login", login);
  } catch (_missing) {
    return null;
  }
}

function infoOf(account) {
  const kept = keptAccounts();
  if (kept !== null) {
    let said;
    try {
      said = kept.person(account) || {};
    } catch (err) {
      // Not known to be active, so not taken for it.
      console.error(`a2app: accounts.person in pb/pb_hooks/operations.js threw: ${err && err.message ? err.message : err}`);
      said = { active: false };
    }
    return {
      id: account.id,
      name: said.name || account.getString("name") || account.getString("username") || account.getString("email"),
      role: said.role === "owner" ? "owner" : "member",
      active: said.active !== false,
    };
  }
  return {
    id: account.id,
    name: account.getString("name"),
    role: account.getString("role") === "owner" ? "owner" : "member",
    active: account.getBool("active"),
  };
}

/** Who a principal is: `owner`, or an account on a multi-user app; null when
 *  it is unknown. */
function principalInfo(id) {
  if (id === OWNER) return OWNER_INFO;
  if (!isMultiUser()) return null;
  const account = accountById(id);
  return account ? infoOf(account) : null;
}

/** The account as served: never its password. */
function accountWire(account) {
  const created = String(account.getDateTime("created").string());
  const info = infoOf(account);
  return {
    id: account.id,
    name: info.name,
    login: keptAccounts() === null ? account.getString("login") : account.getString("email") || account.getString("username"),
    role: info.role,
    active: info.active,
    createdAt: created === "" ? null : created.replace(" ", "T"),
  };
}

/** Checked when a login does not exist, so a missing account takes as long to
 *  refuse as a wrong password and the timing does not say which. One unsaved
 *  record whose password was set once, shared by every hook runtime. */
function unknownAccount() {
  return $app.store().getOrSet("a2app.unknownAccount", () => {
    const record = new Record($app.findCollectionByNameOrId(ACCOUNTS));
    record.setPassword(passwordKey(newSecret()));
    return record;
  });
}

function startSession(e, account, status) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const secret = newSecret();
  const createdAt = Date.now();
  putRowBody($app.db(), "_a2app_sessions", $security.sha256(secret), {
    principal: account.id,
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(createdAt + rules.AUTH.SESSION_TTL_MS).toISOString(),
  });
  e.response.header().add("Set-Cookie", rules.sessionCookie(sessionCookieName(), secret, {
    maxAgeSeconds: rules.AUTH.SESSION_TTL_MS / 1000,
    secure: secureCookies(),
  }));
  return e.json(status, Object.assign({ a2app: true }, accountWire(account)));
}

/** GET/POST/DELETE /api/_a2app/session */
function session(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (!isMultiUser()) return notMultiUser(e);
  const method = String(e.request.method).toUpperCase();
  if (method === "GET") {
    const current = sessionOf(e);
    if (current === null) return fail(e, 401, "sign_in_required", "Not signed in.", { signInUrl: signInUrl() });
    return e.json(200, Object.assign({ a2app: true }, accountWire(current.account)));
  }
  const kept = keptAccounts();
  if (kept !== null) return accountsKeptByApp(e, kept);
  if (method === "DELETE") {
    const current = sessionOf(e);
    if (current !== null) deleteRow($app.db(), "_a2app_sessions", current.key);
    e.response.header().add("Set-Cookie", rules.sessionCookie(sessionCookieName(), "", { maxAgeSeconds: 0, secure: secureCookies() }));
    return e.json(200, { a2app: true, ok: true });
  }

  const body = bodyOf(e);
  if (typeof body.login !== "string" || typeof body.password !== "string") return fail(e, 400, "usage", "Sign in with { login, password }.");
  const login = rules.normalizeLogin(body.login);
  // Failures are counted per login in PocketBase's app store, which every
  // hook runtime shares; a restart forgets them, which costs an attacker
  // nothing they could not get by waiting out the window.
  const store = $app.store();
  const key = `a2app.signInFailures.${login}`;
  const windowOf = (raw) => (typeof raw === "string" && raw !== "" ? JSON.parse(raw) : null);
  const limit = rules.signInRetryAfter(windowOf(store.get(key)), Date.now());
  if (limit.lapsed) store.remove(key);
  if (limit.wait > 0) {
    return fail(e, 429, "rate_limited", "Too many failed sign-ins for this login. Try again later.", { retryAfterSeconds: limit.wait });
  }
  const account = accountByLogin($app, login);
  let matches = false;
  if (account) matches = account.validatePassword(passwordKey(body.password));
  else unknownAccount().validatePassword(passwordKey(body.password));
  if (!account || !matches || !account.getBool("active")) {
    store.setFunc(key, (old) => JSON.stringify(rules.signInFailed(windowOf(old), Date.now())));
    return fail(e, 401, "sign_in_failed", "That login and password do not match an active account.");
  }
  store.remove(key);
  return startSession(e, account, 200);
}

/** The invite behind a code, while it is still good. */
function liveInvite(code) {
  const db = $app.db();
  const key = $security.sha256(code);
  const invite = rowBody(db, "_a2app_invites", key);
  if (invite === null) return null;
  if (Date.parse(invite.expiresAt) <= Date.now()) {
    deleteRow(db, "_a2app_invites", key);
    return null;
  }
  return { key: key, invite: invite };
}

/** POST /api/_a2app/invites — a one-time setup link (an owner manager). */
function createInvite(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (!isMultiUser()) return notMultiUser(e);
  const kept = keptAccounts();
  if (kept !== null) return accountsKeptByApp(e, kept);
  const manager = managerOf(e, true);
  if (manager === null) return;
  if (manager.role !== "owner") return fail(e, 403, "not_a_manager", "Only an owner can invite people.");
  const body = bodyOf(e);
  const role = body.role === undefined || body.role === null ? "member" : body.role;
  if (role !== "owner" && role !== "member") return fail(e, 400, "usage", 'role is "owner" or "member".');
  const secret = newSecret();
  const createdAt = Date.now();
  const invite = { role: role, createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(createdAt + rules.AUTH.INVITE_TTL_MS).toISOString() };
  putRowBody($app.db(), "_a2app_invites", $security.sha256(secret), invite);
  return e.json(201, {
    a2app: true,
    code: secret,
    url: `${publicLink(e)}${rules.AUTH.ACCOUNT_URL}#setup/${secret}`,
    role: invite.role,
    expiresAt: invite.expiresAt,
  });
}

/** GET/POST /api/_a2app/invites/{code} — read an invite, or accept it. */
function invite(e, code) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (!isMultiUser()) return notMultiUser(e);
  const kept = keptAccounts();
  if (kept !== null) return accountsKeptByApp(e, kept);
  const invalid = () => fail(e, 404, "invite_invalid", "This invite link is not valid: it was used, or it expired.");
  const found = liveInvite(code);
  if (found === null) return invalid();
  if (String(e.request.method).toUpperCase() === "GET") return e.json(200, { a2app: true, role: found.invite.role, expiresAt: found.invite.expiresAt });

  const body = bodyOf(e);
  const problem = rules.accountProblem(body);
  if (problem) return fail(e, 400, "usage", problem);
  const login = rules.normalizeLogin(body.login);
  if (accountByLogin($app, login)) return fail(e, 409, "login_taken", "That login is already in use.");
  const account = new Record($app.findCollectionByNameOrId(ACCOUNTS));
  account.set("name", body.name.trim());
  account.set("login", login);
  account.set("role", found.invite.role);
  account.set("active", true);
  account.setPassword(passwordKey(body.password));
  // Using the invite and creating the account are one step: a second
  // acceptance of the same invite, or a second account racing for the same
  // login, sees this one's result.
  let outcome = "created";
  try {
    $app.runInTransaction((tx) => {
      if (deleteRow(tx.db(), "_a2app_invites", found.key) !== 1) {
        outcome = "invite_invalid";
        return;
      }
      if (accountByLogin(tx, login)) {
        outcome = "login_taken";
        throw new Error("a2app: rolled back"); // keeps the invite for another try
      }
      tx.save(account);
    });
  } catch (err) {
    if (outcome === "created") throw err;
  }
  if (outcome === "invite_invalid") return invalid();
  if (outcome === "login_taken") return fail(e, 409, "login_taken", "That login is already in use.");
  return startSession(e, account, 201);
}

/** GET /api/_a2app/users, PATCH /api/_a2app/users/{id} (an owner manager). */
function users(e, id) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  if (!isMultiUser()) return notMultiUser(e);
  const method = String(e.request.method).toUpperCase();
  const manager = managerOf(e, method !== "GET");
  if (manager === null) return;
  if (manager.role !== "owner") return fail(e, 403, "not_a_manager", "Only an owner can manage people.");

  if (id === null) {
    const records = $app.findAllRecords(accountsCollection());
    const all = [];
    for (let i = 0; i < records.length; i++) all.push(accountWire(records[i]));
    all.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return e.json(200, { a2app: true, users: all });
  }
  const kept = keptAccounts();
  if (kept !== null) return accountsKeptByApp(e, kept);
  const account = accountById(id);
  if (account === null) return fail(e, 404, "not_found", `No account "${id}".`);
  const body = bodyOf(e);
  if (body.active !== undefined && typeof body.active !== "boolean") return fail(e, 400, "usage", "active is true or false.");
  if (body.role !== undefined && body.role !== "owner" && body.role !== "member") return fail(e, 400, "usage", 'role is "owner" or "member".');
  const was = infoOf(account);
  const next = {
    role: body.role === "owner" || body.role === "member" ? body.role : was.role,
    active: typeof body.active === "boolean" ? body.active : was.active,
  };
  // Counted and changed in one transaction, so two owners demoting each other
  // at once cannot leave the app with none.
  let lastOwner = false;
  $app.runInTransaction((tx) => {
    const owners = tx.countRecords(ACCOUNTS, $dbx.hashExp({ role: "owner", active: true }));
    if (rules.losesLastOwner(was, next, owners)) {
      lastOwner = true;
      return;
    }
    account.set("role", next.role);
    account.set("active", next.active);
    tx.save(account);
  });
  if (lastOwner) return fail(e, 409, "last_owner", "This is the last active owner. Make someone else an owner first.");
  return e.json(200, Object.assign({ a2app: true }, accountWire(account)));
}

/* ----------------------------------------------------------- credentials */

/*
 * Delegated agent credentials (spec/v0_2/auth.md §2, §8):
 *
 *   GET /api/_a2app/credentials          a manager's own (an owner: everyone's)
 *   POST /api/_a2app/credentials         issue one; the token is in this reply only
 *   DELETE /api/_a2app/credentials/{id}  revoke (a manager, or the credential itself)
 */

/** GET /api/_a2app/credentials */
function listCredentials(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const manager = managerOf(e, false);
  if (manager === null) return;
  const db = $app.db();
  const nowMs = Date.now();
  const credentials = listGrants(db)
    .filter((g) => rules.grantLive(g, g.task === null ? null : loadTask(db, g.task), nowMs))
    .filter((g) => manager.role === "owner" || g.principal === manager.principal)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((g) => {
      const info = principalInfo(g.principal);
      return rules.credentialWire(g, info ? info.name : null);
    });
  return e.json(200, { a2app: true, credentials: credentials });
}

/** POST /api/_a2app/credentials */
function issueCredential(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const manager = managerOf(e, true);
  if (manager === null) return;
  const body = bodyOf(e);
  const principal = body.principal === undefined || body.principal === null ? manager.principal : body.principal;
  if (typeof principal !== "string") return fail(e, 400, "usage", 'principal is an account id (or "owner").');
  if (principal !== manager.principal && manager.role !== "owner") {
    return fail(e, 403, "not_a_manager", "Only an owner can issue a credential for someone else.");
  }
  const info = principalInfo(principal);
  if (!info || !info.active) return fail(e, 400, "usage", `"${principal}" is not an active account of this app.`);
  const agentName = rules.parseAgentName(body.agentName);
  if (agentName !== null && typeof agentName === "object") return fail(e, 400, "usage", agentName.problem);
  const parsed = rules.parseGrantRequest(body, accessEnv().declared);
  if (parsed.problem) return fail(e, 400, "usage", parsed.problem);
  const minted = mintCredential($app.db(), { principal: principal, agentName: agentName, scopes: parsed.scopes, expiresInSeconds: parsed.expiresInSeconds });
  return e.json(201, { a2app: true, token: minted.token, credential: rules.credentialWire(minted.grant, info.name) });
}

/** DELETE /api/_a2app/credentials/{id} */
function revokeCredential(e, id) {
  const db = $app.db();
  const grant = grantById(db, id);
  if (grant === null) return fail(e, 404, "not_found", `No credential "${id}".`);
  if (grant.admin) return fail(e, 403, "not_a_manager", "The admin credential is the app's .agent-token: rotate that file instead.");
  // A credential may always revoke itself — the one thing an agent may do
  // with credentials — so an agent can hand back access it no longer needs.
  const presented = credentialOf(e, accessEnv());
  const self = presented !== null && !presented.refusal && presented.grant.credentialId === id;
  if (!self) {
    const manager = managerOf(e, true);
    if (manager === null) return;
    if (manager.role !== "owner" && grant.principal !== manager.principal) return fail(e, 404, "not_found", `No credential "${id}".`);
  }
  if (grant.revokedAt === null) {
    grant.revokedAt = new Date().toISOString();
    putGrant(db, grant);
  }
  return e.json(200, { a2app: true, ok: true, revoked: id });
}

/* ------------------------------------------------------ device sign-in */

/*
 * Device-code sign-in for agents (spec/v0_2/auth.md §7, RFC 8628 shape):
 *
 *   POST /api/_a2app/auth/device               an agent asks; gets a code to show
 *   GET  /api/_a2app/auth/device/{userCode}     the person reviews (a manager)
 *   POST /api/_a2app/auth/device/{userCode}     the person approves or denies
 *   POST /api/_a2app/auth/token                 the agent polls; gets its credential
 *
 * The person approves on the app's own account page, signed in as themselves;
 * the credential issued acts for them, with the scopes they approved. Codes
 * live 10 minutes, are single use, and the device code is stored only as its
 * hash.
 *
 * Approving is not enough on its own: anyone can start a request and send the
 * person its link. So approval issues a one-time confirmation code (stored as
 * its hash), and the credential goes only to whoever presents it. An agent on
 * the person's own computer receives it on a loopback port (RFC 8252) when the
 * page returns the browser there; an agent elsewhere is given it by the person.
 */

/** Live requests by key, dropping the expired as it goes. */
function liveDevices(db) {
  const nowMs = Date.now();
  const out = [];
  const all = allRows(db, "_a2app_devices");
  for (let i = 0; i < all.length; i++) {
    if (Date.parse(all[i].body.expiresAt) <= nowMs) deleteRow(db, "_a2app_devices", all[i].key);
    else out.push(all[i]);
  }
  return out;
}

/** The pending request a person's typed code names, or null. */
function deviceByUserCode(db, input) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const code = rules.normalizeUserCode(input);
  if (code === "") return null;
  const live = liveDevices(db);
  for (let i = 0; i < live.length; i++) if (live[i].body.userCode === code && live[i].body.status === "pending") return live[i];
  return null;
}

/** POST /api/_a2app/auth/device {agentName?, scopes?, expiresIn?, loopbackPort?} */
function startDevice(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const body = bodyOf(e);
  const parsed = rules.parseGrantRequest(body, accessEnv().declared);
  if (parsed.problem) return fail(e, 400, "usage", parsed.problem);
  const agentName = body.agentName;
  if (agentName !== undefined && (typeof agentName !== "string" || agentName.trim() === "" || agentName.length > 100)) {
    return fail(e, 400, "usage", "agentName is 1–100 characters.");
  }
  const loopbackPort = rules.parseLoopbackPort(body.loopbackPort);
  if (loopbackPort !== null && typeof loopbackPort === "object") return fail(e, 400, "usage", loopbackPort.problem);
  const db = $app.db();
  const taken = liveDevices(db).map((d) => d.body.userCode);
  let userCode = newUserCode();
  while (taken.indexOf(userCode) !== -1) userCode = newUserCode();
  const deviceCode = newSecret();
  const nowMs = Date.now();
  putRowBody(db, "_a2app_devices", $security.sha256(deviceCode), {
    userCode: userCode,
    agentName: typeof agentName === "string" ? agentName.trim() : null,
    scopes: parsed.scopes,
    expiresInSeconds: parsed.expiresInSeconds,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + rules.AUTH.DEVICE_CODE_TTL_SECONDS * 1000).toISOString(),
    interval: rules.AUTH.DEVICE_POLL_INTERVAL_SECONDS,
    lastPolledAt: null,
    status: "pending",
    approvedBy: null,
    approvedScopes: null,
    // the 127.0.0.1 port the agent waits on, when it is on the person's computer
    loopbackPort: loopbackPort,
    // SHA-256 of the confirmation code issued at approval
    confirmationHash: null,
    confirmAttempts: 0,
  });
  const approve = `${publicLink(e)}${rules.AUTH.ACCOUNT_URL}#approve`;
  return e.json(200, {
    a2app: true,
    deviceCode: deviceCode,
    userCode: userCode,
    verificationUri: approve,
    verificationUriComplete: `${approve}/${userCode}`,
    expiresIn: rules.AUTH.DEVICE_CODE_TTL_SECONDS,
    interval: rules.AUTH.DEVICE_POLL_INTERVAL_SECONDS,
  });
}

/** GET /api/_a2app/auth/device/{userCode} — the person reviews the request. */
function reviewDevice(e, userCode) {
  const manager = managerOf(e, false);
  if (manager === null) return;
  const found = deviceByUserCode($app.db(), userCode);
  if (found === null) return fail(e, 404, "device_code_invalid", "No sign-in request with that code is waiting: it was used, or it expired.");
  const row = found.body;
  return e.json(200, {
    a2app: true,
    userCode: row.userCode,
    agentName: row.agentName,
    scopes: row.scopes,
    expiresIn: row.expiresInSeconds,
    expiresAt: row.expiresAt,
    requestedAt: row.createdAt,
    loopback: typeof row.loopbackPort === "number",
  });
}

/** POST /api/_a2app/auth/device/{userCode} {approve, scopes?} — the person decides. */
function decideDevice(e, userCode) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const manager = managerOf(e, true);
  if (manager === null) return;
  const db = $app.db();
  const found = deviceByUserCode(db, userCode);
  if (found === null) return fail(e, 404, "device_code_invalid", "No sign-in request with that code is waiting: it was used, or it expired.");
  const row = found.body;
  const body = bodyOf(e);
  if (typeof body.approve !== "boolean") return fail(e, 400, "usage", "Decide with { approve: true | false }.");
  if (!body.approve) {
    row.status = "denied";
    putRowBody(db, "_a2app_devices", found.key, row);
    return e.json(200, { a2app: true, ok: true, status: "denied" });
  }
  // The person may only narrow what was asked for.
  let scopes = row.scopes;
  if (body.scopes !== undefined) {
    const parsed = rules.parseGrantRequest({ scopes: body.scopes }, accessEnv().declared);
    if (parsed.problem) return fail(e, 400, "usage", parsed.problem);
    const wider = rules.widerThanAsked(row.scopes, parsed.scopes);
    if (wider.length > 0) return fail(e, 400, "usage", `Approval can only narrow what the agent asked for, not add ${wider.join(", ")}.`);
    scopes = parsed.scopes;
  }
  // Approval hands nothing over by itself: the credential goes only to a poll
  // presenting this code, which the page passes on (to the agent's loopback
  // port, or to the person to give their agent).
  const confirmation = newUserCode();
  row.status = "approved";
  row.approvedBy = manager.principal;
  row.approvedScopes = scopes;
  row.confirmationHash = $security.sha256(confirmation);
  putRowBody(db, "_a2app_devices", found.key, row);
  return e.json(200, { a2app: true, ok: true, status: "approved", confirmation: confirmation, redirect: rules.loopbackRedirect(row.loopbackPort, confirmation) });
}

/** POST /api/_a2app/auth/token {deviceCode, confirmation?} — the agent polls. */
function pollDevice(e) {
  const rules = require(`${__hooks}/_a2app_rules.js`);
  const body = bodyOf(e);
  const deviceCode = body.deviceCode;
  if (typeof deviceCode !== "string") return fail(e, 400, "usage", "Poll with { deviceCode }.");
  const key = $security.sha256(deviceCode);
  // The confirmation code as typed (any case, dash optional), by its hash.
  const confirmation = typeof body.confirmation === "string" ? rules.normalizeUserCode(body.confirmation) : "";
  const presented = confirmation === "" ? null : $security.sha256(confirmation);
  // Read, decide and write back in one transaction: of two polls at once, the
  // second sees the first's result, so an approved request issues once.
  let poll = null;
  let row = null;
  let issued = null;
  let inactive = false;
  $app.runInTransaction((tx) => {
    row = rowBody(tx.db(), "_a2app_devices", key);
    poll = rules.pollDevice(row, Date.now(), presented);
    if (poll.row === null) {
      if (row !== null) deleteRow(tx.db(), "_a2app_devices", key);
    } else {
      putRowBody(tx.db(), "_a2app_devices", key, poll.row);
    }
    if (poll.outcome !== "issue") return;
    const info = principalInfo(row.approvedBy);
    if (!info || !info.active) {
      inactive = true;
      return;
    }
    issued = mintCredential(tx.db(), { principal: row.approvedBy, agentName: row.agentName, scopes: row.approvedScopes, expiresInSeconds: row.expiresInSeconds });
    issued.principalName = info.name;
  });
  switch (poll.outcome) {
    case "expired":
      return fail(e, 400, "expired_token", "This sign-in request expired or was already used. Start again.");
    case "denied":
      return fail(e, 400, "access_denied", "The person declined this agent's request.");
    case "confirmation_required":
      return fail(e, 400, "confirmation_required", "Approved. Present the confirmation code the approval produced.", { interval: poll.row.interval });
    case "confirmation_invalid":
      return fail(e, 400, "confirmation_invalid", `That is not this request's confirmation code (${rules.AUTH.DEVICE_CONFIRM_ATTEMPTS - poll.row.confirmAttempts} tries left).`);
    case "void":
      return fail(e, 400, "access_denied", "Too many wrong confirmation codes: this request is void. Start again.");
    case "issue":
      if (inactive) return fail(e, 400, "access_denied", "The person who approved this is no longer active.");
      return e.json(200, { a2app: true, token: issued.token, credential: rules.credentialWire(issued.grant, issued.principalName) });
    case "slow_down":
      return fail(e, 400, "slow_down", `Polling too fast: wait ${poll.row.interval} s between polls.`, { interval: poll.row.interval });
    default:
      return fail(e, 400, "authorization_pending", "Waiting for the person to approve.", { interval: poll.row.interval });
  }
}

/* ------------------------------------------------------- account page */

/** GET /_a2app/account — the framework's account page (sign in, invites,
 *  people, the agents acting for you), the same file in every blueprint. */
function accountPage(e) {
  let page;
  try {
    page = toString($os.readFile(`${__hooks}/../../a2app-account.html`));
  } catch (_missing) {
    return fail(e, 404, "not_found", "This app ships no account page (a2app-account.html).");
  }
  return e.html(200, page);
}

/* ----------------------------------------------------- update watcher */

/** GET /_a2app/update.js — the framework's script in every View, the same file
 *  in every blueprint with one: it keeps an open page current with the app and
 *  with the theme of a host that frames it. */
function updateScript(e) {
  let script;
  try {
    script = $os.readFile(`${__hooks}/../../a2app-update.js`);
  } catch (_missing) {
    return fail(e, 404, "not_found", "This app ships no update script (a2app-update.js).");
  }
  return e.blob(200, "text/javascript; charset=utf-8", script);
}

module.exports = {
  identity: identity, describe: describe, guard: guard, deleteGuard: deleteGuard, keyedWrite: keyedWrite,
  nativeGate: nativeGate,
  ensureStore: ensureStore, runOperation: runOperation, approvals: approvals, trigger: trigger,
  listTasks: listTasks, getTask: getTask, taskAction: taskAction,
  caller: caller, listEvents: listEvents, context: context, operationMethod: operationMethod,
  whoami: whoami, mcp: mcp,
  session: session, createInvite: createInvite, invite: invite, users: users,
  listCredentials: listCredentials, issueCredential: issueCredential, revokeCredential: revokeCredential,
  startDevice: startDevice, reviewDevice: reviewDevice, decideDevice: decideDevice, pollDevice: pollDevice,
  accountPage: accountPage, updateScript: updateScript,
};
