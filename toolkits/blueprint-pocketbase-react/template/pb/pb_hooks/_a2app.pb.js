/// <reference path="../pb_data/types.d.ts" />
/**
 * A2App adapter — PocketBase hook REGISTRATIONS (SYSTEM-OWNED — hash-locked).
 *
 * PocketBase serializes each hook handler and runs it in an ISOLATED runtime, so
 * a handler cannot reference anything declared at this file's scope — a bare
 * `(e) => a2appDescribe(e)` throws `ReferenceError: a2appDescribe is not defined`.
 * The only things a handler may use are the PocketBase globals and `require()`.
 * So every handler below is a self-contained one-liner that `require()`s the
 * implementation module INSIDE its own body and calls into it; all the logic —
 * identity, describe, the record guards, operations, the app→agent task queue
 * and event log, who may do what (accounts, sessions, credentials, device
 * sign-in) and the MCP endpoint — lives in `_a2app_impl.js`.
 * (`require()` is cached per runtime, so the module loads once per pooled VM.)
 *
 * Runtime: PocketBase JSVM (Goja) on the 0.39 line (pb-serve.mjs pins the
 * binary to v0.39.7). Since 0.27 PocketBase checks a collection's API rules
 * BEFORE the record request hooks below, so the create rule is decided before
 * the guard fills a record's owner. `node --check` validates syntax in the gate;
 * this file only executes inside `pocketbase serve`.
 */

/* -------------------------------------------------------------- bootstrap */

// The adapter's own tables (tasks, events, approval requests, credentials,
// sessions, invites, device requests) in data.db, and the app's .agent-token
// seeded as its admin credential. Idempotent, and after `e.next()` so the
// database is open.
onBootstrap((e) => {
  e.next();
  require(`${__hooks}/_a2app_impl.js`).ensureStore(e.app);
});

/* --------------------------------------------------------------- identity */

routerAdd("GET", "/api/_a2app", (e) => require(`${__hooks}/_a2app_impl.js`).identity(e));

/* --------------------------------------------------------------- describe */

routerAdd("GET", "/api/_a2app/describe", (e) => require(`${__hooks}/_a2app_impl.js`).describe(e, []));
routerAdd("GET", "/api/_a2app/describe/{p1}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).describe(e, [e.request.pathValue("p1")]),
);
routerAdd("GET", "/api/_a2app/describe/{p1}/{p2}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).describe(e, [e.request.pathValue("p1"), e.request.pathValue("p2")]),
);
routerAdd("GET", "/api/_a2app/describe/{p1}/{p2}/{p3}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).describe(e, [
    e.request.pathValue("p1"),
    e.request.pathValue("p2"),
    e.request.pathValue("p3"),
  ]),
);
routerAdd("GET", "/api/_a2app/describe/{p1}/{p2}/{p3}/{p4}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).describe(e, [
    e.request.pathValue("p1"),
    e.request.pathValue("p2"),
    e.request.pathValue("p3"),
    e.request.pathValue("p4"),
  ]),
);

/* ------------------------------------------------------------ operations */

// A declared operation (operations.json), run by the app's own runner in
// pb/pb_hooks/operations.js. A destructive one called by an agent's issued
// credential answers 428 with a request a person decides, and runs once they
// approve it.
routerAdd("POST", "/api/ops/{name}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).runOperation(e, e.request.pathValue("name")),
);
routerAdd("GET", "/api/ops/{name}", (e) => require(`${__hooks}/_a2app_impl.js`).operationMethod(e));

// Approval requests (spec/v0_2/approvals.md): a person lists and decides them on
// the account page; an agent reads its own.
routerAdd("GET", "/api/_a2app/approvals", (e) => require(`${__hooks}/_a2app_impl.js`).approvals(e, null));
routerAdd("POST", "/api/_a2app/approvals", (e) => require(`${__hooks}/_a2app_impl.js`).approvals(e, null));
routerAdd("GET", "/api/_a2app/approvals/{id}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).approvals(e, e.request.pathValue("id")),
);
routerAdd("POST", "/api/_a2app/approvals/{id}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).approvals(e, e.request.pathValue("id")),
);

/* --------------------------------------------------- app→agent: tasks, events */

routerAdd("GET", "/api/_a2app/tasks", (e) => require(`${__hooks}/_a2app_impl.js`).listTasks(e));
routerAdd("GET", "/api/_a2app/tasks/{id}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).getTask(e, e.request.pathValue("id")),
);
routerAdd("POST", "/api/_a2app/tasks/{id}/{action}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).taskAction(e, e.request.pathValue("id"), e.request.pathValue("action")),
);
routerAdd("GET", "/api/_a2app/events", (e) => require(`${__hooks}/_a2app_impl.js`).listEvents(e));
routerAdd("GET", "/api/_a2app/context", (e) => require(`${__hooks}/_a2app_impl.js`).context(e));

/* ------------------------------------------ MCP (spec/v0_2/transports.md §6) */

