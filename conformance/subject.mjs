/**
 * What the outside checks (starter/run.mjs, multi-user/run.mjs) are made of on
 * an app they know nothing about: the app's own describe, read once, and from it
 * an entity to write, values for its required fields and the operations to call.
 *
 * Describe says an operation's arguments and whether it is read-only on an
 * entity's screen, and only its name and `destructive` on a module's. Nothing
 * here guesses past that: what describe does not say is asked of the app in a
 * way that runs nothing, or is a flag.
 */

export const enc = encodeURIComponent;

/** Every byte of a name escaped: the same name, which a server that routes on
 *  the raw path would not find. */
export const escaped = (name) => [...Buffer.from(name, "utf8")].map((b) => `%${b.toString(16).padStart(2, "0").toUpperCase()}`).join("");

/** `--name value` from the command line. */
export const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};

/** A flag the app does not fit is the caller's mistake, not the app's failure. */
export function usage(message) {
  console.error(message);
  process.exit(2);
}

/** …unless the app could not be walked, which is why describe lists it nowhere. */
function unlisted(model, message) {
  if (model.problems.length === 0) return usage(message);
  console.log(`${message}\n\n${model.problems.map((p) => `  [FAIL] ${p}\n`).join("\n")}`);
  process.exit(1);
}

/** `--name '{…}'`. */
export function jsonArg(name, fallback) {
  const text = arg(name);
  if (text === undefined) return fallback;
  try {
    const value = JSON.parse(text);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    /* said below */
  }
  return usage(`--${name} is a JSON object: ${text}`);
}

/* ---------------------------------------------------------------- the model */

/**
 * The app as its describe shows it to this caller. `get(path)` answers
 * `{ status, json }`. `problems` are screens that should have answered and did
 * not: an app nobody can walk has failed, whatever else there is to check.
 */
