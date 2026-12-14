/**
 * The app's data model + operations (AGENT-OWNED — edit this to evolve the app).
 *
 * `fields` are declared in the A2App protocol type vocabulary (string · number ·
 * boolean · datetime · enum · ref · list<enum> · list<ref> · json · binary).
 * `describe` and `schemaVersion` are DERIVED from this, so an agent always sees
 * the live model — you never hand-write describe.
 *
 * REFERENCES GUARD DELETION. A `ref` (or `list<ref>`) names the entity it points
 * at, and that declaration is enforced: deleting a record something still points
 * at is refused with `record_referenced`, naming the records in the way. You do
 * not write that check, and you cannot be routed around it — it runs inside the
 * adapter, so it holds for your own UI and for `a2app <app> data <entity> delete`
 * alike. Guarding deletion only inside an operation guards one of those two.
 *
 * If an app genuinely wants references to outlive the record, say so on the
 * field and the delete is allowed:
 *
 *     { name: "client", type: "ref", entity: "clients", onDelete: "ignore" }
 *
 * There is no `cascade` or `detach` on purpose: both would let one delete write
 * to records the caller never named, which an agent cannot approve up front and
 * an audit log cannot explain later. Declare an operation for that instead,
 * where it is named, described and approved like any other write.
 *
 * MODULES COME FIRST. Every entity names the module it lives in, and every
 * operation names the module it appears under; the modules themselves are
 * declared in `manifest.json`. That is what gives describe a root screen to
 * serve and keeps discovery bounded however large the app grows — an entity or
 * operation outside every module has no screen and cannot be reached by walking.
 *
 * WHOSE RECORDS. `ownedBy` names a read-only string field the adapter fills
 * with the caller's principal on create. On a multi-user app a member then
 * lists, reads, changes and deletes only its own records (anyone else's answer
 * 404), and the owner sees all; on a single-user app every record is the
 * owner's. Operation runners get the caller as `ctx` ({ principal, role }) and
 * hold themselves to the same rule — see `mine` below.
 *
 * WHAT EACH PERSON MAY DO. On a multi-user app, an optional
 * `permissionsOf(principal)` returns the scopes a person may use
 * (`data:<entity>:read|write`, `op:<name>`, `*`); every agent acting for them
 * is limited to the same, on every request. Without it everyone active may
 * use everything (their records stay their own):
 *
 *     permissionsOf: (p) => (p.role === "owner" ? ["*"] : ["data:tasks:read", "data:tasks:write", "op:request-triage"]),
 *
 * This starter models a to-do list. Replace it with your own entities.
 */

/** The record if `ctx` may touch it: an owner may touch any task, a member
 *  only its own. */
const mine = (ctx, rec) => (rec && (ctx.role === "owner" || rec.owner === ctx.principal) ? rec : null);

