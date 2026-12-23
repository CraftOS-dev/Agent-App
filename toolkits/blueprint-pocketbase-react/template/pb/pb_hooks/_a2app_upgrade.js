/// <reference path="../pb_data/types.d.ts" />
/**
 * Moving an app off the marketplace's kit (SYSTEM-OWNED — hash-locked).
 *
 * Apps built from the marketplace's `blueprint-pocketbase-kit` kept their agent
 * state in PocketBase COLLECTIONS named `_a2app_tasks`, `_a2app_events`,
 * `_a2app_kv` and `_a2app_audit`. This adapter keeps its own in plain TABLES,
 * two of them by the same names with other columns, so on such a database
 * creating them fails and the app cannot start.
 *
 * So before the adapter's tables are made, the old collections are renamed
 * (`_kit_a2app_tasks`, …) with every row in them. Then what is still in use is
 * copied into the new tables: tasks, the event log with its cursors, and the
 * credentials people gave their agents. `ensureStore` does all of it in one
 * transaction, so a start that fails half way leaves the old database as it was.
 * The renamed collections stay: nothing here deletes a row.
 *
 * It runs from `ensureStore` and not from a migration because PocketBase runs
 * `onBootstrap` before it applies migrations. On any other database it finds
 * nothing and does nothing.
 */

const OLD_COLLECTIONS = ["_a2app_tasks", "_a2app_events", "_a2app_kv", "_a2app_audit"];

/** What an old collection is called once it is out of the way. The leading `_`
 *  keeps it out of describe and out of every credential's scopes. */
function asideName(name) {
  return "_kit" + name;
}

/** The old kit's collections in this database: none, except on the first start
 *  after the app moved to this adapter. */
function oldCollections(app) {
  const out = [];
  for (let i = 0; i < OLD_COLLECTIONS.length; i++) {
    try {
      out.push(app.findCollectionByNameOrId(OLD_COLLECTIONS[i]));
    } catch (_absent) {
      /* not this kit's database, or moved already */
    }
  }
  return out;
}

/** Rename the old collections, rows included. */
function moveAside(tx, collections) {
  // SQLite names an index for the whole database. The old ones go with their
  // tables, and so do any this adapter made on them in a start that failed.
  tx.db().newQuery("DROP INDEX IF EXISTS _a2app_tasks_status").execute();
  tx.db().newQuery("DROP INDEX IF EXISTS _a2app_tasks_dedup").execute();
  for (let i = 0; i < collections.length; i++) {
    const col = collections[i];
    col.system = false;
    col.name = asideName(col.name);
    col.indexes = [];
    tx.save(col);
  }
}

/** Every row of an old table, as `shape` reads it; none where it is not there. */
function oldRows(db, name, sql, shape) {
  const there = arrayOf(new DynamicModel({ name: "" }));
  db.newQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name = {:name}").bind({ name: asideName(name) }).all(there);
  if (there.length === 0) return [];
  const out = arrayOf(new DynamicModel(shape));
  db.newQuery(sql.replace("{table}", asideName(name))).all(out);
  return out;
}

/** A stored JSON value, or `fallback` where it is empty or not JSON. */
function parsed(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value === null || value === undefined ? fallback : value;
  } catch (_notJson) {
    return fallback;
  }
}

/**
 * Copy into the adapter's tables what is still in use. `accounts` is the name of
 * the app's accounts collection, or null on an app without accounts.
 *
 * Tasks: all of them, so an app that kept a task's id still finds it. The old
 * kit did not record who asked, so they run as the owner, as they did there.
 * The dedup key is left out: the two kits compute it differently.
 *
 * Events: with their numbers, so a client's cursor means the same place.
 *
 * Credentials: stored there by the same SHA-256 of the token, so an agent keeps
 * working. One for an account the app no longer has is dropped, and so is one a
 * visitor approved for reading, which this adapter has no such person for: that
 * agent asks again. Approval requests and sign-in requests are not copied: they
 * live a day and ten minutes, and the agent's same call opens a new one.
 */
