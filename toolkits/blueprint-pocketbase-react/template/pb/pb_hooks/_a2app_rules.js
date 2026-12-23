/**
 * A2App pure rules (SYSTEM-OWNED — hash-locked in the ownership canon).
 *
 * The guard rules ported to the PocketBase JS (Goja) runtime. They MUST match
 * `@a2app/rules` behavior on rejections; the conformance suite is the parity
 * oracle. Written as CommonJS so both Goja (`require`) and Node (for the gate
 * self-test: `node _a2app_rules.js --selftest`) load it. No PocketBase globals
 * here — this layer is pure.
 */
var RULES_VERSION = "0.1.0";
var MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validYmd(y, m, d) {
  if (m < 1 || m > 12 || d < 1) return false;
  var mx = MONTH[m - 1];
  if (m === 2 && y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) mx = 29;
  return d <= mx;
}
function looksLikeDate(v) {
  if (typeof v !== "string") return false;
  var m = v.match(/^(\d{4})-(\d{2})-(\d{2})([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/);
  return !!m && validYmd(+m[1], +m[2], +m[3]);
}
function isDayKey(v) {
  if (typeof v !== "string") return false;
  var m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return !!m && validYmd(+m[1], +m[2], +m[3]);
}
function blank(v) {
  return v === null || v === undefined || v === "";
}
function violation(code, field, expected, got) {
  return { code: code, field: field, expected: expected, got: got === undefined ? null : got };
}

/** Validate a RAW body against normalized fields; returns every violation. */
function validate(fields, body, allow) {
  allow = allow || {};
  var byName = {};
  var writable = [];
  for (var i = 0; i < fields.length; i++) {
    byName[fields[i].name] = fields[i];
    if (!fields[i].readOnly) writable.push(fields[i].name);
  }
  var out = [];
  for (var key in body) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    if (allow[key]) continue;
    var f = byName[key];
    var val = body[key];
    if (!f) { out.push(violation("unknown_field", key, "one of: " + writable.join(", "), val)); continue; }
    if (f.readOnly) { out.push(violation("read_only_field", key, "not writable (server-managed)", val)); continue; }
    if (blank(val)) continue;
    if (f.type === "datetime" && !looksLikeDate(val)) out.push(violation("invalid_date", key, "an ISO 8601 date", val));
    else if (f.dayKey && !isDayKey(val)) out.push(violation("invalid_daykey", key, 'a day key "YYYY-MM-DD"', val));
    else if (f.type === "string" && typeof val !== "string") out.push(violation("invalid_string", key, "text", val));
    else if (f.type === "number" && typeof val !== "number" && !(typeof val === "string" && val.trim() !== "" && !isNaN(Number(val)))) out.push(violation("invalid_number", key, "a number", val));
    else if (f.type === "boolean" && typeof val !== "boolean" && val !== "true" && val !== "false") out.push(violation("invalid_boolean", key, "true or false", val));
    else if (f.type === "enum" && f.values && f.values.length && f.values.map(String).indexOf(String(val)) === -1) out.push(violation("invalid_enum", key, "one of: " + f.values.join(" | "), val));
  }
  return out;
}

function labelField(fields) {
  var names = fields.map(function (f) { return f.name; });
  var pref = ["title", "name", "label"];
  for (var i = 0; i < pref.length; i++) if (names.indexOf(pref[i]) !== -1) return pref[i];
  for (var j = 0; j < fields.length; j++) if (fields[j].type === "string" && fields[j].required && !fields[j].readOnly) return fields[j].name;
  return null;
}

/** Every published attribute of a field, rendered deterministically. Must match
 *  `fieldPrint` in @a2app/rules: a client caches describe against this value and
 *  is told never to write against a stale schema, so narrowing an enum or
 *  tightening a max has to move the hash. */
function fieldPrint(f) {
  var parts = [f.name + ":" + f.type];
  if (f.required) parts.push("req");
  if (f.readOnly) parts.push("ro");
  if (f.writeOnly) parts.push("wo");
  if (f.dayKey) parts.push("day");
  if (typeof f.max === "number") parts.push("max=" + f.max);
  if (f.entity) parts.push("entity=" + f.entity);
  if (f.values && f.values.length) parts.push("values=" + f.values.slice().sort().join("|"));
  return parts.join(":");
}

/** JSON with object keys sorted at every depth, so declaration key order cannot
 *  move the hash. */
function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  var keys = Object.keys(value).sort();
  return "{" + keys.map(function (k) { return JSON.stringify(k) + ":" + stableJson(value[k]); }).join(",") + "}";
}

function operationPrint(o) {
  var flags = (o.destructive ? "d" : "") + (o.readOnly ? "r" : "") + (o.idempotent ? "i" : "");
  var parts = [flags ? o.name + ":" + flags : o.name];
  if (o.module) parts.push("mod=" + o.module);
  if (o.entity) parts.push("on=" + o.entity);
  if (o.preview) parts.push("preview=" + o.preview);
  if (o.params && Object.keys(o.params).length) parts.push("params=" + stableJson(o.params));
  if (o.appliesWhen) parts.push("when=" + stableJson(o.appliesWhen));
  return parts.join(":");
}

/** `entities` maps a name to {fields, module, auth?}. `module` is required for
 *  the same reason it is in @a2app/rules: an entity that could move between
 *  modules without moving the hash would leave caches placing it in the old one. */
function schemaVersion(entities, operations) {
  var parts = [];
  for (var name in entities) {
    if (!Object.prototype.hasOwnProperty.call(entities, name)) continue;
    var value = entities[name];
    var attrs = [name + "(" + value.fields.map(fieldPrint).sort().join(",") + ")"];
    if (value.auth) attrs.push("auth");
    attrs.push("mod=" + value.module);
    parts.push(attrs.join(":"));
  }
  parts.sort();
  var ops = (operations || []).map(operationPrint).sort();
  var joined = parts.join(";") + "|" + ops.join(",");
  var h = 5381;
  for (var k = 0; k < joined.length; k++) h = ((h * 33) ^ joined.charCodeAt(k)) >>> 0;
  return "sv_" + h.toString(16);
}

/* ---------------- availability predicates (A2APP-SPEC 3.4) ----------------
 * Parity oracle: adapters/rules/src/predicate.ts. The same predicate and the
 * same record must yield the same availability and the same blocked reason on
 * every stack — a model never decides either. */

function asDeclared(value, type) {
  if (blank(value)) return null;
  if (type === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
    return value;
  }
  if (type === "number") {
    if (typeof value === "number") return value;
    if (typeof value === "string") {
      var n = Number(value);
      return isFinite(n) ? n : value;
    }
    return value;
  }
  return value;
}

function sameValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a === "object" || typeof b === "object") return stableJson(a) === stableJson(b);
  return false;
}

function fieldIndex(fields) {
  var index = {};
  for (var i = 0; i < fields.length; i++) index[fields[i].name] = fields[i];
  return index;
}

function readField(record, name, index) {
  return asDeclared(record[name], index[name] ? index[name].type : undefined);
}

function evaluatePredicate(p, record, fields) {
  return evalPred(p, record, fieldIndex(fields));
}

function evalPred(p, record, index) {
  var i;
  if (p.all) {
    for (i = 0; i < p.all.length; i++) if (!evalPred(p.all[i], record, index)) return false;
    return true;
  }
  if (p.any) {
    for (i = 0; i < p.any.length; i++) if (evalPred(p.any[i], record, index)) return true;
    return false;
  }
  if (p.not) return !evalPred(p.not, record, index);

  var actual = readField(record, p.field, index);
  var type = index[p.field] ? index[p.field].type : undefined;
  if (Object.prototype.hasOwnProperty.call(p, "isBlank")) return (actual === null) === p.isBlank;
  if (Object.prototype.hasOwnProperty.call(p, "eq")) return sameValue(actual, asDeclared(p.eq, type));
  if (Object.prototype.hasOwnProperty.call(p, "ne")) return !sameValue(actual, asDeclared(p.ne, type));
  if (p["in"]) {
    for (i = 0; i < p["in"].length; i++) if (sameValue(actual, asDeclared(p["in"][i], type))) return true;
    return false;
  }
  if (p.notIn) {
    for (i = 0; i < p.notIn.length; i++) if (sameValue(actual, asDeclared(p.notIn[i], type))) return false;
    return true;
  }
  // Unrecognised form: refuse rather than default to available.
  return false;
}

function renderValue(v) {
  if (v === null || v === undefined) return "blank";
  if (typeof v === "string") return '"' + v + '"';
  if (typeof v === "object") return stableJson(v);
  return String(v);
}

function renderList(values) {
  var parts = values.map(renderValue);
  if (parts.length <= 1) return parts.join("");
  return parts.slice(0, -1).join(", ") + " or " + parts[parts.length - 1];
}

function explainPredicate(p, record, fields) {
  var index = fieldIndex(fields);
  if (evalPred(p, record, index)) return "the condition holds";
  return explainPred(p, record, index);
}

function explainPred(p, record, index) {
  var i;
  if (p.all) {
    for (i = 0; i < p.all.length; i++) if (!evalPred(p.all[i], record, index)) return explainPred(p.all[i], record, index);
    return "the condition holds";
  }
  if (p.any) return p.any.length ? explainPred(p.any[0], record, index) : "no condition is satisfiable";
  if (p.not) {
    var inner = p.not;
    if (Object.prototype.hasOwnProperty.call(inner, "isBlank")) {
      return inner.isBlank ? inner.field + " is blank" : inner.field + " is set";
    }
    if (Object.prototype.hasOwnProperty.call(inner, "eq")) {
      return inner.field + " is " + renderValue(readField(record, inner.field, index));
    }
    return "the condition is not met";
  }
  var actual = readField(record, p.field, index);
  if (Object.prototype.hasOwnProperty.call(p, "isBlank")) {
    return p.isBlank ? p.field + " is set to " + renderValue(actual) + ", not blank" : p.field + " is blank";
  }
  if (Object.prototype.hasOwnProperty.call(p, "eq")) {
    return p.field + " is " + renderValue(actual) + ", not " + renderValue(p.eq);
  }
  if (Object.prototype.hasOwnProperty.call(p, "ne")) return p.field + " is " + renderValue(actual);
  if (p["in"]) return p.field + " is " + renderValue(actual) + ", not " + renderList(p["in"]);
  if (p.notIn) return p.field + " is " + renderValue(actual);
  return "the condition is not met";
}

/** One human+machine readable sentence. Adapters MUST NOT invent their own —
 *  identical rules must produce identical text on every backend. */
function describeViolation(v, serverNow) {
  var msg = "Rejected by a2app (" + v.code + '): field "' + v.field + '" expects ' + v.expected + "; got " + JSON.stringify(v.got);
  if ((v.code === "invalid_date" || v.code === "invalid_daykey") && serverNow) msg += '. Example: "' + String(serverNow).slice(0, 10) + '"';
  if (serverNow) msg += ". Server time is " + serverNow;
  return msg + ".";
}

function describeIncomplete(lost) {
  var names = lost.map(function (l) { return l.field; }).join(", ");
  return "Rejected by a2app (not_stored): the database did not store " + names + ". Do NOT report this as done.";
}

/**
 * Which declared fields point at `target`, and would therefore be left dangling
 * if a record of it were deleted.
 *
 * Pure so it can be self-tested: the hook that calls it cannot be, because it
 * only runs inside PocketBase. `entities` is { name: { fields: [...] } } as the
 * adapter maps it; a field opts out with onDelete "ignore".
 */
function referencingFields(entities, target) {
  var out = [];
  var names = Object.keys(entities || {});
  for (var i = 0; i < names.length; i++) {
    var def = entities[names[i]];
    var fields = (def && def.fields) || [];
    for (var j = 0; j < fields.length; j++) {
      var f = fields[j];
      if (f.type !== "ref" && f.type !== "list<ref>") continue;
      if (f.entity !== target) continue;
      if ((f.onDelete || "restrict") !== "restrict") continue;
      out.push({ entity: names[i], field: f.name, list: f.type === "list<ref>" });
    }
  }
  return out;
}

/* ---------------- operation arguments ----------------
 * An operation IS a write, so its arguments go through the same guard as a
 * record write. Parity oracle: `paramFields` + `validate(…, {requireRequired})`
 * in adapter-core. Every parameter is supplied fresh on each call, so a declared
 * `required` is always enforced: absent or blank is `missing_required`. */

function paramFields(params) {
  var out = [];
  var names = Object.keys(params || {});
  for (var i = 0; i < names.length; i++) {
    var p = params[names[i]] || {};
    var f = { name: names[i], type: p.type };
    if (p.required !== undefined) f.required = p.required;
    if (p.max !== undefined) f.max = p.max;
    if (p.values !== undefined) f.values = p.values;
    if (p.entity !== undefined) f.entity = p.entity;
    out.push(f);
  }
  return out;
}

function validateArgs(params, args) {
  var fields = paramFields(params);
  var out = [];
  var keys = Object.keys(args || {});
  for (var i = 0; i < keys.length; i++) {
    var f = null;
    for (var j = 0; j < fields.length; j++) if (fields[j].name === keys[i]) f = fields[j];
    if (f && f.required && blank(args[keys[i]])) {
      out.push(violation("missing_required", keys[i], "a non-blank value (required field)", args[keys[i]]));
    }
  }
  if (fields.length === 0) {
    // "one of: " with nothing after it reads as a truncated message.
    for (var k = 0; k < keys.length; k++) {
      out.push(violation("unknown_field", keys[k], "nothing — no writable fields are declared", args[keys[k]]));
    }
  } else {
    var found = validate(fields, args || {}, {});
    for (var n = 0; n < found.length; n++) out.push(found[n]);
  }
  for (var m = 0; m < fields.length; m++) {
    if (fields[m].required && !Object.prototype.hasOwnProperty.call(args || {}, fields[m].name)) {
      out.push(violation("missing_required", fields[m].name, "a non-blank value (required field)", undefined));
    }
  }
  return out;
}

/** What an Idempotency-Key on a record write belongs to: the entity on a create,
 *  the record on an update (so the two can't meet: a collection's name holds no
 *  `#`); null on anything else, which takes no key. */
function recordKeyScope(method, collection, id) {
  if (method === "POST" && !id) return collection;
  if (method === "PATCH" && id) return collection + "#" + id;
  return null;
}

/* ---------------- canonical JSON (RFC 8785) ----------------
 * Parity oracle: adapters/adapter-core/src/canon.ts. A call's fingerprint and the
 * task dedup key are hashes of this text, so two adapters that canonicalize the
 * same call identically compute the same hash. Hashing needs the runtime
 * (PocketBase `$security.sha256`, Node `crypto`), so this layer stops at the text. */