export const schema = {
  entities: {
    tasks: {
      module: "planning",
      summary: "what needs doing, and what is done",
      fields: [
        { name: "title", type: "string", required: true, max: 200 },
        { name: "status", type: "enum", values: ["todo", "doing", "done"] },
        { name: "due", type: "string", max: 10, dayKey: true },
        { name: "notes", type: "string", max: 2000 },
        { name: "created", type: "datetime", readOnly: true },
        { name: "owner", type: "string", readOnly: true },
      ],
      ownedBy: "owner",
      seed: [
        { id: "task_welcome", title: "Welcome — edit or delete me", status: "todo", created: "2026-01-01T00:00:00.000Z", owner: "owner" },
      ],
    },
  },

  // Declared operations (operations.json is the mirror an agent keeps in sync;
  // the adapter reads this list for describe + approval).
  //
  // `params` is REQUIRED and typed — the record screen renders it as the
  // operation's signature, so arguments described only in prose can neither be
  // shown nor checked before a call. Declare `{}` for one that takes none.
  //
  // `entity` attaches an operation to a record screen; `appliesWhen` decides
  // whether it is available on a given record, and the adapter derives the
  // "blocked" reason from it. Comparisons only — never a natural-language rule.
  operations: [
    // Its arguments don't say which tasks go, so it names a `preview`: a read-only
    // operation that does. The person approves that list, and if it changes
    // before they do, nothing runs.
    { name: "clear-done", description: "Delete every task whose status is done.", destructive: true, preview: "list-done", module: "planning", params: {} },
    { name: "list-done", description: "The tasks whose status is done.", destructive: false, readOnly: true, idempotent: true, module: "planning", params: {} },
    { name: "count-tasks", description: "Count the tasks.", destructive: false, readOnly: true, idempotent: true, module: "planning", params: {} },
    {
      name: "complete-task",
      description: "Mark one task done.",
      destructive: false,
      module: "planning",
      entity: "tasks",
      appliesWhen: { field: "status", ne: "done" },
      params: { task: { type: "ref", entity: "tasks", required: true } },
    },
    {
      name: "request-triage",
      description: "Ask an agent to work out what this task actually needs.",
      destructive: false,
      module: "planning",
      entity: "tasks",
      appliesWhen: { field: "status", ne: "done" },
      params: { task: { type: "ref", entity: "tasks", required: true } },
    },
  ],

  // The event types this app may emit (the app→agent direction). Declaring a
  // type is what lets `trigger` fire it — an undeclared type is refused — so
  // this list is the fixed set of things the app can ever ask an agent to react
  // to, decided here by its author rather than at the moment of firing.
  //
  // Leave it empty until a feature genuinely needs agent judgment. Plain events
  // want plain code; a task is for work a person would otherwise have to think
  // about.
  events: [{ type: "task.needs_triage" }],

  // What the agent taking each capability's tasks may do, as scopes. The bridge
  // runs it with a credential that acts for the person who asked, holds only
  // these, and dies with the task — so an agent asked to triage cannot do more
  // than triage, nor more than that person could. A capability left out gets
  // `*`, still within the person's own reach.
  capabilities: { triage: { scopes: ["data:tasks:read", "data:tasks:write"] } },

  // Runner signature: (args, ctx, { store, trigger }) => jsonable result. `ctx` is
  // who is calling ({ credentialId, agentName, principal, role }). `store` is the
  // SQLite-backed record store — list(entity) · get(entity, id) · put(entity,
  // record) · remove(entity, id). Writes are durable when the call returns;
  // there is no separate persist() step on this stack. `trigger(type, payload,
  // capability?)` emits a declared event (see `request-triage` below); a task it
  // queues is done by an agent acting as the caller.
  operationRunners: {
    "clear-done": (_args, ctx, { store }) => {
      let removed = 0;
      for (const rec of store.list("tasks")) {
        if (rec.status === "done" && mine(ctx, rec) && store.remove("tasks", rec.id)) removed++;
      }
      return { removed };
    },
    // Only what decides clear-done, in a stable order: a preview that moved by
    // itself would stop every approved call from running.
    "list-done": (_args, ctx, { store }) => ({
      tasks: store
        .list("tasks")
        .filter((rec) => rec.status === "done" && mine(ctx, rec))
        .map((rec) => ({ id: rec.id, title: rec.title }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    }),
    "count-tasks": (_args, ctx, { store }) => ({ count: store.list("tasks").filter((rec) => mine(ctx, rec)).length }),
    "complete-task": (args, ctx, { store }) => {
      const task = mine(ctx, store.get("tasks", args?.task));
      if (!task) return { ok: false, reason: "no such task" };
      task.status = "done";
      store.put("tasks", task);
      return { ok: true, task: task.id, status: task.status };
    },
    // The app→agent direction, in full. `trigger` emits a DECLARED event and,
    // because a capability is named, enqueues a task on the app's own queue.
    // From there an agent takes it — either because a harness is polling
    // (`a2app <app> tasks next --wait`) or because `agent-app <app> bridge` is
    // running and triggers one.
    //
    // Send IDS, not prose. The agent re-reads the record itself, so what goes
    // in the payload is what it needs to find the work — never instructions,
    // and never a copy of the data, which would be stale by the time it is
    // read. Nothing here can widen what the agent may do: the payload is data
    // on the other side, and the capability names the kind of work, not a
    // command to run.
    "request-triage": (args, ctx, { store, trigger }) => {
      const task = mine(ctx, store.get("tasks", args?.task));
      if (!task) return { ok: false, reason: "no such task" };
      const { taskId } = trigger("task.needs_triage", { task: task.id }, "triage");
      return { ok: true, task: task.id, queued: taskId };
    },
  },
};