// The app as an MCP server, at an address that names the app. POST only: every
// other method answers 405, rather than the router's 404 or the View's page.
routerAdd("POST", "/api/_a2app/mcp/{id}", (e) => require(`${__hooks}/_a2app_impl.js`).mcp(e, e.request.pathValue("id")), $apis.bodyLimit(5 * 1024 * 1024));
routerAdd("GET", "/api/_a2app/mcp/{id}", (e) => require(`${__hooks}/_a2app_impl.js`).mcp(e, e.request.pathValue("id")));
routerAdd("PUT", "/api/_a2app/mcp/{id}", (e) => require(`${__hooks}/_a2app_impl.js`).mcp(e, e.request.pathValue("id")));
routerAdd("PATCH", "/api/_a2app/mcp/{id}", (e) => require(`${__hooks}/_a2app_impl.js`).mcp(e, e.request.pathValue("id")));
routerAdd("DELETE", "/api/_a2app/mcp/{id}", (e) => require(`${__hooks}/_a2app_impl.js`).mcp(e, e.request.pathValue("id")));

/* ------------------------------------- who may do what (spec/v0_2/auth.md) */

routerAdd("GET", "/api/_a2app/whoami", (e) => require(`${__hooks}/_a2app_impl.js`).whoami(e));

// Accounts, sessions and invites (multi-user only; elsewhere 404 not_multi_user).
routerAdd("GET", "/api/_a2app/session", (e) => require(`${__hooks}/_a2app_impl.js`).session(e));
routerAdd("POST", "/api/_a2app/session", (e) => require(`${__hooks}/_a2app_impl.js`).session(e));
routerAdd("DELETE", "/api/_a2app/session", (e) => require(`${__hooks}/_a2app_impl.js`).session(e));
routerAdd("POST", "/api/_a2app/invites", (e) => require(`${__hooks}/_a2app_impl.js`).createInvite(e));
routerAdd("GET", "/api/_a2app/invites/{code}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).invite(e, e.request.pathValue("code")),
);
routerAdd("POST", "/api/_a2app/invites/{code}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).invite(e, e.request.pathValue("code")),
);
routerAdd("GET", "/api/_a2app/users", (e) => require(`${__hooks}/_a2app_impl.js`).users(e, null));
routerAdd("PATCH", "/api/_a2app/users/{id}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).users(e, e.request.pathValue("id")),
);

// Delegated agent credentials.
routerAdd("GET", "/api/_a2app/credentials", (e) => require(`${__hooks}/_a2app_impl.js`).listCredentials(e));
routerAdd("POST", "/api/_a2app/credentials", (e) => require(`${__hooks}/_a2app_impl.js`).issueCredential(e));
routerAdd("DELETE", "/api/_a2app/credentials/{id}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).revokeCredential(e, e.request.pathValue("id")),
);

// Device-code sign-in for agents.
routerAdd("POST", "/api/_a2app/auth/device", (e) => require(`${__hooks}/_a2app_impl.js`).startDevice(e));
routerAdd("GET", "/api/_a2app/auth/device/{code}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).reviewDevice(e, e.request.pathValue("code")),
);
routerAdd("POST", "/api/_a2app/auth/device/{code}", (e) =>
  require(`${__hooks}/_a2app_impl.js`).decideDevice(e, e.request.pathValue("code")),
);
routerAdd("POST", "/api/_a2app/auth/token", (e) => require(`${__hooks}/_a2app_impl.js`).pollDevice(e));

// The framework's account page: sign in, accept an invite, people, the agents
// acting for you, approving an agent's sign-in, and the calls waiting for your
// approval.
routerAdd("GET", "/_a2app/account", (e) => require(`${__hooks}/_a2app_impl.js`).accountPage(e));

// The framework's script in every View (ui/src/updater.js loads it): it keeps
// an open page current with the app, and with the theme of a host framing it.
routerAdd("GET", "/_a2app/update.js", (e) => require(`${__hooks}/_a2app_impl.js`).updateScript(e));

/* ------------------------------------------- access to PocketBase's own routes */

// PocketBase serves records, realtime, files and batch itself, outside the
// adapter's routes, and decides what each caller sees with collection rules
// evaluated against `e.auth`. This middleware resolves the caller in front of
// them (host, app, origin, credential or session, scope) and makes it `e.auth`,
// and puts the host/app/origin part in front of the adapter's own routes (see
// nativeGate in _a2app_impl.js). One middleware covers every one of those
// paths, and unlike the onRecord*Request events it can read the request's Host
// header, which the DNS-rebinding check needs.
routerUse((e) => require(`${__hooks}/_a2app_impl.js`).nativeGate(e));

/* ----------------------------------------------------------------- guard */

// Validate the RAW submitted body before PocketBase coerces it, on both create
// and update, and on create record whose record it is (`ownedBy`). The handler
// stays self-contained: it requires the module and calls its `guard`, which
// either throws an ApiError (rejection) or calls `e.next()`.
onRecordCreateRequest((e) => require(`${__hooks}/_a2app_impl.js`).guard(e));
onRecordUpdateRequest((e) => require(`${__hooks}/_a2app_impl.js`).guard(e));

// Around the statement that writes a record: one that came with an
// Idempotency-Key puts the key in the same transaction (see keyedWrite). Every
// other save passes straight through.
onRecordCreateExecute((e) => require(`${__hooks}/_a2app_impl.js`).keyedWrite(e));
onRecordUpdateExecute((e) => require(`${__hooks}/_a2app_impl.js`).keyedWrite(e));

// Delete was the unhooked one. An app that guards deletion inside an operation
// guards its own UI; the native records route is the other way in, and it went
// straight to the store — so the rule held until an agent took the path it did
// not cover, and the orphan that left was reported as a successful delete.
onRecordDeleteRequest((e) => require(`${__hooks}/_a2app_impl.js`).deleteGuard(e));
