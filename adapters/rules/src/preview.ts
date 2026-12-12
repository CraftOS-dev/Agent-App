/**
 * Previews (spec/v0_2/approvals.md §3): a destructive operation may name a
 * read-only one that says what it would do. The adapter shows the answer when it
 * asks for approval, and holds the approval to it.
 *
 * The rules are here so the gate refuses, at build time, exactly what an adapter
 * would refuse to serve.
 */

/** What a preview declaration is checked against. */
export interface PreviewOperation {
  name?: unknown;
  destructive?: unknown;
  readOnly?: unknown;
  preview?: unknown;
  params?: unknown;
}

type Params = Record<string, { type?: unknown; required?: unknown } | undefined>;

/** Every problem with the previews these operations name, as `<operation>: …`. */
export function previewProblems(operations: readonly PreviewOperation[]): string[] {
  const problems: string[] = [];
  const byName = new Map(operations.map((o) => [o.name, o]));
  for (const o of operations) {
    if (o.preview === undefined) continue;
    const at = `${String(o.name)}: preview`;
    if (typeof o.preview !== "string" || o.preview === "") {
      problems.push(`${at} is the name of a read-only operation, got ${JSON.stringify(o.preview)}`);
      continue;
    }
    if (o.destructive !== true) problems.push(`${at} is for a destructive operation: nothing else is approved`);
    const target = byName.get(o.preview);
    if (target === undefined) {
      problems.push(`${at} names "${o.preview}", which is not declared`);
      continue;
    }
    // It runs before anyone has approved anything, so it must change nothing.
    if (target.readOnly !== true || target.destructive === true) {
      problems.push(`${at} names "${o.preview}", which must be readOnly and not destructive`);
    }
    // It is run with the call's own arguments, so it can ask for nothing else.
    const own = params(o);
    for (const [name, param] of Object.entries(params(target))) {
      const given = own[name];
      if (given === undefined) problems.push(`${at} "${o.preview}" takes "${name}", which ${String(o.name)} does not`);
      else if (given.type !== param?.type) problems.push(`${at} "${o.preview}" takes "${name}" as ${String(param?.type)}, ${String(o.name)} as ${String(given.type)}`);
      else if (param?.required === true && given.required !== true) problems.push(`${at} "${o.preview}" requires "${name}", which ${String(o.name)} leaves optional`);
    }
  }
  return problems;
}

function params(o: PreviewOperation): Params {
  return o.params !== null && typeof o.params === "object" ? (o.params as Params) : {};
}
