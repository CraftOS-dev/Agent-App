/**
 * The walk: `a2app <app> [<path…>] [<operation>] [--params]`.
 *
 * This is the operate client's primary surface (A2APP-SPEC 4.1). Its shape IS
 * describe's hierarchy — one command per screen, arguments naming a location
 * rather than a verb:
 *
 *   a2app ./atlas                                     root
 *   a2app ./atlas sales                               module
 *   a2app ./atlas sales invoices                      entity
 *   a2app ./atlas sales invoices INV-8841             record
 *   a2app ./atlas sales invoices INV-8841 lines       sub-resource
 *   a2app ./atlas sales invoices INV-8841 issue-credit-note --lines ln_2
 *   a2app ./atlas --find credit                       search
 *
 * An operation is invoked in place, at the end of the path that identifies it,
 * because that path is what establishes which operation is meant. There is no
 * global operation namespace here and therefore no global list to carry.
 *
 * Every screen ends by naming the legal next moves. That is not decoration: it
 * is the only navigation aid the surface has, and it is what lets an agent
 * operate an app it has never seen without a help system.
 */
import type {
  DescribeField,
  DescribeLevel,
  DescribeManual,
  DescribeModule,
  DescribeOperation,
  DescribeRecord,
  DescribeRoot,
} from "@a2app/sdk";
import { coerceScalar, flag, positionals, ValuelessFlagError } from "../lib/args.js";
import { UsageError } from "../lib/project.js";
import { cacheDirFor, clientForTarget, connect } from "../lib/target.js";
import { DescribeCache } from "../lib/describeCache.js";
import { transportNotice } from "../lib/transportNotice.js";
import { placeSegment } from "@a2app/rules";
import { log } from "../lib/log.js";

/** Flags the walk itself consumes; everything else is an operation parameter. */
const WALK_FLAGS = new Set(["find", "all", "idempotency-key"]);

export async function run(args: string[], app: string): Promise<number> {
  // `--help`/`-h` are a question, never a path segment or an operation param.
  // The walk deliberately has no help system (A2APP-SPEC §3, framework 5.1): the
  // footer IS the navigation aid. So help does not open a parallel surface — it
  // routes the reflexive gesture back into the walk, teaching the grammar and
  // then showing the very screen the caller is standing on. The header prints
  // first, before any network call, so `a2app <app> --help` still teaches the
  // grammar when the app is down rather than failing silently.
  let help = args.includes("--help") || args.includes("-h");
  if (help) log.raw(helpHeader(app));

  const { client, target, credential } = await connect(app);

  const term = flag(args, "find");
  if (term !== undefined) return renderLevel(await fetchFind(client, term), app);

  // `-h` leaks past positionals() (single dash), and a bare `help` word is a
  // help gesture rather than a location — but only if no real module owns the
  // name, decided once the root is in hand below.
  const typed = positionals(args).filter((s) => s !== "-h");
  // `./tasks` is the place, where a module has a command's name.
  const segments = typed[0]?.startsWith("./") === true ? [typed[0].slice(2), ...typed.slice(1)] : typed;
  const wantAll = args.includes("--all");

  // Discovery is cached against the app's own version markers, so a repeated walk
  // costs one identity probe rather than a fresh descent. Without this the
  // ≤2 round-trip write budget would be spent navigating. Both markers key the
  // cache: schemaVersion does not move for everything describe publishes (an
  // operation's description, for one), so it alone would keep serving text the
  // app has already changed. And describe answers for the caller, so the levels
  // are held per credential: one credential's reach is never shown to another.
  const identity = await client.identity();
  const cache =
    identity === null
      ? null
      : DescribeCache.open(cacheDirFor(target), identity.app.id, identity.schemaVersion, identity.appVersion, credential);

  // Walk down as far as the path goes, one level per segment. Each level is
  // fetched (or read from cache) before the next, because only the level knows
  // what its own children are called — that is what makes the surface
  // self-describing rather than guessable.
  let path = "";
  const walked: string[] = [];
  // The root is the walk of no segments: `--all` reaches it as it reaches any
  // other level.
  let level = await fetchLevel(client, cache, [], wantAll && segments.length === 0);
  if (level === null) return unreachable(app);

  // On every screen, not only the first: an agent that knows a path starts there.
  const notice = transportNotice(identity, target, client.baseUrl);
  if (notice !== null) log.info(notice);

  // A bare `help` first segment is the reflexive gesture, not a location — but a
  // real module named `help` still wins, so nothing an app declares is shadowed.
  // That module-wins rule is why `help` needs no spec-level reservation.
  let walkSegments = segments;
  if (!help && segments[0] === "help" && level.level === "root" && !level.modules.some((m) => m.name === "help")) {
    help = true;
    log.raw(helpHeader(app));
    walkSegments = segments.slice(1);
  }

  for (let i = 0; i < walkSegments.length; i++) {
    const segment = walkSegments[i]!;

    // At a record, a remaining segment is either a sub-resource or an operation
    // to invoke. The record level itself tells us which — no guessing.
    if (level.level === "record") {
      const operation = level.operations.find((o) => o.name === segment);
      // Under help the operation is never invoked: help always means help, so
      // the caller lands on the operation, every parameter in full.
      const module = level.path.split("/")[0]!;
      if (operation) {
        return help
          ? renderLevel(await fetchLevel(client, cache, [module, operation.name], false), app)
          : invokeOperation(client, cache, module, level, operation.name, args, app);
      }
      const relation = (level.relations ?? []).find((r) => r.name === segment);
      if (!relation) {
        return notHere(segment, level, app, path);
      }
    }

    // At a module, a remaining segment may be a module-level operation.
    if (level.level === "module") {
      const operation = level.operations.find((o) => o.name === segment);
      if (operation) {
        cache?.flush();
        return help
          ? renderLevel(await fetchLevel(client, cache, [...walked, segment], false), app)
          : invokeOperation(client, cache, level.path, null, operation.name, args, app);
      }
    }

    const isLast = i === walkSegments.length - 1;
    const next = await fetchLevel(client, cache, [...walked, segment], isLast && wantAll);
    if (next === null) return notHere(segment, level, app, path);
    walked.push(segment);
    path = `${path}${path ? "/" : ""}${segment}`;
    level = next;
  }

  cache?.flush();
  return renderLevel(level, app);
}