export async function readModel(get) {
  const problems = [];
  const level = async (path, want) => {
    let r = await get(`/api/_a2app/describe${path}`);
    if (r.json?.truncated > 0) r = await get(`/api/_a2app/describe${path}?all=true`);
    if (r.status === 200 && r.json?.level === want) return r.json;
    problems.push(`describe${path} is the ${want} screen\n    expected: 200 and level "${want}"\n    actual:   ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    return null;
  };

  const who = (await get("/api/_a2app/whoami")).json;
  const scopes = Array.isArray(who?.scopes) ? new Set(who.scopes) : null;
  const may = (scope) => scopes === null || scopes.has("*") || scopes.has(scope);

  const entities = new Map();
  const operations = new Map();
  const root = await level("", "root");
  const modules = (root?.modules ?? []).map((m) => m.name);
  for (const m of root?.modules ?? []) {
    if (m.access === "none") continue;
    const screen = await level(`/${enc(m.name)}`, "module");
    for (const o of screen?.operations ?? []) operations.set(o.name, { name: o.name, module: m.name, destructive: o.destructive === true });
    for (const e of screen?.entities ?? []) {
      // Otherwise nothing of it would be checked, on the word of the one that is wrong.
      if (m.access === "full" && !(may(`data:${e.name}:read`) && may(`data:${e.name}:write`))) {
        problems.push(`whoami and describe agree on what this credential may do\n    expected: data:${e.name}:read and data:${e.name}:write, as module ${m.name} is "full"\n    actual:   ${JSON.stringify(who?.scopes)?.slice(0, 200)}`);
      }
      if (!may(`data:${e.name}:read`)) continue;
      const def = await level(`/${enc(m.name)}/${enc(e.name)}`, "entity");
      if (!def) continue;
      entities.set(e.name, {
        name: e.name,
        module: m.name,
        fields: def.fields ?? {},
        operations: def.operations ?? [],
        ownedBy: def.ownedBy,
        auth: def.auth === true,
        records: `/api/collections/${enc(e.name)}/records`,
        screen: `/api/_a2app/describe/${enc(m.name)}/${enc(e.name)}`,
      });
      for (const o of def.operations ?? []) {
        operations.set(o.name, {
          name: o.name,
          module: m.name,
          entity: e.name,
          destructive: o.destructive === true,
          readOnly: o.readOnly === true,
          params: o.params ?? {},
          preview: o.preview,
        });
      }
    }
  }
  return { modules, entities, operations, scopes, may, problems };
}

/**
 * Whether this is a starter's own model: what it has, it is held to (an app made
 * from a starter is the only one known to count viewers), and its `clear-done`
 * clears only what is done, so it may be run without being named.
 */
export function isStarter(model) {
  const tasks = model.entities.get("tasks");
  const clear = model.operations.get("clear-done");
  return (
    tasks?.module === "planning" &&
    tasks.fields.title?.type === "string" &&
    tasks.fields.title.required === true &&
    clear?.module === "planning" &&
    clear.destructive
  );
}

/** The operation a flag names, or undefined when it is not given; null for
 *  `none`, which leaves its checks out. */
export function namedOp(model, flag, ...aliases) {
  const name = [flag, ...aliases].map((f) => arg(f)).find((v) => v !== undefined);
  if (name === undefined) return undefined;
  if (name === "none") return null;
  return model.operations.get(name) ?? unlisted(model, `--${flag} ${name}: describe lists no such operation (it lists: ${[...model.operations.keys()].join(", ") || "none"})`);
}

/** The parameter that takes a record of `entity`: the one required ref to it. */
export function targetOf(op, entity) {
  const names = Object.entries(op.params ?? {})
    .filter(([, p]) => p.type === "ref" && p.entity === entity && p.required === true)
    .map(([name]) => name);
  return names.length === 1 ? names[0] : null;
}

export const requiredParams = (op) => Object.entries(op.params ?? {}).filter(([, p]) => p.required === true);

/* -------------------------------------------------------------- the subject */

const writable = (fields) => Object.entries(fields).filter(([, f]) => !f.readOnly);
/** Plain text: a day key is a string that takes only a date. */
const isText = (f) => f.type === "string" && f.format === undefined;
/** A field of this length can be filled past its end in one request. */
const CAP = 100_000;
/** Shorter than this, a value could not tell one run's records from another's. */
const ROOM = 24;

/**
 * The entities this caller can write, the best to check with first: a starter's
 * own, then one whose label is required text with a `max`, and so on down to
 * one with no text in it at all. Each says which field to write (`text`), which
 * one a create cannot leave out (`required`) and which has a `max` (`capped`).
 */
export function subjects(model, { may = model.may, prefer = () => false, given = {} } = {}) {
  const named = arg("entity");
  if (named !== undefined && named !== "none" && !model.entities.has(named)) {
    unlisted(model, `--entity ${named}: describe lists no such entity (it lists: ${[...model.entities.keys()].join(", ") || "none"})`);
  }
  if (named === "none") return [];
  const field = arg("field");
  const out = [];
  for (const e of model.entities.values()) {
    if (named !== undefined ? e.name !== named : e.auth || !Object.keys(given).every((n) => n in e.fields)) continue;
    if (!may(`data:${e.name}:read`) || !may(`data:${e.name}:write`)) continue;
    const texts = writable(e.fields).filter(([n, f]) => isText(f) && (n === field || !(n in given)));
    if (field !== undefined && named !== undefined && !texts.some(([n]) => n === field)) {
      usage(`--field ${field}: ${e.name} has no such writable text field (it has: ${texts.map(([n]) => n).join(", ") || "none"})`);
    }
    if (field !== undefined && !texts.some(([n]) => n === field)) continue;
    const worth = ([n, f]) =>
      (n === field ? 100 : 0) + (e.name === "tasks" && n === "title" ? 50 : 0) + (f.required ? 10 : 0) + (f.max === undefined ? 1 : f.max >= ROOM ? 2 : -20);
    const best = [...texts].sort((a, b) => worth(b) - worth(a))[0];
    const text = best?.[0] ?? null;
    const required = text !== null && e.fields[text].required ? text : (writable(e.fields).find(([, f]) => f.required)?.[0] ?? null);
    const capped = [text, ...texts.map(([n]) => n)].find((n) => n !== null && e.fields[n].max > 0 && e.fields[n].max <= CAP) ?? null;
    // No value made here is a file.
    if (writable(e.fields).some(([n, f]) => f.required && f.type === "binary" && !(n in given))) continue;
    out.push({ ...e, text, required, capped, worth: (best ? worth(best) : -50) + (required ? 5 : 0) + (e.name === "tasks" ? 1000 : 0) + (prefer(e) ? 500 : 0) });
  }
  return out.sort((a, b) => b.worth - a.worth);
}

/* ------------------------------------------------------------------- values */

/**
 * Valid records for an entity, from its declared types. `send(method, path,
 * { as, body })` answers `{ status, json }` as `as`; a ref takes a record `as`
 * can already see, or one made for it. `given` (`--fields`) are values for what
 * a type does not say, such as a string that must be an e-mail address; "$n" in
 * one is different in each record, for a value no two may share.
 */
export function filler({ model, send, run, given = {} }) {
  let n = 0;
  const refs = new Map();

  /** Text that says which run wrote it: its end survives a short `max`. */
  const text = (f, label) => {
    const value = `${label} ${run}`;
    return f?.max > 0 && value.length > f.max ? value.slice(-f.max) : value;
  };

  async function value(f, as, above) {
    n += 1;
    switch (f.type) {
      case "string":
        return f.format !== undefined ? new Date().toISOString().slice(0, 10) : text(f, `Check ${n}`);
      case "number":
        return f.max !== undefined && n > f.max ? f.max : n;
      case "boolean":
        return true;
      case "datetime":
        return new Date().toISOString();
      case "enum":
        return f.values?.[0];
      case "list<enum>":
        return f.values?.length ? [f.values[0]] : undefined;
      case "json":
        return { check: run };
      case "ref":
        return reference(f.entity, as, above);
      case "list<ref>": {
        const id = await reference(f.entity, as, above);
        return id === undefined ? undefined : [id];
      }
      default:
        return undefined;
    }
  }

  async function reference(name, as, above) {
    const key = `${name} ${JSON.stringify(as ?? null)}`;
    if (refs.has(key)) return refs.get(key);
    const target = model.entities.get(name);
    if (!target) return undefined;
    let id = (await send("GET", `${target.records}?perPage=1`, { as })).json?.items?.[0]?.id;
    // A required ref to itself, round however many entities, has no first record.
    if (id === undefined && !above.includes(name)) {
      id = (await send("POST", target.records, { as, body: await required(target, as, above) })).json?.id;
    }
    if (id !== undefined) refs.set(key, id);
    return id;
  }

  async function required(entity, as, above = []) {
    const body = {};
    for (const [name, f] of writable(entity.fields)) {
      if (f.required) body[name] = await value(f, as, [...above, entity.name]);
    }
    return body;
  }

  const asGiven = () => {
    n += 1;
    return Object.fromEntries(Object.entries(given).map(([k, v]) => [k, typeof v === "string" ? v.replaceAll("$n", `${run}${n}`) : v]));
  };

  return {
    /** A whole record of `entity`, labelled when it has text to put one in. */
    record: async (entity, label, as) => ({ ...(await required(entity, as)), ...asGiven(), ...(entity.text ? { [entity.text]: text(entity.fields[entity.text], label) } : {}) }),
    /** A change to one: its text, or where it has none, its values again. */
    change: async (entity, label, as) => (entity.text ? { [entity.text]: text(entity.fields[entity.text], label) } : { ...(await required(entity, as)), ...asGiven() }),
    /** The arguments of an operation that takes `record` of `entity`. */
    args: async (op, entity, record, as) => {
      const out = {};
      for (const [name, p] of requiredParams(op)) out[name] = p.type === "ref" && p.entity === entity?.name ? record : await value(p, as, []);
      return out;
    },
  };
}

/** What the guard says of a value a declared type does not take. */
const GUARD = new Set(["unknown_field", "read_only_field", "invalid_number", "invalid_boolean", "invalid_date", "invalid_daykey", "invalid_enum", "not_stored"]);

/**
 * Whether a record was refused for a reason of the app's own, which its declared
 * types do not say: it may want an address in that string, or a password no
 * screen shows. A server that fell over, or that says a value is not of the type
 * it declared, has none.
 */
export const refusedByRule = (r) => [400, 409, 422].includes(r.status) && !GUARD.has(r.json?.code);

/** `--queue-args`, where `"$record"` stands for the record the check made. */
export const withRecord = (args, record) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === "$record" ? record : v]));
