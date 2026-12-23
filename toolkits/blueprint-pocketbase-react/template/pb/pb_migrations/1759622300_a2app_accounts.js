/// <reference path="../pb_data/types.d.ts" />
/**
 * Accounts for a multi-user app (SYSTEM-OWNED — hash-locked in the ownership
 * canon; applied once, before the starter's own migrations).
 *
 * spec/v0_2/auth.md §4: a multi-user app's accounts are the adapter's to keep.
 * On this stack they are records of PocketBase's own `users` auth collection,
 * so the app's collection rules can name the signed-in person
 * (`@request.auth.id`, `@request.auth.role`). This prepares that collection
 * for the adapter, which is the only thing that creates, changes or signs in
 * an account:
 *
 *   login   what a person signs in with; unique, stored trimmed and lower-cased
 *   role    owner (sees and changes every record) or member (only its own)
 *   active  a deactivated account cannot sign in, and its sessions and agents stop
 *
 * PocketBase's own sign-in (password, OTP, OAuth2) is turned off and every rule
 * is locked to superusers, so nobody signs up around the invites and no
 * account is served by the records API. People join by accepting an invite
 * (POST /api/_a2app/invites/{code}) and sign in with POST /api/_a2app/session.
 *
 * Applied on every app: on a single-user one the collection is unused, and
 * locked all the same.
 *
 * Except where the collection is the app's: one that keeps its own accounts
 * (`accounts` in pb/pb_hooks/operations.js), or a single-user app that has rows
 * in it or has removed it. There this changes nothing. On an app with accounts,
 * rows it knows nothing about stop it with a message, since they have no login
 * and their roles are not the adapter's.
 */
migrate(
  (app) => {
    let users;
    try {
      users = app.findCollectionByNameOrId("users");
    } catch (_removed) {
      return;
    }
    const multiUser = $os.getenv("A2APP_AUTH_MODE") === "multi-user";
    if (multiUser && keepsItsOwn()) return;
    if (app.countRecords("users") > 0) {
      if (!multiUser) return;
      throw new Error(
        "this app already has people in PocketBase's `users` collection, and the adapter would turn off the sign-in they use. " +
          "Declare `accounts` in pb/pb_hooks/operations.js to keep them as they are.",
      );
    }
    users.fields.add(new TextField({ name: "login", required: true, max: 254 }));
    users.fields.add(new SelectField({ name: "role", required: true, maxSelect: 1, values: ["owner", "member"] }));
    users.fields.add(new BoolField({ name: "active" }));
    users.addIndex("idx_users_a2app_login", true, "`login`", "");
    // A person signs in with a login, which need not be an email address.
    users.fields.getByName("email").required = false;

    users.passwordAuth.enabled = false;
    users.otp.enabled = false;
    users.oauth2.enabled = false;
    users.mfa.enabled = false;
    users.authRule = null;
    users.manageRule = null;

    users.listRule = "id = @request.auth.id";
    users.viewRule = "id = @request.auth.id";
    users.createRule = null;
    users.updateRule = null;
    users.deleteRule = null;
    app.save(users);
  },
  (app) => {
    let users;
    try {
      users = app.findCollectionByNameOrId("users");
    } catch (_removed) {
      return;
    }
    if (!users.fields.getByName("login")) return; // left alone on the way up
    users.removeIndex("idx_users_a2app_login");
    users.fields.removeByName("login");
    users.fields.removeByName("role");
    users.fields.removeByName("active");
    users.fields.getByName("email").required = true;

    users.passwordAuth.enabled = true;
    users.authRule = "";

    users.createRule = "";
    users.updateRule = "id = @request.auth.id";
    users.deleteRule = "id = @request.auth.id";
    app.save(users);
  },
);

/** Whether the app says it keeps its own accounts. A file that does not load
 *  stops the migration: guessing wrong would lock people out. */
function keepsItsOwn() {
  try {
    if (!$os.stat(`${__hooks}/operations.js`)) return false;
  } catch (_absent) {
    return false;
  }
  return !!require(`${__hooks}/operations.js`).accounts;
}