/* ------------------------------------------------------------------ fetch */

type Client = Awaited<ReturnType<typeof clientForTarget>>;

/**
 * Levels that may be cached against the app's version markers.
 *
 * ONLY these three. Root, module, and entity are derived from the app's code and
 * model, so the key is complete for them: when either changes the key changes,
 * and until it does they cannot go stale.
 *
 * A record or relation level is derived from DATA. Its operations are marked
 * available or blocked from that record's current values, which change on every
 * write without touching `schemaVersion` — so caching one would show an agent a
 * record screen describing a state the record has left, and it would act on it.
 * That is the exact "never write against a stale schema" failure, one level down.
 */
const CACHEABLE_LEVELS = new Set(["root", "module", "operation", "entity"]);

/** One level, from cache when it is safe to cache, else from the app.
 *  `?all=true` is never cached either: it is the deliberate escape hatch from
 *  truncation and must reflect the app at the moment it is asked. */
async function fetchLevel(
  client: Client,
  cache: DescribeCache | null,
  path: readonly string[],
  all: boolean,
): Promise<DescribeLevel | null> {
  // Encoded, so a name with a slash is not two levels of the cache.
  const key = path.map(encodeURIComponent).join("/");
  if (!all) {
    const hit = cache?.get(key);
    if (hit) return hit;
  }
  const level = await client.describe(path, all ? { all: true } : {});
  if (level !== null && !all && CACHEABLE_LEVELS.has(level.level)) cache?.put(key, level);
  return level;
}

async function fetchFind(client: Client, term: string): Promise<DescribeLevel | null> {
  if (term === "") throw new UsageError("--find needs a term: a2app <app> --find <term>");
  return client.find(term);
}

/* --------------------------------------------------------------- invoking */

/**
 * A flag's value as the operation's declared parameter takes it. A string stays
 * the text typed (a phone number is not a number), a number or a boolean is
 * read as one, and `json` or a list is read as JSON (a list may also be written
 * `a,b,c`). A parameter the operation does not declare is read as before, and
 * the app's guard says whether it belongs.
 */
function asDeclared(raw: string, param: DescribeField | undefined): unknown {
  if (param === undefined) return coerceScalar(raw);
  switch (param.type) {
    case "number":
      return /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(raw.trim()) ? Number(raw) : raw;
    case "boolean":
      return raw === "true" ? true : raw === "false" ? false : raw;
    case "json":
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return raw;
      }
    case "list<ref>":
    case "list<enum>":
      if (raw.trim().startsWith("[")) {
        try {
          return JSON.parse(raw) as unknown;
        } catch {
          return raw;
        }
      }
      return raw === "" ? [] : raw.split(",").map((s) => s.trim());
    default:
      return raw;
  }
}

