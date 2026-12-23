/// <reference path="../pb_data/types.d.ts" />
/**
 * Operations run by a route handler (SYSTEM-OWNED — hash-locked).
 *
 * An operation is run by a function in `pb/pb_hooks/operations.js`. A runner
 * takes `(args, ctx, a2app)` and is one database transaction. An app that
 * already has the work written as a PocketBase route handler, `(e) =>
 * e.json(200, …)`, lists that same function under `handlers` instead, and its
 * own screens and agents go on running one piece of code. This module makes a
 * call look like a request to such a handler, and its answer look like the
 * protocol's.
 *
 * What the handler sees: the call's arguments as `e.requestInfo().body`, and
 * each plain one in `.query` too, since a handler written for a GET route reads
 * it there; the caller as `e.auth`. What it answers: a 2xx `e.json` (or what it
 * returns) is the result, any other `e.json` or a thrown ApiError is the
 * refusal, and a file goes to the caller as it is.
 *
 * It is not a transaction. The handler may open its own, call the internet, or
 * ask a language model, none of which a runner can do; what it wrote before it
 * failed stays written.
 */

/** Everything but `json` that answers a request. */
const WRITERS = ["string", "html", "xml", "blob", "stream", "fileFS", "redirect", "noContent"];

function define(target, name, value) {
  Object.defineProperty(target, name, { value: value, writable: true, configurable: true, enumerable: true });
}

/** The arguments a query can carry: a handler reads them as text. */
function queryOf(args) {
  const out = {};
  const names = Object.keys(args);
  for (let i = 0; i < names.length; i++) {
    const v = args[names[i]];
    if (v !== null && v !== undefined && typeof v !== "object") out[names[i]] = String(v);
  }
  return out;
}

/** The request itself, where it makes this one call: its body is the arguments
 *  already, and what the query does not carry is added to it. */
function ownRequest(e, args) {
  const query = e.requestInfo().query;
  const more = queryOf(args);
  for (const k in more) if (query[k] === undefined || query[k] === null || query[k] === "") query[k] = more[k];
  return Object.create(e);
}

/**
 * A request that makes this call and no other: one item of a batch, a preview,
 * or an approved call. `as` is who makes it where that is not whoever sent `e`:
 * a person approves, and the agent's call runs, so the handler must see the
 * agent (`{ auth, headers }`) and nothing of the person's request.
 */
function callRequest(e, name, args, as) {
  const ev = Object.create(e);
  const sent = e.requestInfo();
  const info = new RequestInfo();
  info.context = sent.context;
  info.method = "POST";
  info.body = args;
  info.query = queryOf(args);
  info.headers = as === null ? sent.headers : as.headers;
  info.auth = as === null ? e.auth : as.auth;
  define(ev, "requestInfo", () => info);

  const request = Object.create(e.request);
  const read = (from, key) => (Object.prototype.hasOwnProperty.call(from, key) ? from[key] : "");
  define(request, "method", "POST");
  define(request, "url", { path: `/api/ops/${name}`, query: () => ({ get: (key) => read(info.query, String(key)) }) });
  define(request, "pathValue", (key) => (key === "name" ? name : ""));
  define(ev, "request", request);
  if (as === null) return ev;

  define(ev, "auth", as.auth);
  define(ev, "hasSuperuserAuth", () => as.auth !== null && as.auth.isSuperuser());
  define(request, "header", { get: (key) => read(as.headers, String(key).toLowerCase().replace(/-/g, "_")) });
  return ev;
}

/** The HTTP status an error carries: an ApiError's own, or one from Go. */
function statusOf(thrown) {
  const own = thrown && typeof thrown.status === "number" ? thrown.status : thrown && thrown.value ? thrown.value.status : undefined;
  return typeof own === "number" && own >= 400 && own < 600 ? own : 500;
}

const CODES = { 401: "agent_token_required", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "rate_limited" };

/** The code of a refusal: what the handler gave, else one for its status. */
function codeOf(status, body) {
  const given = body && typeof body.code === "string" ? body.code : body && body.data && typeof body.data.code === "string" ? body.data.code : "";
  return given || CODES[status] || (status >= 500 ? "operation_failed" : "rejected");
}

/**
 * A value read from a record that writes its own JSON (a JSON field, a date),
 * replaced by it. JSON.stringify alone shows a JSON field as a list of bytes.
 */
function stored(value) {
  return value !== null && typeof value === "object" && typeof value.marshalJSON === "function" ? JSON.parse(toString(value.marshalJSON())) : value;
}

/** A handler's answer as `e.json` writes it, where a value left out is null. */
function plain(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value, (_key, v) => (v === undefined ? null : stored(v))));
}

/** A runner's result: a value left out stays out, as on every stack. */
function resultJson(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value, (_key, v) => stored(v)));
}

/** What a refusal says beside its code and message, with nothing the envelope
 *  has a word for already. */
function detailsOf(body) {
  const out = {};
  const names = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  for (let i = 0; i < names.length; i++) if (["a2app", "ok", "code", "message", "error", "status"].indexOf(names[i]) === -1) out[names[i]] = body[names[i]];
  return out;
}

/**
 * Run one call. `on` is `{ e, as, direct, name }`; `direct` says the request
 * itself is this one call, so a file may go straight to its caller. Answers one of:
 *
 *   { result }                              what the handler answered
 *   { refusal: { status, code, message, extra } }
 *   { thrown }                              it broke
 *   { file: true, written }                 it answered with a file: sent when
 *                                           `direct`, held back otherwise
 */
function call(on, handler, args, ctx, a2app) {
  const ev = on.direct ? ownRequest(on.e, args) : callRequest(on.e, on.name, args, on.as);
  let answered = null;
  let file = false;
  define(ev, "json", (status, body) => {
    answered = { status: Number(status) || 200, body: plain(body) };
    return null;
  });
  for (let i = 0; i < WRITERS.length; i++) {
    const writer = WRITERS[i];
    define(ev, writer, function () {
      file = true;
      return on.direct ? on.e[writer].apply(on.e, arguments) : null;
    });
  }

  let returned;
  try {
    returned = handler(ev, args, ctx, a2app);
  } catch (thrown) {
    if (thrown && thrown.a2appOperationError) return { refusal: { status: thrown.status, code: thrown.code, message: thrown.message, extra: thrown.extra } };
    const status = statusOf(thrown);
    if (status >= 500) return { thrown: thrown };
    const data = thrown.data === undefined ? null : plain(thrown.data);
    const extra = data !== null && Object.keys(data).length > 0 ? { data: data } : {};
    return { refusal: { status: status, code: codeOf(status, { data: data }), message: String(thrown.message || thrown), extra: extra } };
  }
  if (file) return { file: true, written: returned };
  if (answered === null) return { result: plain(returned) };
  if (answered.status < 300) return { result: answered.body };
  const body = answered.body;
  const said = body && typeof body.message === "string" ? body.message : body && typeof body.error === "string" ? body.error : `"${on.name}" was refused.`;
  return { refusal: { status: answered.status, code: codeOf(answered.status, body), message: said, extra: detailsOf(body) } };
}

module.exports = { call: call, resultJson: resultJson };