function carryOver(db, appId, accounts) {
  const tasks = oldRows(
    db,
    "_a2app_tasks",
    "SELECT id, event, status, capability, COALESCE(payload, '') AS payload, COALESCE(claim, '') AS claim, COALESCE(progress, '') AS progress, " +
      "COALESCE(result, '') AS result, reason, COALESCE(ask, '') AS ask, deliveries, created_at, updated_at FROM {table} ORDER BY created_at, rowid",
    { id: "", event: "", status: "", capability: "", payload: "", claim: "", progress: "", result: "", reason: "", ask: "", deliveries: 0, created_at: "", updated_at: "" },
  );
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const task = {
      id: t.id,
      app: appId,
      event: t.event || null,
      status: t.status,
      request: { capability: t.capability, payload: parsed(t.payload, {}), principal: null },
      claim: parsed(t.claim, null),
      progress: parsed(t.progress, { step: null, percent: 0 }),
      result: parsed(t.result, null),
      reason: t.reason || null,
      ask: parsed(t.ask, null),
      createdAt: t.created_at,
      updatedAt: t.updated_at,
      dedupKey: null,
      deliveries: Number(t.deliveries) || 1,
    };
    db.newQuery("INSERT OR IGNORE INTO _a2app_tasks (id, status, dedup, body) VALUES ({:id}, {:status}, NULL, {:body})")
      .bind({ id: task.id, status: task.status, body: JSON.stringify(task) })
      .execute();
  }

  const events = oldRows(
    db,
    "_a2app_events",
    "SELECT CAST(seq AS INTEGER) AS seq, id, type, COALESCE(payload, '') AS payload, created_at FROM {table} ORDER BY seq",
    { seq: 0, id: "", type: "", payload: "", created_at: "" },
  );
  for (let i = 0; i < events.length; i++) {
    const v = events[i];
    db.newQuery("INSERT OR IGNORE INTO _a2app_events (seq, id, body) VALUES ({:seq}, {:id}, {:body})")
      .bind({ seq: v.seq, id: v.id, body: JSON.stringify({ id: v.id, app: appId, type: v.type, payload: parsed(v.payload, {}), createdAt: v.created_at }) })
      .execute();
  }

  let grants = 0;
  const nowMs = Date.now();
  const kept = oldRows(db, "_a2app_kv", "SELECT key, COALESCE(value, '') AS value, expires FROM {table} WHERE kind = 'grant'", { key: "", value: "", expires: 0.1 });
  for (let i = 0; i < kept.length; i++) {
    const g = parsed(kept[i].value, null);
    if (g === null || typeof g.credentialId !== "string" || !Array.isArray(g.scopes)) continue;
    if (kept[i].expires > 0 && kept[i].expires < nowMs) continue;
    const owner = (g.principal || "owner") === "owner";
    if (!owner && (accounts === null || g.principalCollection !== accounts)) continue;
    const grant = {
      credentialId: g.credentialId,
      tokenHash: kept[i].key,
      principal: owner ? "owner" : String(g.principal),
      agentName: g.agentName || null,
      scopes: g.scopes,
      createdAt: g.createdAt || new Date(nowMs).toISOString(),
      expiresAt: g.expiresAt || null,
      lastUsedAt: null,
      revokedAt: null,
      task: null,
      admin: false,
    };
    db.newQuery("INSERT OR IGNORE INTO _a2app_grants (credential_id, token_hash, body) VALUES ({:id}, {:hash}, {:body})")
      .bind({ id: grant.credentialId, hash: grant.tokenHash, body: JSON.stringify(grant) })
      .execute();
    grants++;
  }
  return { tasks: tasks.length, events: events.length, credentials: grants };
}

module.exports = { oldCollections: oldCollections, moveAside: moveAside, carryOver: carryOver };