/**
 * The arguments of an operation call: each `--name value`, read as its declared
 * type, and `--items '[...]'`, a JSON list that runs the operation once per item.
 */
function callArgs(args: string[], declared: Record<string, DescribeField> | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--help" || token === "-h" || !token.startsWith("--")) continue;
    const key = token.slice(2);
    if (WALK_FLAGS.has(key)) {
      i++;
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new ValuelessFlagError(`--${key} has no value. Every flag needs one: --${key} "value".`);
    }
    i++;
    if (key === "items" && (declared === null || declared["items"] === undefined)) {
      let list: unknown;
      try {
        list = JSON.parse(next) as unknown;
      } catch (err) {
        throw new ValuelessFlagError(`--items is not valid JSON: ${(err as Error).message}. Write a list: --items '[{"name":"a"},{"name":"b"}]'`);
      }
      if (!Array.isArray(list)) throw new ValuelessFlagError(`--items is a JSON list, one object per call: --items '[{...},{...}]'`);
      out["items"] = list;
      continue;
    }
    out[key] = asDeclared(next, declared?.[key]);
  }
  return out;
}

/**
 * Invoke an operation at the path that identified it.
 *
 * When the path reached a record, that record is passed as the operation's
 * target so the caller does not repeat an id the path already carries. A
 * destructive operation called by an agent waits for a person: the answer is
 * the link they approve it at, and the same command run again collects the
 * result. Nothing here approves anything.
 */
async function invokeOperation(
  client: Client,
  cache: DescribeCache | null,
  module: string,
  record: DescribeRecord | null,
  operation: string,
  args: string[],
  app: string,
): Promise<number> {
  const declared = record?.operations.find((o) => o.name === operation);
  if (record && declared && declared.available === false) {
    log.error(`"${operation}" is not available on ${record.label ?? record.id}: ${declared.blocked}`);
    return 1;
  }

  // The operation's own level says how each argument is typed. It is cached
  // with the other code-derived levels, so this costs a request once per app
  // version, never once per call.
  const opLevel = await fetchLevel(client, cache, [module, operation], false).catch(() => null);
  cache?.flush();
  const params = callArgs(args, opLevel?.level === "operation" ? (opLevel as DescribeOperation).params : null);
  // The path already named the record, so fill in the parameter that takes it
  // rather than making the caller repeat the id. The record level names that
  // parameter; an explicit flag still wins, so a caller can always be exact.
  if (record && declared?.targetParam && params[declared.targetParam] === undefined) {
    params[declared.targetParam] = record.id;
  }
  const res = await client.callOperation(operation, params);

  if (res.status >= 300) {
    const parsed = res.json as Record<string, unknown> | null;
    const approval = parsed?.["approval"] as { url?: string; status?: string } | undefined;
    if (parsed?.["code"] === "approval_required" && typeof approval?.url === "string") {
      log.raw(`Waiting for a person's approval. Nothing has run yet.`);
      // What the app says the call would do is what the person sees.
      if (parsed["preview"] !== undefined) {
        log.raw(`What it would do now:`);
        log.raw(`  ${JSON.stringify(parsed["preview"])}`);
        const omitted = parsed["previewOmitted"];
        if (omitted !== undefined) log.raw(`  … and ${String(omitted)} more (${String(parsed["previewOperation"])} lists them all)`);
      }
      log.raw(`Send the person this link to approve it: ${approval.url}`);
      log.raw(`Once they approve, it runs. Run the same command again to get its result.`);
      return 1;
    }
    log.error(String(parsed?.["message"] ?? `HTTP ${res.status}`));
    if (parsed && Array.isArray(parsed["results"]) && (parsed["results"] as unknown[]).length > 0) {
      log.raw(`Items before ${String(parsed["item"])} ran: ${JSON.stringify(parsed["results"])}`);
    }
    return 1;
  }
  log.raw(res.body || `(HTTP ${res.status}, ok)`);
  return 0;
}

/* -------------------------------------------------------------- rendering */