function canonicalize(v) {
  if (v === null || v === undefined) return "null";
  var t = typeof v;
  if (t === "boolean") return v ? "true" : "false";
  if (t === "number") {
    if (!isFinite(v)) throw new Error("cannot canonicalize a non-finite number");
    return String(v);
  }
  if (t === "string") return canonicalString(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  if (t === "object") {
    var keys = Object.keys(v).sort();
    return "{" + keys.map(function (k) { return canonicalString(k) + ":" + canonicalize(v[k]); }).join(",") + "}";
  }
  throw new Error("cannot canonicalize value of type " + t);
}

function canonicalString(s) {
  var out = '"';
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    var code = s.charCodeAt(i);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20) out += "\\u" + ("0000" + code.toString(16)).slice(-4);
    else out += ch;
  }
  return out + '"';
}

/** What a call's fingerprint is the SHA-256 of: this exact operation with these
 *  exact arguments (adapter-core `callFingerprint`). An approval request is found
 *  by it, so the same call from the same caller finds the request it opened. It
 *  is never a credential: a person's decision is what runs the call. */
function callText(operation, args) {
  return canonicalize({ operation: operation, args: args === null || args === undefined ? {} : args });
}

/* ---------------- a person's approval (spec/v0_2/approvals.md) ----------------
 * Parity oracle: adapters/adapter-core/src/approval.ts and `viaApproval` /
 * `handleApprovals` in adapters/adapter-core/src/server.ts. An agent's call to a
 * destructive operation opens a request; a person decides it; approving runs the
 * call as the agent that asked; the agent's same call collects the outcome once.
 * The table and the hash need the runtime; what a request is, how it is found,
 * when it goes, and what is said about it are decided here. */

/** How long a person has to decide. */
var APPROVAL_PENDING_MS = 24 * 60 * 60 * 1000;
/** How long a decided request waits for the agent to collect it. */
var APPROVAL_KEPT_MS = 24 * 60 * 60 * 1000;

/** A new request for this call, as this caller. `input` is { id, operation, args,
 *  call, ctx, preview }, `preview` being `{ operation, result }` or null. */
function newApproval(input, nowMs) {
  var ctx = input.ctx;
  return {
    id: input.id,
    operation: input.operation,
    args: input.args,
    call: input.call,
    credentialId: ctx.credentialId,
    principal: ctx.principal,
    agentName: ctx.agentName === undefined ? null : ctx.agentName,
    role: ctx.role,
    preview: input.preview,
    status: "pending",
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + APPROVAL_PENDING_MS).toISOString(),
    decidedAt: null,
    decidedBy: null,
    collected: false,
  };
}

/** Whether nobody can use a request any more: undecided past its time, or
 *  decided and kept long enough for the agent to collect it. */
function approvalGone(row, nowMs) {
  if (row.status === "pending") return Date.parse(row.expiresAt) <= nowMs;
  return row.collected === true || Date.parse(row.decidedAt || row.createdAt) + APPROVAL_KEPT_MS <= nowMs;
}

/** This caller's request for this call that the agent has not collected yet. */
function openApproval(rows, ctx, call) {
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (row.collected || row.call !== call) continue;
    if (row.credentialId === ctx.credentialId && row.principal === ctx.principal) return row;
  }
  return null;
}

/** A request as the wire shows it. `url` is where a person decides it. The
 *  arguments and the preview are what the person is shown; the result and the
 *  error are there once it ran. */
