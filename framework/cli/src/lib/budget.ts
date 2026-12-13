/**
 * The describe budget walk (A2APP-SPEC 1, framework spec 5.3 step 7).
 *
 * Every describe response fits 2,000 characters at any level, for an app of any
 * size. This walks a RUNNING app's own describe — root, then every module, then
 * every entity — and reports each level that does not fit.
 *
 * Why it walks the live surface rather than computing a size from the
 * declarations: the budget is a property of what the app actually serves, and
 * the app is the only thing that knows. A predicted size would drift from the
 * served one the moment an adapter added a field to a level, and the drift would
 * favour a false pass.
 *
 * This is the first budget enforcement in the framework. The budget has been
 * contractual since the first version and was never measured, which is why the
 * reference adapter came to exceed it unnoticed.
 */
import { DESCRIBE_BUDGET_CHARS, MANUAL_BUDGET_CHARS, MANUAL_PATH } from "@a2app/rules";
import type { A2AppClient, DescribeLevel } from "@a2app/sdk";

/**
 * Serialized size of a level, in the units the budget is stated in.
 *
 * Deliberately NOT imported from `@a2app/adapter-core`, which exports the same
 * one-liner. The CLI is a protocol *client*; the adapter is the *server*. Taking
 * a dependency on the served surface to save one line would invert the layering
 * and make the operate client unusable against an app it does not host. The
 * budget constant itself IS shared, from the pure-rules package both sides
 * already depend on — that is the value that must never drift.
 */
function levelSize(level: DescribeLevel): number {
  return JSON.stringify(level).length;
}

export interface BudgetOverrun {
  path: string;
  level: string;
  chars: number;
  /**
   * `size`: the level is longer than the budget. `cut`: the level fits only by
   * leaving entries off, so an agent reading it does not see everything there.
   * `manual`: the manual is longer than an agent reads in one call.
   */
  kind: "size" | "cut" | "manual";
  /** entries left off, for a `cut` */
  truncated?: number;
}

export interface BudgetReport {
  checked: number;
  overruns: BudgetOverrun[];
  /** null when the app served no root level at all (not running, or no adapter) */
  reachable: boolean;
}

/**
 * Walk every level the app serves and measure each one, as an agent reads it.
 *
 * A level that fits only by leaving entries off fails too: the agent reading it
 * does not see what was cut, and every cut costs it a call to find. So the root
 * must list every module, a module every entity and operation it holds, and an
 * entity every operation that acts on it. Modules and entities are enumerated
 * with `?all=true`, so none is skipped because a level above cut it.
 */
export async function walkDescribeBudget(
  client: A2AppClient,
  budget = DESCRIBE_BUDGET_CHARS,
): Promise<BudgetReport> {
  const overruns: BudgetOverrun[] = [];
  let checked = 0;

  const record = (path: string, level: DescribeLevel): void => {
    checked++;
    const chars = levelSize(level);
    const where = path === "" ? "(root)" : path;
    if (chars > budget) overruns.push({ path: where, level: level.level, chars, kind: "size" });
    const truncated = (level as { truncated?: number }).truncated;
    if (typeof truncated === "number" && truncated > 0) overruns.push({ path: where, level: level.level, chars, kind: "cut", truncated });
  };

  const root = await client.describeRoot();
  if (root === null) return { checked: 0, overruns: [], reachable: false };
  record("", root);
  const everyModule = root.truncated ? await client.describe("", { all: true }) : root;
  const modules = everyModule?.level === "root" ? everyModule.modules : root.modules;

  for (const module of modules) {
    // A module the credential cannot reach cannot be measured through it. Skip
    // rather than report a false pass on an empty response.
    if (module.access === "none") continue;

    const level = await client.describe(module.name);
    if (level === null || level.level !== "module") continue;
    record(module.name, level);
    const listing = level.truncated ? await client.describe(module.name, { all: true }) : level;
    if (listing === null || listing.level !== "module") continue;

    for (const entity of listing.entities) {
      const entityLevel = await client.describe(`${module.name}/${entity.name}`);
      if (entityLevel === null) continue;
      record(`${module.name}/${entity.name}`, entityLevel);
    }
  }

  // An agent reads the manual once, at the start, up to its budget: the part it
  // reads must hold the whole of `## Modules` and `## Conventions`. What only
  // some agents need (the work the app queues, long lists) may follow, in its
  // own sections, for `--all`.
  const manual = await client.describe(MANUAL_PATH);
  if (manual !== null && manual.level === "manual" && manual.text !== null && manual.truncated) {
    checked++;
    const whole = await client.describe(MANUAL_PATH, { all: true });
    const full = whole !== null && whole.level === "manual" ? (whole.text ?? "") : "";
    const conventions = full.search(/^## Conventions\s*$/m);
    const after = conventions < 0 ? -1 : full.slice(conventions + 1).search(/^## /m);
    const end = conventions < 0 ? full.length : after < 0 ? full.length : conventions + 1 + after;
    if (end > manual.text.length) overruns.push({ path: MANUAL_PATH, level: "manual", chars: end, kind: "manual" });
  } else if (manual !== null && manual.level === "manual") {
    checked++;
  }

  return { checked, overruns, reachable: true };
}

/** One actionable line per overrun, naming what to do. */
export function describeOverruns(report: BudgetReport, budget = DESCRIBE_BUDGET_CHARS): string {
  return report.overruns
    .map((o) => {
      if (o.kind === "manual") {
        return `  AGENT_APP.md: its intro, ## Modules and ## Conventions run to ${o.chars} chars, and an agent reads the first ${MANUAL_BUDGET_CHARS}. Keep there what every agent needs to work the app (what it is for, its modules, recipes, rules), drop what its screens already show (entity and operation lists), and move what only some agents need (the work the app queues, long lists) into later sections`;
      }
      if (o.kind === "cut") {
        const advice =
          o.level === "root"
            ? "group the modules into fewer areas a person would recognise, so the root lists them all"
            : o.level === "module"
              ? "split this module, or move operations into a sibling module, so every one is listed with its parameters"
              : "move some operations to the module, so the entity lists every one";
        return `  ${o.path} (${o.level}): ${o.truncated} left off to fit ${budget} chars — ${advice}`;
      }
      const advice =
        o.level === "module"
          ? "split this module"
          : o.level === "entity"
            ? "split this entity, or move fields into a related one"
            : "the app has too many modules to list; consolidate them";
      return `  ${o.path} (${o.level}): ${o.chars} chars, budget ${budget} — ${advice}`;
    })
    .join("\n");
}