/** Print a level, then the moves it says are legal from here. */
function renderLevel(level: DescribeLevel | null, app: string): number {
  if (level === null) return unreachable(app);
  switch (level.level) {
    case "root":
      log.raw(renderRoot(level));
      break;
    case "module":
      log.raw(renderModule(level, app));
      break;
    case "operation":
      log.raw(renderOperation(level, app));
      break;
    case "manual":
      // The manual is read, not walked: its text, then the way back in.
      log.raw(renderManual(level));
      break;
    case "entity":
      log.raw(renderEntityLevel(level, app));
      break;
    case "record":
      log.raw(renderRecord(level, app));
      break;
    case "relation":
      log.raw(
        [`${level.path} — ${level.entity}`, ...level.items.map((i) => `  ${i.id}  ${i.label ?? ""}`.trimEnd())].join(
          "\n",
        ) + truncationNote(level.truncated),
      );
      break;
    case "find":
      log.raw(
        level.matches.length === 0
          ? `No entity, operation, or module matches "${level.term}".`
          : level.matches
              .map((m) => (m.operation ? `  ${m.path} → ${m.operation}` : `  ${m.path}`))
              .join("\n") + truncationNote(level.truncated),
      );
      break;
  }
  log.raw(nextLine(level, app));
  return 0;
}

/** What the root screen says about a module the caller does not have in full.
 *  Anything else the app says is some access, never none: a later app may know a
 *  word this CLI does not. */
const ACCESS_NOTES: Record<string, string> = { full: "", "read-only": "   read-only for you", none: "   no access" };
const PARTIAL_NOTE = "   partial access: whoami lists it";

function renderRoot(level: DescribeRoot): string {
  const width = Math.max(0, ...level.modules.map((m) => m.name.length));
  const rows = level.modules.map((m) => {
    const note = ACCESS_NOTES[m.access] ?? PARTIAL_NOTE;
    const counts = `${m.entities} entit${m.entities === 1 ? "y" : "ies"}, ${m.operations} op${m.operations === 1 ? "" : "s"}`;
    return `  ${m.name.padEnd(width)}  ${(m.summary ?? "").padEnd(40)} ${counts}${note}`.trimEnd();
  });
  return [`${level.app.name ?? level.app.id} — ${level.modules.length} modules`, "", ...rows].join("\n") + truncationNote(level.truncated);
}

/**
 * An operation as the line that runs it, at the path that identifies it.
 *
 * A bare name next to a path invites a guess at how the two combine (`boards
 * list`, `boards.list` at the root), and each wrong guess costs an agent a turn.
 * The line it would have built is printed instead, so the caller copies it.
 */
function invocation(app: string, path: string, operation: string): string {
  return `a2app ${app} ${placeWords(path)} ${word(operation)}`;
}

/** A record's place as command words. Its `path` holds the id as it stands,
 *  which may itself contain a `/` or a `%`, so the id is one word of its own. */
function recordWords(level: DescribeRecord): string {
  const [module = "", entity = ""] = level.path.split("/");
  return [placeSegment(module), entity, String(level.id)].map(word).join(" ");
}

function renderModule(level: DescribeModule, app: string): string {
  const lines = [`${level.path}${level.summary ? ` — ${level.summary}` : ""}`, ""];
  if (level.entities.length > 0) {
    const width = Math.max(...level.entities.map((e) => e.name.length));
    lines.push(...level.entities.map((e) => `  ${e.name.padEnd(width)}  ${e.summary ?? ""}`.trimEnd()));
  }
  if (level.operations.length > 0) {
    lines.push("", "  HERE");
    for (const o of level.operations) {
      // The line that calls it, parameters and all: copied, it runs.
      const call = `${invocation(app, level.path, o.name)} ${o.signature ?? ""}`.trimEnd();
      lines.push(`  ${call}${o.destructive ? "   needs a person's approval" : ""}${o.blocked ? `   blocked: ${o.blocked}` : ""}`);
      if (o.summary) lines.push(`      ${o.summary}`);
    }
    lines.push("", `  An operation's parameters in full: add --help after it.`);
  }
  return lines.join("\n") + truncationNote(level.truncated);
}

/** One operation in full: what it does and what each parameter means. */
function renderOperation(level: DescribeOperation, app: string): string {
  const [module = ""] = level.path.split("/");
  const at = level.entity ? `${module}/${level.entity}/{id}` : module;
  const lines = [`${level.path}${level.description ? ` — ${level.description}` : ""}`, ""];
  lines.push(`  ${invocation(app, at, level.name)} ${level.signature}`.trimEnd());
  const notes = [
    level.destructive ? "needs a person's approval: you get a link to send them" : "",
    level.readOnly ? "read-only" : "",
    level.blocked ? `blocked: ${level.blocked}` : "",
  ].filter(Boolean);
  if (notes.length > 0) lines.push(`      ${notes.join("; ")}`);
  const entries = Object.entries(level.params);
  if (entries.length > 0) {
    const width = Math.max(...entries.map(([n]) => n.length + 2));
    lines.push("", "  PARAMETERS");
    for (const [name, p] of entries) {
      const type = p.values ? p.values.join("|") : p.entity ? `${p.type} -> ${p.entity}` : p.type;
      const marks = [p.required ? "required" : "optional", p.max ? `max ${p.max}` : ""].filter(Boolean).join(", ");
      lines.push(`  ${`--${name}`.padEnd(width)}  ${type}   ${marks}`);
      if (p.description) lines.push(`  ${" ".repeat(width)}  ${p.description}`);
    }
  }
  lines.push("", `  For many in one call: --items '[{...},{...}]', one object of these parameters per call.`);
  return lines.join("\n");
}