function approvalWire(row, url) {
  var out = {
    id: row.id,
    status: row.status,
    url: url,
    operation: row.operation,
    args: row.args,
    agentName: row.agentName,
    principal: row.principal,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
  if (row.preview !== null && row.preview !== undefined) {
    var fitted = fitPreview(row.preview.result, DESCRIBE_BUDGET_CHARS);
    out.preview = fitted.preview;
    out.previewOperation = row.preview.operation;
    if (fitted.omitted > 0) out.previewOmitted = fitted.omitted;
  }
  if (row.decidedAt !== null && row.decidedAt !== undefined) out.decidedAt = row.decidedAt;
  if (row.decidedBy !== null && row.decidedBy !== undefined) out.decidedBy = row.decidedBy;
  if (row.status === "done") out.result = row.result === undefined ? null : row.result;
  if (row.error !== undefined) out.error = row.error;
  return out;
}

/** What an agent is told when its call waits for a person. */
function approvalMessage(operation, url) {
  return (
    '"' + operation + "\" needs a person's approval before it runs. " +
    "Send the person this link to approve it: " + url + " " +
    "Once they approve, it runs: make the same call again to get its result."
  );
}

/* ---------------- many in one call ----------------
 * Parity oracle: `callsOf`, `guardCalls` and `runCalls` in
 * adapters/adapter-core/src/server.ts. */

/** The calls one request makes: `{ calls, batch }`, or `{ refusal }`. An
 *  operation that does not declare its own `items` takes a list there and runs
 *  once per item, each item over the call's other arguments. */
function callsOf(params, args) {
  var has = Object.prototype.hasOwnProperty;
  if (has.call(params || {}, "items") || !has.call(args, "items")) return { calls: [args], batch: false };
  var list = args.items;
  var fits = Array.isArray(list) && list.length > 0;
  for (var i = 0; fits && i < list.length; i++) fits = list[i] !== null && typeof list[i] === "object" && !Array.isArray(list[i]);
  if (!fits) {
    return {
      refusal: {
        status: 400,
        code: "invalid_string",
        message: "`items` is a non-empty list of argument objects, one per call: [{...}, {...}].",
        extra: { field: "items", expected: "a list of objects" },
      },
    };
  }
  var shared = {};
  for (var k in args) if (has.call(args, k) && k !== "items") shared[k] = args[k];
  var calls = [];
  for (var j = 0; j < list.length; j++) {
    var one = {};
    for (var s in shared) one[s] = shared[s];
    for (var m in list[j]) if (has.call(list[j], m)) one[m] = list[j][m];
    calls.push(one);
  }
  return { calls: calls, batch: true };
}

/** Every violation of every call, each naming its item in a batch: the 400 body,
 *  or null when every call passes. Nothing runs, and nobody is asked, until all
 *  of them pass. */
function guardCalls(params, calls, batch, serverNow) {
  var all = [];
  for (var i = 0; i < calls.length; i++) {
    var found = validateArgs(params || {}, calls[i]);
    for (var j = 0; j < found.length; j++) {
      if (batch) found[j].item = i;
      all.push(found[j]);
    }
  }
  if (all.length === 0) return null;
  var first = all[0];
  var body = {
    a2app: true, ok: false, code: first.code, field: first.field, expected: first.expected, got: first.got,
    message: describeViolation(first, serverNow),
    violations: all.map(function (v) { return { code: v.code, field: v.field, expected: v.expected, got: v.got }; }),
  };
  if (batch) {
    body.item = first.item;
    body.message = "Item " + first.item + ": " + body.message;
    body.violations = all.map(function (v) { return { item: v.item, code: v.code, field: v.field, expected: v.expected, got: v.got }; });
  }
  return body;
}

/** A preview's answer with anything JSON does not carry removed, so it compares
 *  as what a caller is shown. */
function plainJson(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

/** The arguments a preview is run with: those of the call it takes. */
function previewArgs(target, args) {
  var taken = (target && target.params) || {};
  var out = {};
  var keys = Object.keys(args);
  for (var i = 0; i < keys.length; i++) if (Object.prototype.hasOwnProperty.call(taken, keys[i])) out[keys[i]] = args[keys[i]];
  return out;
}

/** The size of one describe level, and of what is shown of a preview. */
var DESCRIBE_BUDGET_CHARS = 5000;

function jsonSize(v) {
  var text = JSON.stringify(v);
  return (text === undefined ? "null" : text).length;
}

/** A preview cut to the describe budget, with how many entries were left out.
 *  The key always covers the whole of it: what is cut is only what is shown. */
function fitPreview(result, budget) {
  if (jsonSize(result) <= budget) return { preview: result, omitted: 0 };
  /** The longest prefix of `list` that fits once `wrap` has placed it. */
  function cut(list, wrap) {
    var low = 0;
    var high = list.length;
    while (low < high) {
      var mid = Math.ceil((low + high) / 2);
      if (jsonSize(wrap(list.slice(0, mid))) <= budget) low = mid;
      else high = mid - 1;
    }
    var preview = wrap(list.slice(0, low));
    return jsonSize(preview) <= budget ? { preview: preview, omitted: list.length - low } : null;
  }
  if (Array.isArray(result)) {
    return cut(result, function (kept) { return kept; }) || { preview: null, omitted: result.length };
  }
  if (result !== null && typeof result === "object") {
    // The list in the answer is what grows, so it is what is cut.
    var longest = null;
    var names = Object.keys(result);
    for (var i = 0; i < names.length; i++) {
      if (!Array.isArray(result[names[i]])) continue;
      if (longest === null || jsonSize(result[names[i]]) > jsonSize(result[longest])) longest = names[i];
    }
    if (longest !== null) {
      var fitted = cut(result[longest], function (kept) {
        var copy = {};
        for (var j = 0; j < names.length; j++) copy[names[j]] = names[j] === longest ? kept : result[names[j]];
        return copy;
      });
      if (fitted) return fitted;
    }
  }
  return { preview: null, omitted: 1 };
}

/** Every problem with the previews these operations name, as `<operation>: …`. */
function previewProblems(operations) {
  var problems = [];
  var byName = {};
  for (var i = 0; i < operations.length; i++) byName["op " + operations[i].name] = operations[i];
  for (var k = 0; k < operations.length; k++) {
    var o = operations[k];
    if (o.preview === undefined) continue;
    var at = String(o.name) + ": preview";
    if (typeof o.preview !== "string" || o.preview === "") {
      problems.push(at + " is the name of a read-only operation, got " + JSON.stringify(o.preview));
      continue;
    }
    if (o.destructive !== true) problems.push(at + " is for a destructive operation: nothing else is approved");
    var target = byName["op " + o.preview];
    if (target === undefined) {
      problems.push(at + ' names "' + o.preview + '", which is not declared');
      continue;
    }
    // It runs before anyone has approved anything, so it must change nothing.
    if (target.readOnly !== true || target.destructive === true) {
      problems.push(at + ' names "' + o.preview + '", which must be readOnly and not destructive');
    }
    // It is run with the call's own arguments, so it can ask for nothing else.
    var own = declaredParams(o);
    var takes = declaredParams(target);
    var names = Object.keys(takes);
    for (var n = 0; n < names.length; n++) {
      var name = names[n];
      var given = Object.prototype.hasOwnProperty.call(own, name) ? own[name] : undefined;
      var param = takes[name] || {};
      var label = at + ' "' + o.preview + '"';
      if (given === undefined || given === null) problems.push(label + ' takes "' + name + '", which ' + String(o.name) + " does not");
      else if (given.type !== param.type) problems.push(label + ' takes "' + name + '" as ' + String(param.type) + ", " + String(o.name) + " as " + String(given.type));
      else if (param.required === true && given.required !== true) problems.push(label + ' requires "' + name + '", which ' + String(o.name) + " leaves optional");
    }
  }
  return problems;
}

function declaredParams(o) {
  return o.params !== null && typeof o.params === "object" ? o.params : {};
}

/* ---------------- what an agent reads before it acts (A2APP-SPEC 3) ----------------
 * Parity oracle: `buildModule`, `buildOperation`, `buildManual` and `notInGrant`
 * in adapters/adapter-core/src/describe.ts, `signatureOf` and `MANUAL_PATH` in
 * adapters/rules. The levels are built here from plain values, so the self-test
 * holds them; the adapter reads the app and the caller and hands them over. */

/** The describe path of the app's manual. No module may have this name. */
var MANUAL_PATH = "manual";
/** The most of the manual one answer holds, in characters. */
var MANUAL_BUDGET_CHARS = 12000;

/** An operation's parameters in the form a caller writes them: `--name <type>`
 *  when required, `[--name <type>]` when not, in declared order. An enum shows
 *  its values, a ref the entity its id names. */
function signatureOf(params) {
  var p = params || {};
  return Object.keys(p)
    .map(function (name) {
      var d = p[name] || {};
      var type = d.type;
      if (d.values && d.values.length > 0) type = d.values.join("|");
      else if (d.entity && (d.type === "ref" || d.type === "list<ref>")) type = d.type + ":" + d.entity;
      return d.required === true ? "--" + name + " <" + type + ">" : "[--" + name + " <" + type + ">]";
    })
    .join(" ");
}

/** Why a caller cannot run an operation it can see. It stays on its screen with
 *  this reason: a hidden operation cannot be told from one the app lacks. */
function notInGrant(name) {
  return "not in your grant (op:" + name + "): ask the person for it";
}

function levelSize(level) {
  return JSON.stringify(level).length;
}

/** Trim a list from the end until the level fits, reporting what was dropped. */
function fitList(build, items, budget) {
  var whole = build(items.slice(), 0);
  if (levelSize(whole) <= budget) return whole;
  var lo = 0;
  var hi = items.length;
  while (lo < hi) {
    var mid = Math.ceil((lo + hi) / 2);
    if (levelSize(build(items.slice(0, mid), items.length - mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return build(items.slice(0, lo), items.length - lo);
}

function withoutSummary(rows) {
  return rows.map(function (row) {
    var out = {};
    for (var k in row) if (k !== "summary") out[k] = row[k];
    return out;
  });
}

/**
 * A module's contents: its entities by name, and its own operations as the line
 * that calls each. `module` is { name, summary? }, `entities` [{ name, summary? }],
 * `operations` the module's operations that belong to no entity, `canRun(o)`
 * whether the caller holds `op:<name>`. Detail goes before existence when it would
 * overflow: operation summaries, then every summary, then trailing operations and
 * entities, counted in `truncated`. `?all=true` is names only, never cut.
 */
function moduleLevel(module, entities, operations, canRun, all, budget) {
  var limit = budget === undefined ? DESCRIBE_BUDGET_CHARS : budget;
  var owned = entities.map(function (e) {
    var row = { name: e.name };
    if (e.summary) row.summary = e.summary;
    return row;
  });
  var ops = operations.map(function (o) {
    var row = { name: o.name };
    if (o.description) row.summary = o.description;
    row.destructive = o.destructive === true;
    if (o.readOnly) row.readOnly = true;
    row.signature = signatureOf(o.params);
    if (!canRun(o)) row.blocked = notInGrant(o.name);
    return row;
  });
  var next = [];
  if (owned.length > 0) next.push("describe/" + module.name + "/{entity}");
  if (ops.length > 0) next.push("describe/" + module.name + "/{operation}");
  function build(entityRows, opRows, truncated) {
    var level = {
      level: "module",
      path: module.name,
      entities: entityRows,
      operations: opRows,
      next: truncated > 0 ? next.concat(["describe/" + module.name + "?all=true"]) : next,
    };
    if (module.summary) level.summary = module.summary;
    if (truncated > 0) level.truncated = truncated;
    return level;
  }
  if (all) {
    return build(
      owned.map(function (e) { return { name: e.name }; }),
      ops.map(function (o) { return { name: o.name, destructive: o.destructive }; }),
      0
    );
  }
  var fits = function (level) { return levelSize(level) <= limit; };
  var whole = build(owned, ops, 0);
  if (fits(whole)) return whole;
  var opsBare = withoutSummary(ops);
  var withoutOpSummaries = build(owned, opsBare, 0);
  if (fits(withoutOpSummaries)) return withoutOpSummaries;
  var entitiesBare = withoutSummary(owned);
  var bare = build(entitiesBare, opsBare, 0);
  if (fits(bare)) return bare;
  // Still too wide: trailing operations go, then trailing entities. The order
  // the app declared decides what stays.
  var withEveryEntity = fitList(function (kept, cut) { return build(entitiesBare, kept, cut); }, opsBare, limit);
  if (fits(withEveryEntity) && withEveryEntity.operations.length > 0) return withEveryEntity;
  return fitList(function (kept, cut) { return build(kept, [], cut + opsBare.length); }, entitiesBare, limit);
}

/**
 * One operation in full, at `describe/{module}/{operation}`: what it does, and
 * each parameter with its description, values and target. `blocked` is the
 * not-in-grant reason, or null. Over the budget, parameter descriptions go
 * first, then the operation's own words are cut to what fits.
 */
function operationLevel(module, o, blocked, budget) {
  var limit = budget === undefined ? DESCRIBE_BUDGET_CHARS : budget;
  var call = o.entity ? "describe/" + module + "/" + o.entity + "/{id}" : module + " " + o.name;
  function build(params, description) {
    var level = { level: "operation", path: module + "/" + o.name, name: o.name };
    if (description) level.description = description;
    level.destructive = o.destructive === true;
    if (o.readOnly) level.readOnly = true;
    if (o.idempotent) level.idempotent = true;
    if (o.entity) level.entity = o.entity;
    if (o.appliesWhen) level.appliesWhen = o.appliesWhen;
    if (o.preview) level.preview = o.preview;
    level.params = params;
    level.signature = signatureOf(o.params);
    if (blocked !== null && blocked !== undefined) level.blocked = blocked;
    level.next = [call, "describe/" + module];
    return level;
  }
  var whole = build(o.params || {}, o.description);
  if (levelSize(whole) <= limit) return whole;
  var bareParams = {};
  var declared = o.params || {};
  for (var name in declared) {
    if (!Object.prototype.hasOwnProperty.call(declared, name)) continue;
    var rest = {};
    for (var k in declared[name] || {}) if (k !== "description") rest[k] = declared[name][k];
    bareParams[name] = rest;
  }
  var shorter = build(bareParams, o.description);
  if (levelSize(shorter) <= limit || !o.description) return shorter;
  var room = Math.max(0, o.description.length - (levelSize(shorter) - limit) - 1);
  return build(bareParams, o.description.slice(0, room) + "…");
}

/**
 * The app's manual, its `AGENT_APP.md` (`whole`: the text, or null when it has
 * none). Longer than MANUAL_BUDGET_CHARS, it is cut at the last section heading
 * that fits, the rest counted in `truncated` (characters); `all` returns it whole.
 */
function manualLevel(app, whole, all) {
  var text = whole;
  var truncated = 0;
  if (whole !== null && all !== true && whole.length > MANUAL_BUDGET_CHARS) {
    var head = whole.slice(0, MANUAL_BUDGET_CHARS);
    var section = head.lastIndexOf("\n## ");
    text = (section > 0 ? head.slice(0, section) : head).replace(/\s+$/, "");
    truncated = whole.length - text.length;
  }
  var level = {
    level: "manual",
    app: app,
    chars: whole === null ? 0 : whole.length,
    text: text,
    next: truncated > 0 ? ["describe/" + MANUAL_PATH + "?all=true", "describe"] : ["describe"],
  };
  if (truncated > 0) level.truncated = truncated;
  return level;
}

/* ---------------- transports (spec/v0_2/transports.md) ----------------
 * Parity oracle: adapters/rules/src/transports.ts. A declaration names KINDS,
 * never addresses: every transport is reached at the app's own origin. */

/** The closed set of transports, and what an app that declares nothing asks for. */
var TRANSPORTS = ["cli", "mcp", "http"];

/** Why this is not a usable `transports` declaration, or null if it is one. */
function transportsProblem(value) {
  var rule = 'transports is an ordered list of "cli", "mcp", "http", each at most once (the first is the one agents try first)';
  if (!Array.isArray(value)) return rule + ", got " + JSON.stringify(value);
  if (value.length === 0) return rule + ", got an empty list";
  var unknown = value.filter(function (t) { return TRANSPORTS.indexOf(t) === -1; });
  if (unknown.length > 0) return rule + "; not a transport: " + unknown.map(function (t) { return JSON.stringify(t); }).join(", ");
  for (var i = 0; i < value.length; i++) if (value.indexOf(value[i]) !== i) return rule + ", got " + JSON.stringify(value);
  return null;
}

/** The order an app asks for: its declaration, or the default when it declares
 *  nothing. A malformed one reads as none: pb-serve.mjs refuses to start on it,
 *  and an edit made while the app runs must still leave an order to follow. */
function transportsOf(declared) {
  return (transportsProblem(declared) === null ? declared : TRANSPORTS).slice();
}

/** What of the app part this adapter will not serve: the launcher refuses to
 *  start on it, and describe reports one that appears while the app runs. */
function appPartProblems(manifest, operations) {
  var problems = previewProblems(operations).map(function (p) { return "operation " + p; });
  var unusable = manifest && manifest.transports !== undefined ? transportsProblem(manifest.transports) : null;
  if (unusable !== null) problems.push(unusable);
  var modules = (manifest && Array.isArray(manifest.modules)) ? manifest.modules : [];
  for (var i = 0; i < modules.length; i++) {
    if (modules[i] && modules[i].name === MANUAL_PATH) {
      problems.push('a module may not be named "' + MANUAL_PATH + '": describe/' + MANUAL_PATH + " is the app's manual");
    }
  }
  return problems;
}

/** What a task's dedup key is the hash of. Keyed on the OCCURRENCE — the event
 *  type, the capability asked for, and the payload — never on the event record,
 *  whose id is fresh per emit and would deduplicate nothing (A2APP-SPEC 6.2).
 *  Who asked is part of the occurrence (spec/v0_2/auth.md §6.1): the same
 *  request from two people is two tasks, each run as the person who asked. */
function occurrenceText(type, capability, payload, principal) {
  var occurrence = { type: type, capability: capability, payload: payload === undefined ? null : payload };
  if (principal) occurrence.principal = principal;
  return canonicalize(occurrence);
}

/* ---------------- the app→agent queue (A2APP-SPEC 6) ----------------
 * Parity oracle: `handleTasks` in adapters/adapter-core/src/server.ts and
 * `sweep` in store.ts. Storage is the adapter's business; what a task may
 * become, and when, is decided here so the gate's self-test can hold it. */

var QUEUE = {
  /** A `working` task with no update for this long goes back to the queue. */
  TASK_TIMEOUT_MS: 60000,
  /** …until it has been handed out this many times; then it fails. */
  TASK_MAX_DELIVERIES: 5,
  POLL_AFTER_MS: 2000,
  EVENTS_POLL_AFTER_MS: 3000,
  /** The event log is a ring; `seq` stays monotonic so cursors survive a prune. */
  EVENT_RETENTION: 5000,
};

var TERMINAL = ["completed", "failed", "canceled"];

/** A task that has not reached a terminal state: the one a repeated request
 *  joins (spec/v0_2/auth.md §6.1). Once the task is completed, failed or
 *  canceled, the same request queues a new one — handing back the finished
 *  task would leave the person no way to ask again. */
var OPEN_TASK = ["submitted", "working", "input-required"];

/** `input.principal` is who queued the task (spec/v0_2/auth.md §6.1): the
 *  caller of the operation that fired it, or null for work the app queued on
 *  its own, which runs as the owner. */
function newTask(input) {
  var request = { capability: input.capability };
  if (input.payload !== undefined) request.payload = input.payload;
  request.principal = input.principal || null;
  return {
    id: input.id,
    app: input.app,
    event: input.event === undefined ? null : input.event,
    status: "submitted",
    request: request,
    claim: null,
    progress: { step: null, percent: 0 },
    result: null,
    reason: null,
    ask: null,
    createdAt: input.now,
    updatedAt: input.now,
    dedupKey: input.dedupKey || null,
    deliveries: 1,
  };
}

/** The task as the protocol publishes it — never the dedup key or the delivery
 *  count, which are the adapter's bookkeeping. A task stored before 0.2 has no
 *  principal and is published with a null one. */
function taskWire(t) {
  var request = {};
  for (var k in t.request) if (Object.prototype.hasOwnProperty.call(t.request, k)) request[k] = t.request[k];
  request.principal = t.request.principal || null;
  return {
    id: t.id,
    app: t.app,
    event: t.event,
    status: t.status,
    request: request,
    claim: t.claim,
    progress: t.progress,
    result: t.result,
    reason: t.reason,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    pollAfterMs: QUEUE.POLL_AFTER_MS,
  };
}

function refusal(status, code, message, extra) {
  return { error: { status: status, code: code, message: message, extra: extra || {} } };
}

/**
 * Who reaches a task (spec/v0_2/auth.md §6.3). A task holds who asked for it
 * and what was asked and answered, so it is reached like a record: an owner
 * reaches every task, a task credential its own, anyone else the tasks they
 * queued. `ctx` is the caller ({credentialId, principal, role}); `grant` the
 * credential it presented, or null.
 */
function reachesTask(task, ctx, grant) {
  if (grant && grant.task) return grant.task === task.id;
  return ctx.role === "owner" || task.request.principal === ctx.principal;
}

/** Progress and completion come from whoever runs the task: an owner, the
 *  task's own credential, or the credential that holds its claim. */
function runsTask(task, ctx, grant) {
  if (ctx.role === "owner" || (grant && grant.task === task.id)) return true;
  return !!task.claim && task.claim.credentialId === ctx.credentialId && task.claim.principal === ctx.principal;
}

/**
 * One lifecycle step: `claim`, `progress`, `complete` or `cancel`, by `ctx`
 * ({credentialId, agentName, principal, role}, presenting `grant` or null) at
 * `now`, on a task the caller reaches. Returns `{task}` (a new object; the
 * input is not touched) or `{error: {status, code, message}}`.
 */
function applyTaskAction(task, action, body, ctx, now, grant) {
  body = body || {};
  var t = JSON.parse(JSON.stringify(task));
  var id = t.id;
  switch (action) {
    case "claim": {
      if (t.status !== "submitted") {
        return refusal(409, "task_not_claimable", "Task " + id + " is " + t.status + ", not claimable.");
      }
      // An explicit principal is honoured ONLY when it names the caller's own
      // credential. Naming a different one is a claim-as-someone-else attempt.
      var requested = typeof body.agent === "string" && body.agent ? body.agent : null;
      if (requested && requested !== ctx.credentialId && requested !== ctx.agentName) {
        return refusal(403, "principal_mismatch",
          "Cannot claim task " + id + ' as "' + requested + '": the credential presented is ' + ctx.credentialId + ".",
          { requested: requested, actual: ctx.credentialId });
      }
      t.status = "working";
      t.claim = { credentialId: ctx.credentialId, principal: ctx.principal, claimedAt: now };
      break;
    }
    case "progress": {
      if (t.status === "canceled") return refusal(409, "task_canceled", "Task " + id + " was canceled.");
      if (t.status !== "working" && t.status !== "input-required") {
        return refusal(409, "task_not_claimable", "Task " + id + " is " + t.status + ".");
      }
      if (!runsTask(t, ctx, grant)) return notHeld(id);
      if (!t.progress) t.progress = { step: null, percent: 0 };
      if (typeof body.step === "string") t.progress.step = body.step;
      if (typeof body.percent === "number") t.progress.percent = body.percent;
      if (body.ask !== undefined && body.ask !== null) {
        t.ask = body.ask;
        t.status = "input-required";
      } else if (t.status === "input-required") {
        t.status = "working";
      }
      break;
    }
    case "complete": {
      if (t.status === "canceled") return refusal(409, "task_canceled", "Task " + id + " was canceled.");
      // A terminal write closes a live claim. A task nobody holds — never
      // claimed, or swept back to the queue under a run that went quiet — has no
      // claim to close, and a late report must not close work someone else may
      // now be doing.
      if (t.status !== "working" && t.status !== "input-required") {
        return refusal(409, "task_not_claimable", "Task " + id + " is " + t.status + ", not in progress.");
      }
      if (!runsTask(t, ctx, grant)) return notHeld(id);
      if (body.status === "completed") {
        t.status = "completed";
        t.result = body.result && typeof body.result === "object" ? body.result : {};
      } else if (body.status === "failed") {
        t.status = "failed";
        t.reason = typeof body.reason === "string" ? body.reason : "unspecified";
      } else {
        return refusal(400, "usage", 'complete requires status "completed" or "failed".');
      }
      break;
    }
    case "cancel": {
      // Terminal is terminal: relabelling finished work as canceled would
      // rewrite an outcome that already happened.
      if (TERMINAL.indexOf(t.status) !== -1) {
        return refusal(409, "task_not_claimable", "Task " + id + " already reached " + t.status + ".");
      }
      t.status = "canceled";
      break;
    }
    default:
      return refusal(404, "usage", 'Unknown task action "' + action + '".');
  }
  t.updatedAt = now;
  return { task: t };
}

/** Progress or completion from a caller that reaches the task but does not run it. */
function notHeld(id) {
  return refusal(403, "task_not_held", "Task " + id + " is held by another credential; only the run that holds it reports on it.");
}

/**
 * Return an abandoned claim to the queue. A `working` task with no update for
 * `timeoutMs` goes back to `submitted` so another run can take it, and fails as
 * `redelivery_exhausted` once it has been handed out `maxDeliveries` times —
 * never a silent drop. Returns the swept task (a new object), or null when this
 * one is not due.
 */
function sweepTask(task, nowMs, timeoutMs, maxDeliveries) {
  if (task.status !== "working") return null;
  var updated = Date.parse(task.updatedAt);
  if (!isNaN(updated) && nowMs - updated < timeoutMs) return null;
  var t = JSON.parse(JSON.stringify(task));
  if ((t.deliveries || 1) >= maxDeliveries) {
    t.status = "failed";
    t.reason = "redelivery_exhausted";
  } else {
    t.status = "submitted";
    t.claim = null;
    t.deliveries = (t.deliveries || 1) + 1;
  }
  t.updatedAt = new Date(nowMs).toISOString();
  return t;
}

/** Mark the named fields read-only, in place, and return the list. `names` is
 *  what the app declared for this entity (absent means none). */
function markReadOnly(fields, names) {
  if (!names || !names.length) return fields;
  for (var i = 0; i < fields.length; i++) if (names.indexOf(fields[i].name) !== -1) fields[i].readOnly = true;
  return fields;
}

/** Is this event type one the app declared? An app that declares none has not
 *  opted into the restriction (parity with adapter-core's `trigger`). */
function eventDeclared(declared, type) {
  if (!declared || declared.length === 0) return true;
  return declaredEvent(declared, type) !== null;
}

/** An event type's declaration, or null. */
function declaredEvent(declared, type) {
  for (var i = 0; declared && i < declared.length; i++) if (declared[i] && declared[i].type === type) return declared[i];
  return null;
}

var HOUR_MS = 60 * 60 * 1000;

/** Whether an event's declaration limits how often it is emitted. */
function eventLimited(event) {
  return !!event && (event.cooldownSeconds > 0 || event.perHour > 0);
}

/**
 * Why a declared event may not be emitted with this payload now, as a refusal
 * (`{ status, code, message, extra }`), or null. An app may declare on it:
 *
 *   payload          its fields, as an operation declares its `params`
 *   cooldownSeconds  the least time between two of this type
 *   perHour          the most of this type in any hour
 *
 * The limits are for an event that people or an agent can set off: what an
 * agent does about it often writes the data that would set it off again.
 * `recent` is when this type was emitted in the past hour, in ms, newest first.
 */
function eventRefusal(event, payload, recent, nowMs) {
  if (event.payload !== undefined) {
    var found = validateArgs(event.payload, payload);
    if (found.length > 0) {
      return {
        status: 400, code: found[0].code,
        message: 'Event "' + event.type + '": ' + describeViolation(found[0], new Date(nowMs).toISOString()),
        extra: { event: event.type, violations: found },
      };
    }
  }
  var free = nowMs;
  if (event.cooldownSeconds > 0 && recent.length > 0) free = Math.max(free, recent[0] + event.cooldownSeconds * 1000);
  if (event.perHour > 0 && recent.length >= event.perHour) free = Math.max(free, recent[event.perHour - 1] + HOUR_MS);
  if (free <= nowMs) return null;
  var wait = Math.ceil((free - nowMs) / 1000);
  return {
    status: 429, code: "rate_limited",
    message: '"' + event.type + '" was asked for too often. Try again in ' + wait + " s.",
    extra: { event: event.type, retryAfterSeconds: wait },
  };
}

/** Whether `path` is one of these routes, written as the router takes them:
 *  `{name}` is one segment, `{name...}` at the end is the rest. */
function routeListed(routes, path) {
  var at = path.split("/");
  for (var i = 0; routes && i < routes.length; i++) {
    var want = String(routes[i]).split("/");
    var fits = true;
    for (var j = 0; fits && j < want.length; j++) {
      if (/^\{\w+\.\.\.\}$/.test(want[j]) && j === want.length - 1) return at.length > j && at[j] !== "";
      if (j >= at.length) fits = false;
      else if (/^\{\w+\}$/.test(want[j])) fits = at[j] !== "";
      else fits = want[j] === at[j];
    }
    if (fits && want.length === at.length) return true;
  }
  return false;
}

/* ---------------- principals, credentials, accounts (spec/v0_2/auth.md) ----------------
 * Parity oracle: adapters/adapter-core/src/{auth,accounts,credentials,device,server}.ts.
 * The decisions are made here so the gate's self-test can hold them; secrets,
 * hashing and storage need the runtime and live in `_a2app_impl.js`. */

var AUTH = {
  /** The app's administrator: the admin credential, and the only principal of
   *  an `authMode: none` app. */
  OWNER: "owner",
  ACCOUNT_URL: "/_a2app/account",
  SESSION_TTL_MS: 14 * 24 * 60 * 60 * 1000,
  INVITE_TTL_MS: 7 * 24 * 60 * 60 * 1000,
  SIGN_IN_FAILURES: 10,
  SIGN_IN_WINDOW_MS: 15 * 60 * 1000,
  LOGIN_MAX: 254,
  NAME_MAX: 100,
  PASSWORD_MIN: 10,
  PASSWORD_MAX: 256,
  DEFAULT_EXPIRES_SECONDS: 30 * 24 * 60 * 60,
  MIN_EXPIRES_SECONDS: 60,
  MAX_EXPIRES_SECONDS: 365 * 24 * 60 * 60,
  /** A task credential's lifetime (spec §6.2); its task ending kills it sooner. */
  TASK_CREDENTIAL_SECONDS: 60 * 60,
  /** How long a revoked or expired credential is remembered (spec §2.1). */
  GRANT_RETENTION_MS: 30 * 24 * 60 * 60 * 1000,
  /** `lastUsedAt` is written at most this often. */
  LAST_USED_RESOLUTION_MS: 60000,
  DEVICE_CODE_TTL_SECONDS: 600,
  DEVICE_POLL_INTERVAL_SECONDS: 5,
  DEVICE_SLOW_DOWN_STEP_SECONDS: 5,
  /** Wrong confirmation codes a device request survives before it is void. */
  DEVICE_CONFIRM_ATTEMPTS: 5,
  /** Where an agent on the person's computer waits for the confirmation. */
  DEVICE_LOOPBACK_CALLBACK: "/a2app/callback",
  DEVICE_LOOPBACK_PORT_MIN: 1024,
  DEVICE_LOOPBACK_PORT_MAX: 65535,
};

/** A 256-bit secret is 43 base64url characters: 42 that carry 6 bits each and
 *  a last one that carries the remaining 4, so it is one of these 16. Drawing
 *  each character uniformly from its alphabet gives exactly the strings that
 *  base64url-encode 32 random bytes (the runtime has no raw random bytes). */
var SECRET_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
var SECRET_LAST_ALPHABET = "AEIMQUYcgkosw048";

/** Consonants only (RFC 8628 §6.1): no vowels, so no words; no look-alikes. */
var USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

/** Eight letters from USER_CODE_ALPHABET, shown as `XXXX-XXXX`. */
function formatUserCode(letters) {
  return letters.slice(0, 4) + "-" + letters.slice(4);
}

/** A user code as typed: case and the dash do not matter. "" when it is not one. */
function normalizeUserCode(input) {
  var letters = "";
  var upper = String(input).toUpperCase();
  for (var i = 0; i < upper.length; i++) if (USER_CODE_ALPHABET.indexOf(upper.charAt(i)) !== -1) letters += upper.charAt(i);
  return letters.length === 8 ? formatUserCode(letters) : "";
}

/** A login as stored and compared: trimmed, lower-cased. */
function normalizeLogin(login) {
  return String(login).trim().toLowerCase();
}

/** `Cookie` header → name/value pairs (the first occurrence of a name wins). */
function parseCookies(header) {
  var out = {};
  var parts = String(header || "").split(";");
  for (var i = 0; i < parts.length; i++) {
    var eq = parts[i].indexOf("=");
    if (eq <= 0) continue;
    var name = parts[i].slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    try {
      out[name] = decodeURIComponent(parts[i].slice(eq + 1).trim());
    } catch (_e) {
      /* not a value this app wrote */
    }
  }
  return out;
}

/**
 * A `Set-Cookie` value for the session cookie. `maxAgeSeconds: 0` clears it.
 *
 * Over https the cookie is `SameSite=None; Secure; Partitioned`: a browser then
 * keeps it for the app inside a harness page that embeds it (a partitioned
 * cookie lives only under that page), where a `Lax` cookie is never sent. Every
 * signed-in change still needs the app's own Origin. Over plain http it is `Lax`.
 */
function sessionCookie(name, value, opts) {
  var site = opts.secure ? ["SameSite=None", "Secure", "Partitioned"] : ["SameSite=Lax"];
  return [name + "=" + encodeURIComponent(value), "Path=/", "HttpOnly"].concat(site, ["Max-Age=" + opts.maxAgeSeconds]).join("; ");
}

/** Who may embed the app when its owner says nothing: itself, and the agent
 *  harness pages on the viewer's own machine. */
var DEFAULT_FRAME_ANCESTORS = ["http://127.0.0.1:*", "http://localhost:*"];
var EMBEDDER = /^https?:\/\/(\*\.)?[A-Za-z0-9.-]+(:(\d{1,5}|\*))?$/;

/**
 * The CSP `frame-ancestors` source list for A2APP_FRAME_ANCESTORS: unset, the
 * defaults; `none`, the app alone; otherwise its space- or comma-separated
 * origins. Throws on an entry that is not an origin (pb-serve.mjs refuses to
 * start on it), so a typo never silently changes who can embed the app.
 */
function frameAncestorsOf(raw) {
  var value = String(raw === undefined || raw === null ? "" : raw).trim();
  if (value === "") return ["'self'"].concat(DEFAULT_FRAME_ANCESTORS).join(" ");
  if (value === "none") return "'self'";
  var origins = value.split(/[\s,]+/).filter(function (o) { return o !== ""; });
  var bad = origins.filter(function (o) { return !EMBEDDER.test(o); });
  if (bad.length > 0) {
    throw new Error(
      'A2APP_FRAME_ANCESTORS takes http(s) origins (like https://portal.example.com or http://127.0.0.1:*), or "none"; not ' + bad.join(", ") + ".",
    );
  }
  return ["'self'"].concat(origins).join(" ");
}

/** Every scope an app declares — what `*` means: read and write on each
 *  entity, and each declared operation. */
function declaredScopes(entityNames, operationNames) {
  var out = [];
  for (var i = 0; i < entityNames.length; i++) out.push("data:" + entityNames[i] + ":read", "data:" + entityNames[i] + ":write");
  for (var j = 0; j < operationNames.length; j++) out.push("op:" + operationNames[j]);
  return out;
}

/** A scope list with `*` expanded to everything declared. */
function expandScopes(scopes, declared) {
  return scopes.indexOf("*") !== -1 ? declared.slice() : scopes.slice();
}

/** The scopes in both lists, sorted (spec §3: grant ∩ what its person may do). */
function intersectScopes(a, b) {
  var out = [];
  for (var i = 0; i < a.length; i++) if (b.indexOf(a[i]) !== -1 && out.indexOf(a[i]) === -1) out.push(a[i]);
  return out.sort();
}

/** The optional agent name a caller gave a credential, checked. */
function parseAgentName(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim() === "" || value.length > 100) return { problem: "agentName is 1–100 characters." };
  return value.trim();
}

/**
 * The scopes and lifetime a caller asked for, checked; or the reason they
 * cannot be granted. `scopes` defaults to `*`; every entry must be `*` or a
 * scope the app declares.
 */
function parseGrantRequest(body, declared) {
  var scopes = body.scopes === undefined || body.scopes === null ? ["*"] : body.scopes;
  var i;
  var allStrings = Array.isArray(scopes) && scopes.length > 0;
  for (i = 0; allStrings && i < scopes.length; i++) if (typeof scopes[i] !== "string") allStrings = false;
  if (!allStrings) return { problem: 'scopes is a non-empty list of scope names (or ["*"]).' };
  var unknown = [];
  for (i = 0; i < scopes.length; i++) if (scopes[i] !== "*" && declared.indexOf(scopes[i]) === -1) unknown.push(scopes[i]);
  if (unknown.length > 0) return { problem: "Not scopes this app declares: " + unknown.join(", ") + "." };
  var expiresIn = body.expiresIn === undefined || body.expiresIn === null ? AUTH.DEFAULT_EXPIRES_SECONDS : body.expiresIn;
  if (typeof expiresIn !== "number" || Math.floor(expiresIn) !== expiresIn || expiresIn < AUTH.MIN_EXPIRES_SECONDS || expiresIn > AUTH.MAX_EXPIRES_SECONDS) {
    return { problem: "expiresIn is a whole number of seconds from " + AUTH.MIN_EXPIRES_SECONDS + " to " + AUTH.MAX_EXPIRES_SECONDS + " (365 days)." };
  }
  var unique = [];
  for (i = 0; i < scopes.length; i++) if (unique.indexOf(scopes[i]) === -1) unique.push(scopes[i]);
  return { scopes: unique, expiresInSeconds: expiresIn };
}

/** What a device approval adds to what the agent asked for (spec §7: approval
 *  may only narrow). Empty when `approved` is within `asked`. */
function widerThanAsked(asked, approved) {
  if (asked.indexOf("*") !== -1) return [];
  var wider = [];
  for (var i = 0; i < approved.length; i++) if (approved[i] === "*" || asked.indexOf(approved[i]) === -1) wider.push(approved[i]);
  return wider;
}

/** A credential as listed: never its token or the token's hash. */
function credentialWire(g, principalName) {
  return {
    credentialId: g.credentialId,
    principal: g.principal,
    principalName: principalName,
    agentName: g.agentName,
    scopes: g.scopes,
    createdAt: g.createdAt,
    expiresAt: g.expiresAt,
    lastUsedAt: g.lastUsedAt,
    task: g.task,
  };
}

function taskOver(task) {
  return !task || TERMINAL.indexOf(task.status) !== -1;
}

/** Why a presented credential cannot be used, in the order spec §9 gives
 *  (revoked — or its task is over — then expired), or null when it can. The
 *  principal check comes after, and needs the principal's current state.
 *  `task` is the grant's task (null when it has none, or it is gone). */
function grantRefusal(grant, task, nowMs) {
  if (grant.revokedAt !== null || (grant.task !== null && taskOver(task))) return "credential_revoked";
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= nowMs) return "token_expired";
  return null;
}

/** Still able to make a request, for listing: not the admin credential, not
 *  revoked, not expired, its task not over. */
function grantLive(grant, task, nowMs) {
  return !grant.admin && grantRefusal(grant, task, nowMs) === null;
}

/** Whether a revoked or expired credential has been remembered long enough. */
function grantPrunable(grant, nowMs) {
  var ended = grant.revokedAt || (grant.expiresAt && Date.parse(grant.expiresAt) <= nowMs ? grant.expiresAt : null);
  return !!ended && nowMs - Date.parse(ended) > AUTH.GRANT_RETENTION_MS;
}

/** Whether this use should be written as `lastUsedAt`. */
function lastUsedDue(grant, nowMs) {
  return grant.lastUsedAt === null || nowMs - Date.parse(grant.lastUsedAt) >= AUTH.LAST_USED_RESOLUTION_MS;
}

/** The reason `body` is not a valid new account, or null. */
function accountProblem(body) {
  var name = body.name;
  var login = body.login;
  var password = body.password;
  if (typeof name !== "string" || name.trim() === "" || name.trim().length > AUTH.NAME_MAX) {
    return "name must be 1–" + AUTH.NAME_MAX + " characters.";
  }
  if (typeof login !== "string" || normalizeLogin(login) === "" || normalizeLogin(login).length > AUTH.LOGIN_MAX) {
    return "login must be 1–" + AUTH.LOGIN_MAX + " characters.";
  }
  if (typeof password !== "string" || password.length < AUTH.PASSWORD_MIN || password.length > AUTH.PASSWORD_MAX) {
    return "password must be " + AUTH.PASSWORD_MIN + "–" + AUTH.PASSWORD_MAX + " characters.";
  }
  return null;
}

/** Whether changing `account` to `next` removes the last active owner. */
function losesLastOwner(account, next, activeOwners) {
  var losesOwner = account.role === "owner" && account.active && (next.role !== "owner" || !next.active);
  return losesOwner && activeOwners === 1;
}

/* Sign-in failures per login in a fixed window. The window is a value the
 * adapter keeps in PocketBase's app store ({count, start}), shared by every
 * hook runtime; these decide what it means. */

/** Seconds until a login may try again, or 0 when it may now (and whether the
 *  window has lapsed, so the caller can drop it). */
function signInRetryAfter(window, nowMs) {
  if (!window) return { wait: 0, lapsed: false };
  var elapsed = nowMs - window.start;
  if (elapsed >= AUTH.SIGN_IN_WINDOW_MS) return { wait: 0, lapsed: true };
  return { wait: window.count >= AUTH.SIGN_IN_FAILURES ? Math.ceil((AUTH.SIGN_IN_WINDOW_MS - elapsed) / 1000) : 0, lapsed: false };
}

/** The window after one more failure. */
function signInFailed(window, nowMs) {
  if (!window || nowMs - window.start >= AUTH.SIGN_IN_WINDOW_MS) return { count: 1, start: nowMs };
  return { count: window.count + 1, start: window.start };
}

/** The 127.0.0.1 port a device sign-in's agent waits on (spec §7, RFC 8252):
 *  the port, null when none was given, or `{ problem }`. */
function parseLoopbackPort(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || Math.floor(value) !== value || value < AUTH.DEVICE_LOOPBACK_PORT_MIN || value > AUTH.DEVICE_LOOPBACK_PORT_MAX) {
    return { problem: "loopbackPort is the port, " + AUTH.DEVICE_LOOPBACK_PORT_MIN + " to " + AUTH.DEVICE_LOOPBACK_PORT_MAX + ", where the agent waits on 127.0.0.1." };
  }
  return value;
}

/** Where an approval sends the browser back to an agent waiting on the
 *  person's own computer, with the confirmation code; null when the agent is
 *  elsewhere (it gave no port), and the person passes the code on themselves. */
function loopbackRedirect(port, confirmation) {
  if (typeof port !== "number") return null;
  return "http://127.0.0.1:" + port + AUTH.DEVICE_LOOPBACK_CALLBACK + "?confirmation=" + encodeURIComponent(confirmation);
}

/**
 * One poll of `auth/token` against a device row (spec §7), at `nowMs`:
 * `{ outcome, row }` where outcome is `expired` | `denied` |
 * `confirmation_required` | `confirmation_invalid` | `void` | `issue` |
 * `slow_down` | `pending`, and `row` is what to store back (null: delete it).
 *
 * Approval alone hands nothing over: an approved request issues only to a poll
 * presenting its confirmation code. `presented` is the SHA-256 of the code as
 * normalized, or null when the poll gave none. Such polls are answered at once,
 * whatever the interval; wrong guesses are bounded by DEVICE_CONFIRM_ATTEMPTS
 * instead. The approved row is consumed before its credential is issued:
 * single use.
 */
function pollDevice(row, nowMs, presented) {
  if (!row || Date.parse(row.expiresAt) <= nowMs) return { outcome: "expired", row: null };
  if (row.status === "denied") return { outcome: "denied", row: null };
  var next = JSON.parse(JSON.stringify(row));
  if (row.status === "approved" && row.approvedBy !== null && row.approvedScopes !== null && typeof row.confirmationHash === "string") {
    if (presented === null || presented === undefined) return { outcome: "confirmation_required", row: next };
    if (presented !== row.confirmationHash) {
      next.confirmAttempts = row.confirmAttempts + 1;
      if (next.confirmAttempts >= AUTH.DEVICE_CONFIRM_ATTEMPTS) return { outcome: "void", row: null };
      return { outcome: "confirmation_invalid", row: next };
    }
    return { outcome: "issue", row: null };
  }
  next.lastPolledAt = nowMs;
  if (row.lastPolledAt !== null && nowMs - row.lastPolledAt < row.interval * 1000) {
    next.interval = row.interval + AUTH.DEVICE_SLOW_DOWN_STEP_SECONDS;
    return { outcome: "slow_down", row: next };
  }
  return { outcome: "pending", row: next };
}

/** What a capability's agent may do (spec §6.2): its declared scopes, else `*`. */
function capabilityScopes(capabilities, capability) {
  var c = capabilities && Object.prototype.hasOwnProperty.call(capabilities, capability) ? capabilities[capability] : null;
  return c && Array.isArray(c.scopes) ? c.scopes : ["*"];
}

/** Capabilities that need scopes the app does not declare: a credential
 *  holding them could never use them, so the app part is refused. */
function capabilityProblems(capabilities, declared) {
  var problems = [];
  var names = Object.keys(capabilities || {});
  for (var i = 0; i < names.length; i++) {
    var scopes = (capabilities[names[i]] && capabilities[names[i]].scopes) || [];
    var unknown = [];
    for (var j = 0; j < scopes.length; j++) if (scopes[j] !== "*" && declared.indexOf(scopes[j]) === -1) unknown.push(scopes[j]);
    if (unknown.length > 0) problems.push('capability "' + names[i] + '" needs scopes this app does not declare: ' + unknown.join(", "));
  }
  return problems;
}

/** `ownedBy` declarations that do not name a string field of their entity.
 *  `entities` is { name: { fields } } as the adapter maps them. */
function ownedByProblems(entities, ownedBy) {
  var problems = [];
  var names = Object.keys(ownedBy || {});
  for (var i = 0; i < names.length; i++) {
    var field = ownedBy[names[i]];
    var def = Object.prototype.hasOwnProperty.call(entities, names[i]) ? entities[names[i]] : null;
    var found = null;
    for (var j = 0; def && j < def.fields.length; j++) if (def.fields[j].name === field) found = def.fields[j];
    if (!found) problems.push('entity "' + names[i] + '" is ownedBy "' + field + '", which is not one of its fields');
    else if (found.type !== "string") problems.push('entity "' + names[i] + '" is ownedBy "' + field + '", which must be a string field');
  }
  return problems;
}

module.exports = { RULES_VERSION: RULES_VERSION, validate: validate, looksLikeDate: looksLikeDate, isDayKey: isDayKey, labelField: labelField, schemaVersion: schemaVersion, describeViolation: describeViolation, describeIncomplete: describeIncomplete, evaluatePredicate: evaluatePredicate, explainPredicate: explainPredicate, referencingFields: referencingFields, validateArgs: validateArgs, recordKeyScope: recordKeyScope, canonicalize: canonicalize, callText: callText, APPROVAL_PENDING_MS: APPROVAL_PENDING_MS, APPROVAL_KEPT_MS: APPROVAL_KEPT_MS, newApproval: newApproval, approvalGone: approvalGone, openApproval: openApproval, approvalWire: approvalWire, approvalMessage: approvalMessage, callsOf: callsOf, guardCalls: guardCalls, plainJson: plainJson, previewArgs: previewArgs, fitPreview: fitPreview, previewProblems: previewProblems, transportsProblem: transportsProblem, transportsOf: transportsOf, appPartProblems: appPartProblems, DESCRIBE_BUDGET_CHARS: DESCRIBE_BUDGET_CHARS, MANUAL_PATH: MANUAL_PATH, MANUAL_BUDGET_CHARS: MANUAL_BUDGET_CHARS, signatureOf: signatureOf, notInGrant: notInGrant, levelSize: levelSize, moduleLevel: moduleLevel, operationLevel: operationLevel, manualLevel: manualLevel, occurrenceText: occurrenceText, QUEUE: QUEUE, TERMINAL: TERMINAL, OPEN_TASK: OPEN_TASK, newTask: newTask, taskWire: taskWire, reachesTask: reachesTask, runsTask: runsTask, applyTaskAction: applyTaskAction, sweepTask: sweepTask, eventDeclared: eventDeclared, declaredEvent: declaredEvent, eventLimited: eventLimited, eventRefusal: eventRefusal, routeListed: routeListed, markReadOnly: markReadOnly, AUTH: AUTH, SECRET_ALPHABET: SECRET_ALPHABET, SECRET_LAST_ALPHABET: SECRET_LAST_ALPHABET, USER_CODE_ALPHABET: USER_CODE_ALPHABET, formatUserCode: formatUserCode, normalizeUserCode: normalizeUserCode, normalizeLogin: normalizeLogin, parseCookies: parseCookies, sessionCookie: sessionCookie, frameAncestorsOf: frameAncestorsOf, declaredScopes: declaredScopes, expandScopes: expandScopes, intersectScopes: intersectScopes, parseAgentName: parseAgentName, parseGrantRequest: parseGrantRequest, widerThanAsked: widerThanAsked, credentialWire: credentialWire, grantRefusal: grantRefusal, grantLive: grantLive, grantPrunable: grantPrunable, lastUsedDue: lastUsedDue, accountProblem: accountProblem, losesLastOwner: losesLastOwner, signInRetryAfter: signInRetryAfter, signInFailed: signInFailed, parseLoopbackPort: parseLoopbackPort, loopbackRedirect: loopbackRedirect, pollDevice: pollDevice, capabilityScopes: capabilityScopes, capabilityProblems: capabilityProblems, ownedByProblems: ownedByProblems };

/* -------- gate self-test: `node _a2app_rules.js --selftest` -------- */
if (typeof process !== "undefined" && process.argv && process.argv.indexOf("--selftest") !== -1) {
  var fields = [
    { name: "title", type: "string", required: true, max: 200 },
    { name: "status", type: "enum", values: ["todo", "done"] },
    { name: "due", type: "string", max: 10, dayKey: true },
    { name: "created", type: "datetime", readOnly: true },
  ];
  var vs = validate(fields, { title: "x", status: "nope", bogus: 1, due: "tomorrow", created: "2020" }, {});
  var codes = vs.map(function (v) { return v.code; }).sort();
  var expect = ["invalid_daykey", "invalid_enum", "read_only_field", "unknown_field"];
  var failures = [];
  if (JSON.stringify(codes) !== JSON.stringify(expect)) failures.push("guard codes: " + JSON.stringify(codes));
  if (validate(fields, { title: "ok", status: "done", due: "2026-07-30" }, {}).length !== 0) failures.push("a good body was rejected");
  if (labelField(fields) !== "title") failures.push("label field: " + labelField(fields));

  // Predicate parity: availability AND the stated reason are both contractual,
  // so a blocked operation says the same thing on every stack.
  var rec = { id: "t1", title: "Ship it", status: "todo" };
  if (evaluatePredicate({ field: "status", ne: "done" }, rec, fields) !== true) failures.push("ne should hold");
  if (evaluatePredicate({ field: "status", eq: "done" }, rec, fields) !== false) failures.push("eq should fail");
  var why = explainPredicate({ field: "status", eq: "done" }, rec, fields);
  if (why !== 'status is "todo", not "done"') failures.push("eq explanation: " + why);
  var whyIn = explainPredicate({ field: "status", "in": ["done"] }, rec, fields);
  if (whyIn !== 'status is "todo", not "done"') failures.push("in explanation: " + whyIn);
  if (evaluatePredicate({ field: "done", eq: true }, { id: "x", done: "true" }, [{ name: "done", type: "boolean" }]) !== true) {
    failures.push("boolean must compare by declared type, not storage shape");
  }
  if (evaluatePredicate({ field: "status" }, rec, fields) !== false) failures.push("unknown predicate form must refuse");

  // Fingerprint must move with anything describe publishes.
  var base = {}; base.tasks = { fields: fields, module: "planning" };
  var moved = {}; moved.tasks = { fields: fields, module: "other" };
  if (schemaVersion(base) === schemaVersion(moved)) failures.push("fingerprint ignores an entity's module");
  if (schemaVersion(base, [{ name: "op", params: {} }]) === schemaVersion(base, [{ name: "op", params: { x: { type: "string" } } }])) {
    failures.push("fingerprint ignores operation params");
  }

  // Referential deletes: which fields would be left dangling. The hook that
  // uses this cannot run outside PocketBase; the decision it makes can.
  var model = {
    clients: { fields: [{ name: "name", type: "string" }] },
    invoices: {
      fields: [
        { name: "client", type: "ref", entity: "clients" },
        { name: "projects", type: "list<ref>", entity: "projects" },
      ],
    },
  };
  var blocking = referencingFields(model, "clients");
  if (blocking.length !== 1 || blocking[0].entity !== "invoices" || blocking[0].field !== "client") {
    failures.push("referencingFields misses a ref pointing at the target");
  }
  if (blocking.length && blocking[0].list !== false) failures.push("a scalar ref reported as a list");
  var listed = referencingFields(model, "projects");
  if (listed.length !== 1 || listed[0].list !== true) failures.push("referencingFields misses a list<ref>");
  if (referencingFields(model, "nobody").length !== 0) failures.push("referencingFields invents a blocker");
  var opted = {
    invoices: { fields: [{ name: "client", type: "ref", entity: "clients", onDelete: "ignore" }] },
  };
  if (referencingFields(opted, "clients").length !== 0) failures.push('onDelete "ignore" must not block');

  // Operation arguments are guarded like a write, and required means required.
  var params = { task: { type: "ref", entity: "tasks", required: true } };
  var argCodes = function (args) { return validateArgs(params, args).map(function (v) { return v.code + ":" + v.field; }).join(","); };
  if (argCodes({ task: "t1" }) !== "") failures.push("good operation args were rejected: " + argCodes({ task: "t1" }));
  if (argCodes({}) !== "missing_required:task") failures.push("an absent required arg: " + argCodes({}));
  if (argCodes({ task: "" }) !== "missing_required:task") failures.push("a blank required arg: " + argCodes({ task: "" }));
  if (argCodes({ task: "t1", bogus: 1 }) !== "unknown_field:bogus") failures.push("an undeclared arg: " + argCodes({ task: "t1", bogus: 1 }));
  if (validateArgs({}, { x: 1 }).length !== 1) failures.push("an op with no params must refuse an arg");

  var scopes = [recordKeyScope("POST", "tasks", undefined), recordKeyScope("PATCH", "tasks", "t1"), recordKeyScope("PATCH", "tasks", undefined), recordKeyScope("POST", "tasks", "t1"), recordKeyScope("DELETE", "tasks", "t1")];
  if (JSON.stringify(scopes) !== '["tasks","tasks#t1",null,null,null]') failures.push("a record key's scope: " + JSON.stringify(scopes));

  // Canonical JSON and the fingerprint hashed from it must match adapter-core
  // byte for byte, or "this exact call" means something else on each stack.
  // Expected values computed with adapters/adapter-core/src/canon.ts.
  var canon = canonicalize({ b: [1, 'x\n"', null, true], a: { z: 1.5, y: "é" } });
  if (canon !== '{"a":{"y":"é","z":1.5},"b":[1,"x\\n\\"",null,true]}') failures.push("canonical JSON: " + canon);
  var sha = function (text) { return require("crypto").createHash("sha256").update(text, "utf8").digest("hex"); };
  if (sha(callText("clear-done", {})) !== "7d745c845ebc004f343ea667d5b6e711ae3a8b842858cb0e79e4d3026519c00c") {
    failures.push("a call's fingerprint differs from adapter-core (no args)");
  }
  if (sha(callText("complete-task", { task: "abc123" })) !== "8e779421bc9b0823c1c9e8f86228561e8091531fa830e5950985a7964f1fe223") {
    failures.push("a call's fingerprint differs from adapter-core (with args)");
  }
  if (callText("clear-done", undefined) !== callText("clear-done", {})) failures.push("no arguments are empty arguments");

  // Approvals: a request, how it is found, when it goes, and what is said.
  var asker = { credentialId: "cred_1", agentName: "helper", principal: "owner", role: "owner" };
  var t0ms = Date.parse("2026-12-13T10:00:00.000Z");
  var asked0 = newApproval({ id: "apr_1", operation: "wipe", args: { why: "x" }, call: "c1", ctx: asker, preview: null }, t0ms);
  if (asked0.status !== "pending" || asked0.expiresAt !== "2026-12-14T10:00:00.000Z" || asked0.collected !== false || asked0.decidedAt !== null) failures.push("a new request waits a day for a person: " + JSON.stringify(asked0));
  var url = "http://127.0.0.1:1/_a2app/account#approval=apr_1";
  var wire0 = approvalWire(asked0, url);
  if (JSON.stringify(Object.keys(wire0)) !== '["id","status","url","operation","args","agentName","principal","createdAt","expiresAt"]') failures.push("a pending request on the wire: " + JSON.stringify(wire0));
  if ("approvalKey" in wire0 || "call" in wire0 || "credentialId" in wire0) failures.push("the wire carries no key, fingerprint or credential");
  var done0 = Object.assign({}, asked0, { status: "done", result: { wiped: true }, decidedAt: "2026-12-13T10:05:00.000Z", decidedBy: "Owner" });
  var doneWire = approvalWire(done0, url);
  if (doneWire.result.wiped !== true || doneWire.decidedBy !== "Owner" || doneWire.decidedAt !== done0.decidedAt) failures.push("a done request carries its result and who decided it");
  if ("result" in approvalWire(Object.assign({}, done0, { status: "declined", result: undefined }), url)) failures.push("only a done request carries a result");
  var failedWire = approvalWire(Object.assign({}, done0, { status: "failed", error: { status: 500, code: "operation_failed", message: "no" } }), url);
  if (failedWire.error.code !== "operation_failed" || "result" in failedWire) failures.push("a failed request carries its error");
  var msg = approvalMessage("wipe", url);
  if (msg !== "\"wipe\" needs a person's approval before it runs. Send the person this link to approve it: " + url + " Once they approve, it runs: make the same call again to get its result.") failures.push("the 428 message: " + msg);
  var rowsA = [asked0, newApproval({ id: "apr_2", operation: "wipe", args: {}, call: "c2", ctx: asker, preview: null }, t0ms)];
  if ((openApproval(rowsA, asker, "c1") || {}).id !== "apr_1" || (openApproval(rowsA, asker, "c2") || {}).id !== "apr_2") failures.push("a request is found by its call");
  if (openApproval(rowsA, Object.assign({}, asker, { credentialId: "cred_2" }), "c1") !== null || openApproval(rowsA, Object.assign({}, asker, { principal: "usr_1" }), "c1") !== null) failures.push("a request is its caller's alone");
  if (openApproval([Object.assign({}, done0, { collected: true })], asker, "c1") !== null) failures.push("a collected request is not found again");
  if (approvalGone(asked0, t0ms + 1000) || !approvalGone(asked0, Date.parse(asked0.expiresAt))) failures.push("a pending request goes when it expires");
  if (approvalGone(done0, t0ms + 1000) || !approvalGone(done0, Date.parse(done0.decidedAt) + APPROVAL_KEPT_MS) || !approvalGone(Object.assign({}, done0, { collected: true }), t0ms)) {
    failures.push("a decided request is kept a day, until the agent collects it");
  }

  // Many in one call.
  var stampParams = { note: { type: "string", required: true } };
  var made1 = callsOf(stampParams, { note: "a" });
  if (made1.batch !== false || made1.calls.length !== 1) failures.push("a call without items is one call");
  var made2 = callsOf(stampParams, { items: [{ note: "a" }, { note: "b", tag: "y" }], tag: "x" });
  if (made2.batch !== true || JSON.stringify(made2.calls) !== '[{"tag":"x","note":"a"},{"tag":"y","note":"b"}]') failures.push("items run once each, over the other arguments: " + JSON.stringify(made2.calls));
  if (callsOf({ items: { type: "json" } }, { items: [1] }).batch !== false) failures.push("an operation that declares items takes them as its own");
  [[], "two", [1], [null], [[]]].forEach(function (bad) {
    var r = callsOf(stampParams, { items: bad }).refusal;
    if (!r || r.status !== 400 || r.extra.field !== "items") failures.push("items that are not a list of objects are refused: " + JSON.stringify(bad));
  });
  var unchecked = guardCalls(stampParams, [{ note: "a" }, {}], true, "now");
  if (!unchecked || unchecked.code !== "missing_required" || unchecked.item !== 1 || unchecked.message.indexOf("Item 1: ") !== 0 || unchecked.violations[0].item !== 1) failures.push("every item is checked, and the first violation names its item: " + JSON.stringify(unchecked));
  if (guardCalls(stampParams, [{ note: "a" }, { note: "b" }], true, "now") !== null) failures.push("good items pass");
  var single = guardCalls(stampParams, [{}], false, "now");
  if (!single || "item" in single || single.message.indexOf("Item") === 0) failures.push("one call names no item");

  // What an agent reads before it acts (adapter-core describe-surface.test.mjs).
  var deskOps = [
    { name: "tidy", description: "Tidy the desk.", destructive: false, module: "desk", params: { mode: { type: "enum", values: ["quick", "deep"], required: true, description: "How hard to tidy." }, note: { type: "ref", entity: "notes", description: "Only this note." } } },
    { name: "file", description: "File a note away.", destructive: false, module: "desk", params: { label: { type: "string" } } },
  ];
  var archive = { name: "archive", description: "Archive a note.", destructive: true, module: "desk", entity: "notes", params: { note: { type: "ref", entity: "notes", required: true } } };
  var everyOp = function () { return true; };
  var onlyTidy = function (o) { return o.name === "tidy"; };
  var desk = moduleLevel({ name: "desk", summary: "notes" }, [{ name: "notes" }], deskOps, everyOp, false);
  if (desk.operations[0].signature !== "--mode <quick|deep> [--note <ref:notes>]") failures.push("a module shows each operation as the line that calls it: " + desk.operations[0].signature);
  if (desk.operations[1].signature !== "[--label <string>]") failures.push("an optional parameter is bracketed");
  if (signatureOf({}) !== "" || signatureOf({ tags: { type: "list<ref>", entity: "tags" } }) !== "[--tags <list<ref>:tags>]") failures.push("signatures: none, and a list of refs");
  if (JSON.stringify(desk.next) !== '["describe/desk/{entity}","describe/desk/{operation}"]') failures.push("a module moves to an entity and to one operation in full: " + JSON.stringify(desk.next));
  if (JSON.stringify(Object.keys(desk.operations[0])) !== '["name","summary","destructive","signature"]') failures.push("a module's operation row: " + JSON.stringify(desk.operations[0]));
  var narrowDesk = moduleLevel({ name: "desk" }, [{ name: "notes" }], deskOps, onlyTidy, false);
  if (narrowDesk.operations[1].blocked !== "not in your grant (op:file): ask the person for it" || "blocked" in narrowDesk.operations[0]) failures.push("an operation outside the grant stays, with the reason");
  var namesOnly = moduleLevel({ name: "desk" }, [{ name: "notes" }], deskOps, everyOp, true);
  if (JSON.stringify(namesOnly.operations) !== '[{"name":"tidy","destructive":false},{"name":"file","destructive":false}]' || JSON.stringify(namesOnly.entities) !== '[{"name":"notes"}]') failures.push("?all=true is names only");
  if (JSON.stringify(moduleLevel({ name: "empty" }, [], [], everyOp, false).next) !== "[]") failures.push("a module with nothing in it names no move");
  var wide = [];
  for (var wi = 0; wi < 80; wi++) wide.push({ name: "operation-number-" + wi, description: "What operation number " + wi + " does, said at some length to fill the screen.", destructive: false, params: { thing: { type: "string" } } });
  var cut = moduleLevel({ name: "big" }, [{ name: "a" }, { name: "b" }], wide, everyOp, false);
  if (levelSize(cut) > DESCRIBE_BUDGET_CHARS || !(cut.truncated > 0) || cut.operations.length + cut.truncated !== 80 || cut.entities.length !== 2 || cut.next[cut.next.length - 1] !== "describe/big?all=true") failures.push("a wide module drops trailing operations, saying how many");
  if ("summary" in cut.operations[0]) failures.push("…after its summaries");
  var summariesOnly = moduleLevel({ name: "mid" }, [], wide.slice(0, 40), everyOp, false);
  if (summariesOnly.truncated !== undefined || "summary" in summariesOnly.operations[0] || summariesOnly.operations.length !== 40) failures.push("a module sheds summaries before operations");
  var opLevel = operationLevel("desk", deskOps[0], null);
  if (opLevel.level !== "operation" || opLevel.path !== "desk/tidy" || opLevel.description !== "Tidy the desk." || opLevel.params.mode.description !== "How hard to tidy.") failures.push("an operation opens in full");
  if (opLevel.signature !== "--mode <quick|deep> [--note <ref:notes>]" || JSON.stringify(opLevel.next) !== '["desk tidy","describe/desk"]') failures.push("…with its signature, and where it runs");
  if (JSON.stringify(Object.keys(opLevel)) !== '["level","path","name","description","destructive","params","signature","next"]') failures.push("an operation level's keys: " + JSON.stringify(Object.keys(opLevel)));
  var archived = operationLevel("desk", archive, notInGrant("archive"));
  if (archived.entity !== "notes" || archived.next[0] !== "describe/desk/notes/{id}" || archived.blocked !== notInGrant("archive")) failures.push("an entity's operation points at its record, and says it is out of the grant");
  var wordy = { name: "w", description: new Array(7000).join("w"), destructive: false, params: { p: { type: "string", description: new Array(300).join("d") } } };
  var cutOp = operationLevel("m", wordy, null);
  if (levelSize(cutOp) > DESCRIBE_BUDGET_CHARS || "description" in cutOp.params.p || cutOp.description.slice(-1) !== "…") failures.push("a long operation sheds parameter descriptions, then cuts its own");
  var app = { id: "desk_app", name: "Desk" };
  var manual0 = manualLevel(app, "# Desk\n\nWhat this app is for.\n", false);
  if (manual0.level !== "manual" || manual0.chars !== 30 || manual0.text.indexOf("# Desk") !== 0 || JSON.stringify(manual0.next) !== '["describe"]' || "truncated" in manual0) failures.push("the manual is served whole");
  if (JSON.stringify(manualLevel(app, null, false)) !== '{"level":"manual","app":{"id":"desk_app","name":"Desk"},"chars":0,"text":null,"next":["describe"]}') failures.push("an app with no manual says so");
  var longManual = "# Desk\n\n" + new Array(11000).join("a") + "\n\n## Later\n\n" + new Array(3000).join("b") + "\n";
  var cutManual = manualLevel(app, longManual, false);
  if (cutManual.text !== "# Desk\n\n" + new Array(11000).join("a") || cutManual.chars !== longManual.length || cutManual.truncated !== longManual.length - cutManual.text.length) failures.push("a long manual is cut at the last section heading that fits");
  if (JSON.stringify(cutManual.next) !== '["describe/manual?all=true","describe"]' || JSON.stringify(Object.keys(cutManual)) !== '["level","app","chars","text","next","truncated"]') failures.push("…naming where the rest is");
  var wholeManual = manualLevel(app, longManual, true);
  if (wholeManual.text !== longManual || "truncated" in wholeManual || JSON.stringify(wholeManual.next) !== '["describe"]') failures.push("?all=true returns the manual whole");
  var noHeading = manualLevel(app, new Array(13001).join("c"), false);
  if (noHeading.text.length !== MANUAL_BUDGET_CHARS || noHeading.truncated !== 1000) failures.push("a manual with no heading to cut at keeps what fits");
  var manualModule = appPartProblems({ modules: [{ name: "desk" }, { name: "manual" }] }, []);
  if (manualModule.length !== 1 || manualModule[0] !== 'a module may not be named "manual": describe/manual is the app\'s manual') failures.push("a module may not be named manual: " + JSON.stringify(manualModule));

  // Previews: what is shown of them, and what may be declared.
  var many = [];
  for (var mi = 0; mi < 400; mi++) many.push({ id: "t" + mi, title: "Task number " + mi });
  var fitted = approvalWire(newApproval({ id: "apr_3", operation: "wipe", args: {}, call: "c3", ctx: asker, preview: { operation: "list", result: { tasks: many, short: [1], total: 400 } } }, t0ms), url);
  if (JSON.stringify(fitted.preview).length > DESCRIBE_BUDGET_CHARS || fitted.preview.total !== 400 || fitted.preview.tasks.length + fitted.previewOmitted !== 400 || fitted.previewOperation !== "list") failures.push("a long preview is cut to the budget, saying how much");
  var asArray = fitPreview(many, 2000);
  if (asArray.preview.length === 0 || asArray.preview.length + asArray.omitted !== 400) failures.push("a preview that is a list is cut");
  if (JSON.stringify(fitPreview({ text: new Array(5001).join("x") }, 2000)) !== '{"preview":null,"omitted":1}') failures.push("a preview that can't be cut is left out");
  if (JSON.stringify(fitPreview({ a: [1] }, 2000)) !== '{"preview":{"a":[1]},"omitted":0}') failures.push("a preview that fits is as it was");
  if (JSON.stringify(plainJson({ at: new Date(0), gone: undefined, n: NaN })) !== '{"at":"1970-01-01T00:00:00.000Z","n":null}' || plainJson(undefined) !== null) failures.push("a preview is plain JSON");
  if (JSON.stringify(previewArgs({ params: { tag: {} } }, { tag: "x", why: "y", constructor: 1 })) !== '{"tag":"x"}') failures.push("a preview takes the arguments it declares");
  var declaredOps = function (change) {
    return [
      { name: "clear-done", destructive: true, preview: "list-done", params: { tag: { type: "string" }, why: { type: "string" } } },
      { name: "list-done", destructive: false, readOnly: true, params: { tag: { type: "string" } } },
      { name: "touch", destructive: false, params: {} },
    ].map(function (o) { return Object.assign({}, o, change[o.name] || {}); });
  };
  if (previewProblems(declaredOps({})).length !== 0) failures.push("a good preview was refused: " + previewProblems(declaredOps({})));
  [
    [{ "clear-done": { preview: "nope" } }, 'clear-done: preview names "nope", which is not declared'],
    [{ "list-done": { readOnly: false } }, 'clear-done: preview names "list-done", which must be readOnly and not destructive'],
    [{ "clear-done": { preview: { path: "x" } } }, 'clear-done: preview is the name of a read-only operation, got {"path":"x"}'],
    [{ touch: { preview: "list-done", params: { tag: { type: "string" } } } }, "touch: preview is for a destructive operation: nothing else is approved"],
    [{ "list-done": { params: { since: { type: "datetime" } } } }, 'clear-done: preview "list-done" takes "since", which clear-done does not'],
    [{ "list-done": { params: { tag: { type: "number" } } } }, 'clear-done: preview "list-done" takes "tag" as number, clear-done as string'],
    [{ "list-done": { params: { tag: { type: "string", required: true } } } }, 'clear-done: preview "list-done" requires "tag", which clear-done leaves optional'],
  ].forEach(function (c) {
    var said = previewProblems(declaredOps(c[0]));
    if (said.length !== 1 || said[0] !== c[1]) failures.push("preview problem: expected " + c[1] + ", got " + JSON.stringify(said));
  });
  if (schemaVersion(base, [{ name: "op", params: {}, preview: "p" }]) === schemaVersion(base, [{ name: "op", params: {} }])) failures.push("fingerprint ignores an operation's preview");
  if (operationPrint({ name: "op", destructive: true, module: "m", entity: "e", preview: "p", params: { a: 1 } }) !== 'op:d:mod=m:on=e:preview=p:params={"a":1}') failures.push("a preview is in the fingerprint where @a2app/rules puts it");

  // Transports: what may be declared, and what an app that declares nothing gets.
  if (transportsProblem(["mcp", "cli"]) !== null || transportsProblem(TRANSPORTS) !== null) failures.push("a good transports declaration was refused");
  [
    [[], ", got an empty list"],
    [["mcp", "mcp"], ', got ["mcp","mcp"]'],
    [["https://evil.test/mcp"], '; not a transport: "https://evil.test/mcp"'],
    ["mcp", ', got "mcp"'],
    [null, ", got null"],
  ].forEach(function (c) {
    var said = transportsProblem(c[0]);
    if (said !== 'transports is an ordered list of "cli", "mcp", "http", each at most once (the first is the one agents try first)' + c[1]) failures.push("transports problem: " + said);
    if (transportsOf(c[0]).join() !== "cli,mcp,http") failures.push("a malformed declaration reads as none");
  });
  if (transportsOf(undefined).join() !== "cli,mcp,http" || transportsOf(["http", "mcp"]).join() !== "http,mcp") failures.push("the declared order is the order");
  if (appPartProblems({}, declaredOps({})).length !== 0 || appPartProblems({ transports: [] }, declaredOps({ "list-done": { readOnly: false } })).length !== 2) failures.push("what the launcher refuses to start on");

  if (sha(occurrenceText("task.needs_triage", "triage", { task: "abc123" })) !== "d2d0fe3a22e6080c8c12cd4f064c8741243022ce19c1ab83aac097c8ce99f05e") {
    failures.push("dedup key differs from adapter-core");
  }
  // The same occurrence dedupes whatever its key order; a different one does not.
  if (occurrenceText("e", "c", { a: 1, b: 2 }) !== occurrenceText("e", "c", { b: 2, a: 1 })) failures.push("dedup key depends on key order");
  if (occurrenceText("e", "c", { task: "t1" }) === occurrenceText("e", "c", { task: "t1", previous: "tsk_1" })) {
    failures.push("naming the previous task must make a new occurrence");
  }
  if (!eventDeclared([{ type: "a" }], "a") || eventDeclared([{ type: "a" }], "b")) failures.push("undeclared event types must be refused");

  // A field the app declares read-only is refused on a client write, and moves
  // the fingerprint (describe publishes it).
  var withTask = fields.concat([{ name: "agentTask", type: "string", max: 64 }]);
  var guarded = markReadOnly(JSON.parse(JSON.stringify(withTask)), ["agentTask"]);
  var roCodes = validate(guarded, { title: "x", agentTask: "tsk_1" }, {}).map(function (v) { return v.code + ":" + v.field; }).join(",");
  if (roCodes !== "read_only_field:agentTask") failures.push("a declared read-only field must refuse a client write: " + roCodes);
  if (validate(markReadOnly(JSON.parse(JSON.stringify(withTask)), undefined), { agentTask: "tsk_1" }, {}).length !== 0) {
    failures.push("with nothing declared, the field stays writable");
  }
  if (schemaVersion({ tasks: { fields: withTask, module: "planning" } }) === schemaVersion({ tasks: { fields: guarded, module: "planning" } })) {
    failures.push("fingerprint ignores a declared read-only field");
  }

  // The task lifecycle: claim, contention, progress, completion, cancel.
  var now = "2026-10-05T10:00:00.000Z";
  var agentCtx = { credentialId: "cred_local", agentName: "local", principal: "owner" };
  var t0 = newTask({ id: "tsk_1", app: "app", event: "evt_1", capability: "triage", payload: { task: "t1" }, dedupKey: "k", now: now });
  var wire = taskWire(t0);
  if (wire.status !== "submitted" || wire.request.capability !== "triage" || wire.pollAfterMs !== QUEUE.POLL_AFTER_MS) failures.push("task wire shape");
  if ("dedupKey" in wire || "deliveries" in wire) failures.push("the wire form leaks the adapter's bookkeeping");
  var claimed = applyTaskAction(t0, "claim", { agent: "cred_local" }, agentCtx, now);
  if (!claimed.task || claimed.task.status !== "working" || claimed.task.claim.credentialId !== "cred_local") failures.push("claim should move a task to working");
  if (t0.status !== "submitted") failures.push("a lifecycle step must not mutate its input");
  var again = applyTaskAction(claimed.task, "claim", {}, agentCtx, now);
  if (!again.error || again.error.status !== 409 || again.error.code !== "task_not_claimable") failures.push("a second claim must be 409 task_not_claimable");
  var imposter = applyTaskAction(t0, "claim", { agent: "cred_other" }, agentCtx, now);
  if (!imposter.error || imposter.error.code !== "principal_mismatch") failures.push("claiming as another credential must be refused");
  var early = applyTaskAction(t0, "complete", { status: "completed" }, agentCtx, now);
  if (!early.error || early.error.code !== "task_not_claimable") failures.push("an unclaimed task cannot be completed");
  var prog = applyTaskAction(claimed.task, "progress", { step: "reading", percent: 40 }, agentCtx, now);
  if (!prog.task || prog.task.progress.step !== "reading" || prog.task.progress.percent !== 40) failures.push("progress should record step and percent");
  var asked = applyTaskAction(prog.task, "progress", { ask: { question: "which?" } }, agentCtx, now);
  if (!asked.task || asked.task.status !== "input-required") failures.push("an ask moves the task to input-required");
  var resumed = applyTaskAction(asked.task, "progress", { step: "resumed" }, agentCtx, now);
  if (!resumed.task || resumed.task.status !== "working") failures.push("progress without an ask resumes work");
  var done = applyTaskAction(prog.task, "complete", { status: "completed", result: { summary: "ok" } }, agentCtx, now);
  if (!done.task || done.task.status !== "completed" || done.task.result.summary !== "ok") failures.push("complete should reach completed");
  var failed = applyTaskAction(prog.task, "complete", { status: "failed" }, agentCtx, now);
  if (!failed.task || failed.task.reason !== "unspecified") failures.push("a failure with no reason says so");
  var vague = applyTaskAction(prog.task, "complete", { status: "done" }, agentCtx, now);
  if (!vague.error || vague.error.status !== 400) failures.push("complete with an unknown status is a usage error");
  var late = applyTaskAction(done.task, "cancel", {}, agentCtx, now);
  if (!late.error || late.error.code !== "task_not_claimable") failures.push("a finished task cannot be canceled");
  var canceled = applyTaskAction(t0, "cancel", {}, agentCtx, now).task;
  var afterCancel = applyTaskAction(canceled, "progress", { step: "x" }, agentCtx, now);
  if (!afterCancel.error || afterCancel.error.code !== "task_canceled") failures.push("progress on a canceled task is task_canceled");

  // The sweeper: a quiet claim goes back to the queue, then fails as exhausted.
  var stale = Date.parse(now) + QUEUE.TASK_TIMEOUT_MS + 1;
  if (sweepTask(claimed.task, Date.parse(now) + 1000, QUEUE.TASK_TIMEOUT_MS, QUEUE.TASK_MAX_DELIVERIES) !== null) failures.push("a live claim must not be swept");
  if (sweepTask(t0, stale, QUEUE.TASK_TIMEOUT_MS, QUEUE.TASK_MAX_DELIVERIES) !== null) failures.push("only working tasks are swept");
  var back = sweepTask(claimed.task, stale, QUEUE.TASK_TIMEOUT_MS, QUEUE.TASK_MAX_DELIVERIES);
  if (!back || back.status !== "submitted" || back.claim !== null || back.deliveries !== 2) failures.push("a quiet claim should be redelivered");
  var spent = JSON.parse(JSON.stringify(claimed.task));
  spent.deliveries = QUEUE.TASK_MAX_DELIVERIES;
  var exhausted = sweepTask(spent, stale, QUEUE.TASK_TIMEOUT_MS, QUEUE.TASK_MAX_DELIVERIES);
  if (!exhausted || exhausted.status !== "failed" || exhausted.reason !== "redelivery_exhausted") failures.push("the last delivery should fail as redelivery_exhausted");

  // Who queued a task (spec/v0_2/auth.md §6.1): recorded, published, part of
  // the dedup key exactly as adapter-core hashes it, and null for app work.
  var asked1 = newTask({ id: "tsk_2", app: "app", event: null, capability: "triage", payload: { task: "t1" }, principal: "usr_bob", now: now });
  if (taskWire(asked1).request.principal !== "usr_bob") failures.push("a task must publish who queued it");
  if (taskWire(t0).request.principal !== null) failures.push("app-queued work publishes a null principal");
  var legacy = JSON.parse(JSON.stringify(t0));
  delete legacy.request.principal;
  if (taskWire(legacy).request.principal !== null || "principal" in legacy.request) failures.push("a pre-0.2 task publishes a null principal without being changed");
  if (sha(occurrenceText("task.needs_triage", "triage", { task: "abc123" }, "usr_bob")) !== "0c521dfa423f5eb8aa2df996b5a0a702f8a33c83ac4c5fe877fc81663d9e7456") {
    failures.push("dedup key with a principal differs from adapter-core");
  }
  if (occurrenceText("e", "c", { task: "t1" }, "usr_a") === occurrenceText("e", "c", { task: "t1" }, "usr_b")) failures.push("the same request from two people must be two tasks");
  if (occurrenceText("e", "c", { task: "t1" }, null) !== occurrenceText("e", "c", { task: "t1" })) failures.push("app-queued work keys as before 0.2");
  if (OPEN_TASK.join() !== "submitted,working,input-required" || OPEN_TASK.some(function (s) { return TERMINAL.indexOf(s) !== -1; })) {
    failures.push("a repeated request joins only an open task");
  }

  // Who reaches a task (spec/v0_2/auth.md §6.3): an owner every task, a task
  // credential its own, anyone else the tasks they asked for; and only whoever
  // runs it reports on it.
  var owner = { credentialId: "session", principal: "usr_alice", role: "owner" };
  var bob = { credentialId: "session", principal: "usr_bob", role: "member" };
  var carol = { credentialId: "session", principal: "usr_carol", role: "member" };
  var bridge = { credentialId: "cred_local", agentName: "local", principal: "owner", role: "owner" };
  var bobs = newTask({ id: "tsk_b", app: "app", capability: "triage", payload: { task: "t2" }, principal: "usr_bob", now: now });
  var carols = newTask({ id: "tsk_c", app: "app", capability: "triage", payload: { task: "t3" }, principal: "usr_carol", now: now });
  var carolsRun = { credentialId: "cred_run", agentName: "bridge", principal: "usr_carol", role: "member" };
  var runGrant = { credentialId: "cred_run", task: "tsk_c" };
  if (!reachesTask(bobs, owner, null) || !reachesTask(carols, owner, null) || !reachesTask(t0, owner, null)) failures.push("an owner reaches every task");
  if (!reachesTask(bobs, bob, null) || reachesTask(carols, bob, null) || reachesTask(t0, bob, null)) failures.push("a member reaches only the tasks they asked for");
  if (!reachesTask(carols, carolsRun, runGrant) || reachesTask(bobs, carolsRun, runGrant)) failures.push("a task credential reaches its own task and no other");
  if (reachesTask(bobs, Object.assign({}, carolsRun, { principal: "owner", role: "owner" }), runGrant)) failures.push("a task credential acting for an owner still reaches only its task");
  var carolsClaimed = applyTaskAction(carols, "claim", {}, bridge, now, null).task;
  var reported = applyTaskAction(carolsClaimed, "complete", { status: "completed", result: {} }, carol, now, null);
  if (!reported.error || reported.error.status !== 403 || reported.error.code !== "task_not_held") failures.push("the person who asked cannot report on a run they do not hold");
  if ((applyTaskAction(carolsClaimed, "progress", { step: "x" }, carol, now, null).error || {}).code !== "task_not_held") failures.push("…nor its progress");
  if (!applyTaskAction(carolsClaimed, "cancel", {}, carol, now, null).task) failures.push("…but can cancel it");
  if (!applyTaskAction(carolsClaimed, "complete", { status: "completed", result: {} }, carolsRun, now, runGrant).task) failures.push("the task's own credential reports on it");
  var carolsCanceled = applyTaskAction(carolsClaimed, "cancel", {}, bridge, now, null).task;
  if ((applyTaskAction(carolsCanceled, "complete", { status: "completed" }, carol, now, null).error || {}).code !== "task_canceled") failures.push("a canceled task says so before who holds it");
  var bobsClaimed = applyTaskAction(bobs, "claim", {}, bob, now, null).task;
  if (!applyTaskAction(bobsClaimed, "complete", { status: "completed", result: {} }, bob, now, null).task) failures.push("a member who claims their own task reports on it");
  if ((applyTaskAction(bobsClaimed, "complete", { status: "completed" }, Object.assign({}, bob, { credentialId: "cred_bobs_agent" }), now, null).error || {}).code !== "task_not_held") {
    failures.push("another credential of the same person does not hold the claim");
  }

  // Secrets: 43 base64url characters, exactly the encodings of 32 bytes.
  var crypto = require("crypto");
  var lastOk = true;
  for (var r = 0; r < 64; r++) {
    var encoded = crypto.randomBytes(32).toString("base64url");
    if (encoded.length !== 43 || SECRET_LAST_ALPHABET.indexOf(encoded.charAt(42)) === -1) lastOk = false;
  }
  if (!lastOk || SECRET_ALPHABET.length !== 64 || SECRET_LAST_ALPHABET.length !== 16) failures.push("secret alphabets do not describe 32-byte base64url");

  // User codes: generated from the alphabet, matched as typed (adapter-core vectors).
  var letters = "";
  for (var u = 0; u < 8; u++) letters += USER_CODE_ALPHABET.charAt(crypto.randomInt(USER_CODE_ALPHABET.length));
  if (!/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(formatUserCode(letters))) failures.push("user code format: " + formatUserCode(letters));
  var codes = [normalizeUserCode("bcdf-ghjk"), normalizeUserCode("bcdf ghjk x"), normalizeUserCode("aeio-bcdf"), normalizeUserCode("BCD")];
  if (JSON.stringify(codes) !== '["BCDF-GHJK","","",""]') failures.push("user code normalization: " + JSON.stringify(codes));
  if (normalizeLogin("  Bob@Example.COM ") !== "bob@example.com") failures.push("logins are trimmed and lower-cased");

  // Cookies, byte for byte as adapter-core reads and writes them.
  if (JSON.stringify(parseCookies("a=1; b=%20x; a=2; =bad; c; d=%E0%A4%A")) !== '{"a":"1","b":" x","":"bad"}') failures.push("cookie parsing");
  if (sessionCookie("a2app_session_x", "v/1+", { maxAgeSeconds: 1209600, secure: true }) !== "a2app_session_x=v%2F1%2B; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=1209600") {
    failures.push("session cookie attributes over https (partitioned, for a harness page that embeds the app)");
  }
  if (sessionCookie("a2app_session_x", "v", { maxAgeSeconds: 1209600, secure: false }) !== "a2app_session_x=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600") failures.push("session cookie attributes on loopback");
  if (sessionCookie("a2app_session_x", "", { maxAgeSeconds: 0, secure: false }) !== "a2app_session_x=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0") failures.push("clearing cookie");

  // Who may embed the app (A2APP_FRAME_ANCESTORS), exactly as adapter-core reads it.
  if (frameAncestorsOf(undefined) !== "'self' http://127.0.0.1:* http://localhost:*") failures.push("frame ancestors: default");
  if (frameAncestorsOf(" none ") !== "'self'") failures.push("frame ancestors: none");
  if (frameAncestorsOf("https://portal.example.com, https://*.corp.example.com:8443") !== "'self' https://portal.example.com https://*.corp.example.com:8443") {
    failures.push("frame ancestors: a list");
  }
  ["bogus", "https://ok.example.com javascript:alert(1)", "https://x.example.com/path", "*"].forEach(function (raw) {
    try {
      frameAncestorsOf(raw);
      failures.push("frame ancestors: " + raw + " is refused");
    } catch (_e) {
      /* refused, as it must be */
    }
  });

  // Scopes and the ceiling (spec §3): effective = grant ∩ what its person may do.
  var declared = declaredScopes(["tasks"], ["request-triage"]);
  if (declared.join(",") !== "data:tasks:read,data:tasks:write,op:request-triage") failures.push("declared scopes: " + declared.join(","));
  var everything = expandScopes(["*"], declared);
  if (intersectScopes(expandScopes(["data:tasks:read"], declared), everything).join(",") !== "data:tasks:read") failures.push("a narrow grant stays narrow under a full person");
  if (intersectScopes(everything, ["op:request-triage", "data:tasks:read"]).join(",") !== "data:tasks:read,op:request-triage") failures.push("a full grant is cut to what its person may do");
  if (intersectScopes(everything, []).length !== 0) failures.push("a person with no permissions gives a credential nothing");
  var grants = [parseGrantRequest({}, declared), parseGrantRequest({ scopes: ["data:tasks:read", "data:tasks:read"], expiresIn: 60 }, declared), parseGrantRequest({ scopes: ["nope"] }, declared), parseGrantRequest({ scopes: [] }, declared), parseGrantRequest({ expiresIn: 59 }, declared), parseGrantRequest({ expiresIn: 1.5 }, declared)];
  if (JSON.stringify(grants) !== '[{"scopes":["*"],"expiresInSeconds":2592000},{"scopes":["data:tasks:read"],"expiresInSeconds":60},{"problem":"Not scopes this app declares: nope."},{"problem":"scopes is a non-empty list of scope names (or [\\"*\\"])."},{"problem":"expiresIn is a whole number of seconds from 60 to 31536000 (365 days)."},{"problem":"expiresIn is a whole number of seconds from 60 to 31536000 (365 days)."}]') {
    failures.push("grant requests differ from adapter-core: " + JSON.stringify(grants));
  }
  if (widerThanAsked(["data:tasks:read"], ["data:tasks:read"]).length !== 0 || widerThanAsked(["data:tasks:read"], ["*"]).join() !== "*" || widerThanAsked(["*"], ["op:x"]).length !== 0) {
    failures.push("a device approval may only narrow");
  }
  if (parseAgentName("  bot ") !== "bot" || parseAgentName(null) !== null || !parseAgentName("").problem) failures.push("agent names");

  // A presented credential's state, in spec §9 order.
  var nowMs = Date.parse(now);
  var grant = { credentialId: "cred_1", principal: "usr_bob", scopes: ["*"], revokedAt: null, expiresAt: "2026-10-05T11:00:00.000Z", lastUsedAt: null, task: null, admin: false };
  if (grantRefusal(grant, null, nowMs) !== null) failures.push("a live credential is usable");
  if (grantRefusal(Object.assign({}, grant, { revokedAt: now, expiresAt: "2026-10-05T09:00:00.000Z" }), null, nowMs) !== "credential_revoked") failures.push("revoked is said before expired");
  if (grantRefusal(Object.assign({}, grant, { expiresAt: now }), null, nowMs) !== "token_expired") failures.push("a credential at its expiry is expired");
  var taskGrant = Object.assign({}, grant, { task: "tsk_1" });
  if (grantRefusal(taskGrant, { status: "working" }, nowMs) !== null) failures.push("a task credential works while its task runs");
  if (grantRefusal(taskGrant, { status: "completed" }, nowMs) !== "credential_revoked" || grantRefusal(taskGrant, null, nowMs) !== "credential_revoked") {
    failures.push("a task credential dies with its task");
  }
  if (grantLive(Object.assign({}, grant, { admin: true, expiresAt: null }), null, nowMs)) failures.push("the admin credential is never listed");
  if (!grantPrunable(Object.assign({}, grant, { revokedAt: "2026-09-01T00:00:00.000Z" }), nowMs) || grantPrunable(Object.assign({}, grant, { revokedAt: "2026-09-10T00:00:00.000Z" }), nowMs)) {
    failures.push("ended credentials are remembered 30 days");
  }
  if (!lastUsedDue(grant, nowMs) || lastUsedDue(Object.assign({}, grant, { lastUsedAt: "2026-10-05T09:59:30.000Z" }), nowMs)) failures.push("lastUsedAt is written at most once a minute");

  // Accounts.
  var good = { name: "Bob", login: "bob", password: "a long enough password" };
  if (accountProblem(good) !== null) failures.push("a good account was refused");
  if (accountProblem(Object.assign({}, good, { password: "short" })) !== "password must be 10–256 characters.") failures.push("short password");
  if (accountProblem(Object.assign({}, good, { login: "   " })) !== "login must be 1–254 characters.") failures.push("blank login");
  if (!losesLastOwner({ role: "owner", active: true }, { role: "member", active: true }, 1)) failures.push("the last owner cannot be demoted");
  if (losesLastOwner({ role: "owner", active: true }, { role: "owner", active: false }, 2)) failures.push("an owner can be deactivated while another remains");

  // Sign-in failures: ten per login per window, then a wait.
  var w = null;
  for (var f = 0; f < AUTH.SIGN_IN_FAILURES - 1; f++) w = signInFailed(w, nowMs);
  if (signInRetryAfter(w, nowMs).wait !== 0) failures.push("nine failures do not lock a login");
  w = signInFailed(w, nowMs + 1000);
  if (signInRetryAfter(w, nowMs + 1000).wait !== 899) failures.push("the tenth failure locks it for the rest of the window: " + signInRetryAfter(w, nowMs + 1000).wait);
  if (!signInRetryAfter(w, nowMs + AUTH.SIGN_IN_WINDOW_MS).lapsed) failures.push("the window lapses");

  // Device polling (spec §7): pending, slow_down, single use.
  var device = { expiresAt: "2026-10-05T10:10:00.000Z", status: "pending", interval: 5, lastPolledAt: null, approvedBy: null, approvedScopes: null, loopbackPort: null, confirmationHash: null, confirmAttempts: 0 };
  var p1 = pollDevice(device, nowMs, null);
  var p2 = pollDevice(p1.row, nowMs + 1000, null);
  var p3 = pollDevice(p2.row, nowMs + 12000, null);
  if (p1.outcome !== "pending" || p2.outcome !== "slow_down" || p2.row.interval !== 10 || p3.outcome !== "pending") failures.push("device polling: " + [p1.outcome, p2.outcome, p3.outcome].join(","));
  if (pollDevice(device, Date.parse(device.expiresAt), null).outcome !== "expired" || pollDevice(null, nowMs, null).outcome !== "expired") failures.push("expired and used codes say so");
  if (pollDevice(Object.assign({}, device, { status: "denied" }), nowMs, null).outcome !== "denied") failures.push("a declined request says so");

  // Confirmation (spec §7): approval alone hands nothing over. Polls on an
  // approved request are answered at once, whatever the interval (p1.row was
  // polled a moment ago); the code is matched as typed, by its hash.
  var approvedRow = Object.assign({}, p1.row, { status: "approved", approvedBy: "usr_bob", approvedScopes: ["data:tasks:read"], confirmationHash: sha("BCDF-GHJK") });
  var unconfirmed = pollDevice(approvedRow, nowMs + 1, null);
  if (unconfirmed.outcome !== "confirmation_required" || unconfirmed.row.confirmAttempts !== 0) failures.push("approved but unconfirmed is confirmation_required: " + unconfirmed.outcome);
  var guess = pollDevice(approvedRow, nowMs + 1, sha("BBBB-BBBB"));
  if (guess.outcome !== "confirmation_invalid" || guess.row.confirmAttempts !== 1) failures.push("a wrong code is confirmation_invalid, and counted: " + guess.outcome);
  var confirmed = pollDevice(approvedRow, nowMs + 1, sha(normalizeUserCode("bcdfghjk")));
  if (confirmed.outcome !== "issue" || confirmed.row !== null) failures.push("the right code (any case, any dash) issues once: " + confirmed.outcome);
  var guessed = approvedRow;
  var outcomes = [];
  for (var g = 0; g < AUTH.DEVICE_CONFIRM_ATTEMPTS; g++) {
    var tried = pollDevice(guessed, nowMs + 1, sha("BBBB-BBBB"));
    outcomes.push(tried.outcome);
    guessed = tried.row;
  }
  if (outcomes.join(",") !== "confirmation_invalid,confirmation_invalid,confirmation_invalid,confirmation_invalid,void" || guessed !== null) {
    failures.push("five wrong confirmation codes void the request: " + outcomes.join(","));
  }

  // An agent on the person's computer: a real port, and the way back to it.
  var ports = [parseLoopbackPort(undefined), parseLoopbackPort(null), parseLoopbackPort(53682), parseLoopbackPort(1024), parseLoopbackPort(65535)];
  if (JSON.stringify(ports) !== "[null,null,53682,1024,65535]") failures.push("loopback ports: " + JSON.stringify(ports));
  var badPorts = [80, 1023, 65536, 5368.2, "53682", true];
  for (var bp = 0; bp < badPorts.length; bp++) {
    var refused = parseLoopbackPort(badPorts[bp]);
    if (!refused || refused.problem !== "loopbackPort is the port, 1024 to 65535, where the agent waits on 127.0.0.1.") failures.push("loopback port " + JSON.stringify(badPorts[bp]) + " must be refused");
  }
  if (loopbackRedirect(53682, "BCDF-GHJK") !== "http://127.0.0.1:53682/a2app/callback?confirmation=BCDF-GHJK" || loopbackRedirect(null, "BCDF-GHJK") !== null) {
    failures.push("an approval sends the browser back to the agent's port, and only there");
  }

  // Events: a payload that fits, and no more often than declared.
  var nudge = { type: "nudge", payload: { task: { type: "string", required: true } }, cooldownSeconds: 20, perHour: 3 };
  var eventAt = Date.parse("2026-01-01T12:00:00.000Z");
  var ago = function (seconds) { return eventAt - seconds * 1000; };
  var said = function (payload, recent) {
    var r = eventRefusal(nudge, payload, recent, eventAt);
    return r === null ? "ok" : r.code + (r.extra.retryAfterSeconds ? " " + r.extra.retryAfterSeconds : "");
  };
  var spoken = [said({ task: "a" }, []), said({}, []), said({ task: "a", x: 1 }, []), said({ task: "a" }, [ago(5)]), said({ task: "a" }, [ago(20)]), said({ task: "a" }, [ago(60), ago(90), ago(3000)]), said({ task: "a" }, [ago(60), ago(90), ago(3600)])];
  if (spoken.join() !== "ok,missing_required,unknown_field,rate_limited 15,ok,rate_limited 600,ok") failures.push("event limits: " + spoken.join());
  if (eventRefusal({ type: "free" }, { anything: 1 }, [ago(0), ago(0)], eventAt) !== null || eventLimited({ type: "free" })) failures.push("an event that declares no limits has none");

  // The routes an app leaves open to anyone.
  var open = ["/api/ics/{token}", "/api/hook/{channel}/{action}", "/api/img/{path...}"];
  var routed = ["/api/ics/abc", "/api/ics/", "/api/ics", "/api/ics/abc/more", "/api/hook/a/b", "/api/hook/a", "/api/img/a/b.png", "/api/img/", "/api/other"].map(function (p) { return routeListed(open, p); });
  if (routed.join() !== "true,false,false,false,true,false,true,false,false") failures.push("open routes: " + routed.join());

  // Capabilities and ownership must name what the app declares.
  if (capabilityScopes({ triage: { scopes: ["data:tasks:read"] } }, "triage").join() !== "data:tasks:read" || capabilityScopes({}, "triage").join() !== "*") failures.push("capability scopes");
  if (capabilityProblems({ triage: { scopes: ["data:tasks:read", "data:task:write"] } }, declared).length !== 1) failures.push("an undeclared capability scope must be refused");
  var owned = { tasks: { fields: [{ name: "title", type: "string" }, { name: "done", type: "boolean" }] } };
  if (ownedByProblems(owned, { tasks: "title" }).length !== 0) failures.push("a string ownedBy field is fine");
  if (ownedByProblems(owned, { tasks: "done" }).length !== 1 || ownedByProblems(owned, { tasks: "owner" }).length !== 1 || ownedByProblems(owned, { notes: "owner" }).length !== 1) {
    failures.push("ownedBy must name a string field of its entity");
  }

  if (failures.length) console.log("a2app_rules selftest FAILED:\n  - " + failures.join("\n  - "));
  else console.log("a2app_rules selftest: all rules pass (guard, predicates, fingerprint, referential deletes, operation args, read-only fields, call fingerprints, approval requests, many in one call, what an agent reads, the manual, previews, transports, task lifecycle, sweep, task principal, task reach, secrets, user codes, cookies, scopes and the ceiling, credentials, accounts, sign-in limits, device polling, device confirmation and loopback, event limits, open routes, capabilities, ownership)");
  process.exit(failures.length ? 1 : 0);
}