/** The app's manual, as written. */
function renderManual(level: DescribeManual): string {
  if (level.text === null) return `${level.app.name ?? level.app.id} has no manual yet. Its screens say what it holds.`;
  // A manual longer than its budget is cut at a section; the rest is one flag away.
  return level.truncated ? `${level.text}\n\n  … ${level.truncated} more characters of the manual (add --all)` : level.text;
}

function renderEntityLevel(level: Extract<DescribeLevel, { level: "entity" }>, app: string): string {
  const entries = Object.entries(level.fields);
  const width = Math.max(0, ...entries.map(([n]) => n.length));
  const fields = entries.map(([name, f]) => {
    const type = f.entity !== undefined ? `->${f.entity}` : f.values ? f.values.join("|") : f.type;
    const marks = [f.required ? "required" : "", f.readOnly ? "read-only" : "", f.max ? `max ${f.max}` : ""]
      .filter(Boolean)
      .join(", ");
    return `  ${name.padEnd(width)}  ${type}${marks ? `   ${marks}` : ""}`;
  });
  const lines = [`${level.path} — ${entries.length} fields`, "", "  FIELDS", ...fields];
  if (level.operations.length > 0) {
    // An entity's operations run at one record's path: the walk reads a word
    // after the entity as an id. So each is shown there, and the parameter that
    // path fills (the one required ref to this entity) is left out of it.
    const entity = level.path.split("/").pop();
    lines.push("", "  HERE");
    for (const o of level.operations) {
      const params = Object.entries(o.params);
      const targets = params.filter(([, p]) => p.type === "ref" && p.entity === entity && p.required === true);
      const target = targets.length === 1 ? targets[0]![0] : null;
      const signature = params
        .filter(([n]) => n !== target)
        .map(([n, p]) => (p.required ? `--${n} <${p.type}>` : `[--${n} <${p.type}>]`))
        .join(" ");
      const line = `  ${invocation(app, `${level.path}/{id}`, o.name)} ${signature}`.trimEnd();
      lines.push(line + (o.destructive ? "   needs approval" : ""));
      if (o.description) lines.push(`      ${o.description}`);
    }
  }
  return lines.join("\n");
}

function renderRecord(level: DescribeRecord, app: string): string {
  const lines = [`${level.path}${level.label ? ` — ${level.label}` : ""}`, ""];
  if (level.operations.length > 0) {
    lines.push("  HERE");
    for (const o of level.operations) {
      lines.push(
        o.available
          ? `  a2app ${app} ${recordWords(level)} ${word(o.name)}${o.destructive ? "   needs approval" : ""}`
          : `  ${o.name}   blocked: ${o.blocked}`,
      );
    }
  }
  if (level.relations && level.relations.length > 0) {
    lines.push("", "  RELATIONS");
    for (const r of level.relations) {
      lines.push(`  ${r.name}  ${r.count ?? "?"} × ${r.entity}`);
    }
  }
  return lines.join("\n");
}

/** Entries dropped to fit the budget are always reported. A silent truncation
 *  reads as a complete answer, which is the one thing it must never do. */
function truncationNote(truncated: number | undefined): string {
  return truncated ? `\n\n  … ${truncated} more (add --all)` : "";
}

/**
 * The footer every screen ends with: the level's own `next`, rendered as
 * commands the caller can run verbatim.
 *
 * `next` is transport-neutral — it names describe paths, because the same field
 * serves HTTP callers. Here they become CLI positionals, so a slash-separated
 * path is split into arguments and the search form becomes its flag. Printing
 * the wire form unchanged would hand an agent a line that does not run, which is
 * worse than printing nothing: the footer is the one thing it is meant to trust.
 */
/** One word of a command line, quoted when it is more than that: a name or an id
 *  is the app's data, and this is a line to run. A `{placeholder}` is neither.
 *  In single quotes, the one form in which both a POSIX shell and PowerShell read
 *  `$(…)` as text. On Windows no quoting of these holds in cmd too (and PowerShell
 *  loses a `"` on the way to a program), so the caller fills in the id itself. */
function word(text: string): string {
  if (/^(?:[\p{L}\p{N}._:@/=-]+|\{\w+\})$/u.test(text)) return text;
  if (process.platform !== "win32") return `'${text.replaceAll("'", `'\\''`)}'`;
  // PowerShell ends a single-quoted string at a typographic quote too.
  return /["&|<>%\r\n]/.test(text) ? "{id}" : `'${text.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

/** A move's word as it is: an id in one is percent-encoded (transports.md §6.3),
 *  or written by an older app as it stands. */
function plain(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A describe path as command words. Its first segment is a place even where it
 *  has a command's name. */
function placeWords(path: string): string {
  const [first, ...rest] = path.split("/").map(plain);
  return [placeSegment(first!), ...rest].map(word).join(" ");
}

function nextLine(level: DescribeLevel, app: string): string {
  const moves = level.next.map((move) => {
    const search = /^describe\?find=(.*)$/.exec(move);
    if (search) return `a2app ${app} --find ${word(plain(search[1]!))}`;
    // `describe` is the root and `describe/<path>` a place; either may end in
    // `?all=true`, the wire form of the un-truncate escape hatch, which on the
    // CLI is a flag. Printing the query string would offer a line that does not
    // run, on the exact screen where the caller most needs one that does.
    const described = /^describe(?:\/([^?]*))?(?:\?(.*))?$/.exec(move);
    if (described) {
      const target = described[1] ?? "";
      const flag = described[2] === "all=true" ? " --all" : "";
      return `a2app ${app}${target === "" ? "" : ` ${placeWords(target)}`}${flag}`;
    }
    // An action move is `<path> <operation> [args]`; only the path is
    // slash-separated. A move that is a command of the CLI (`data …`) is one.
    const [head, ...rest] = move.split(" ");
    const rendered = [head === "data" ? head : placeWords(head!), ...rest.map((w) => word(plain(w)))].join(" ");
    return `a2app ${app} ${rendered}`.trimEnd();
  });
  return ["", "  → " + moves.join("\n  → ")].join("\n");
}

/**
 * The one thing help teaches that a screen cannot: the grammar of the walk
 * itself — that the path names a place and the last word acts there. It is not a
 * command list (the surface has none by design) and it is not a separate mode;
 * the caller's own screen prints directly beneath it, so `--help` answers "how
 * do I read this?" in place rather than sending them somewhere else. `app` is
 * echoed into every line so each is a command that runs verbatim.
 */
function helpHeader(app: string): string {
  // The app path varies in length, so the description column is aligned to the
  // widest form rather than a fixed stop — otherwise a long path collides with
  // its own gloss.
  const rows: [string, string][] = [
    [`a2app ${app} manual`, "the app's manual: read it first"],
    [`a2app ${app}`, "the app's modules (root)"],
    [`a2app ${app} <module>`, "a module's entities and operations"],
    [`a2app ${app} <module> <entity>`, "an entity's fields and operations"],
    [`a2app ${app} <module> <entity> <id>`, "one record, and what it allows now"],
    [`a2app ${app} <path…> <operation> [--param …]`, "invoke, where the path identifies it"],
    [`a2app ${app} <path…> <operation> --help`, "one operation, every parameter in full"],
    [`a2app ${app} --find <term>`, "search names, get locations"],
  ];
  const width = Math.max(...rows.map(([form]) => form.length));
  return [
    `a2app is a walk: each argument names a place in the app; the last word runs an operation there.`,
    ...rows.map(([form, gloss]) => `  ${form.padEnd(width)}  ${gloss}`),
    ``,
    `Every screen ends with "→": the moves that are legal from where you stand. This screen:`,
    ``,
  ].join("\n");
}

function unreachable(app: string): number {
  log.error(`No describe surface at ${app}. Is the app running and does it carry an adapter?`);
  return 1;
}

/** A segment that is not a child of where we stand. The level already knows its
 *  own children, so the correction is exact rather than a guess. */
function notHere(segment: string, level: DescribeLevel, app: string, path: string): number {
  const here = path === "" ? "the app root" : path;
  log.error(`"${segment}" is not here (${here}).`);
  log.raw(nextLine(level, app));
  return 1;
}
