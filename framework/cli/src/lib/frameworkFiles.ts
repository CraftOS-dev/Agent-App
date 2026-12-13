/**
 * App-part validation.
 *
 * These are the declarations that make an app *this* app — the A2App adapter's
 * app part (framework spec 4.1). The gate checks they are present, well-shaped,
 * and internally consistent; a third party emits a compatible app part from the
 * pinned shape, so this validates against that shape, not a reference impl.
 *
 * Consistency is checked here rather than left to runtime because every rule
 * this framework has stated without a gate behind it has drifted in practice.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { moduleNameProblem, operationNameProblem, previewProblems, transportsProblem, validatePredicate, PROTOCOL_TYPES } from "@a2app/rules";
import { readJsonFile } from "./json.js";

export interface FrameworkFileProblem {
  file: string;
  message: string;
}

// Imported, never re-listed: a hand-copied vocabulary drifts the moment the
// protocol adds a type, and this file already depends on @a2app/rules.
const PROTOCOL_TYPE_NAMES = new Set<string>(PROTOCOL_TYPES);

/** The modules a manifest declares, or an empty list when it has none/is unreadable.
 *  Shape problems are reported by {@link validateManifest}; this only reads. */
export function declaredModules(projectDir: string): string[] {
  try {
    const m = readJsonFile(join(projectDir, "manifest.json")) as {
      modules?: { name?: unknown }[];
    };
    return (m.modules ?? []).map((mod) => String(mod?.name ?? "")).filter((n) => n !== "");
  } catch {
    return [];
  }
}

export function validateManifest(projectDir: string): FrameworkFileProblem[] {
  const file = "manifest.json";
  const path = join(projectDir, file);
  if (!existsSync(path)) return [{ file, message: "missing (required framework file)" }];
  let m: Record<string, unknown>;
  try {
    m = readJsonFile(path) as Record<string, unknown>;
  } catch (e) {
    return [{ file, message: (e as Error).message }];
  }
  const problems: FrameworkFileProblem[] = [];
  const req = (k: string): void => {
    if (m[k] === undefined || m[k] === null || m[k] === "") {
      problems.push({ file, message: `missing required key "${k}"` });
    }
  };
  for (const k of ["id", "name", "agentAppVersion", "adapterVersion", "authMode", "modules", "pipeline"]) req(k);
  if (m.authMode !== undefined && m.authMode !== "none" && m.authMode !== "multi-user") {
    problems.push({ file, message: `authMode must be "none" or "multi-user", got ${JSON.stringify(m.authMode)}` });
  }
  // Optional: an app that declares nothing is reached by CLI, then MCP, then HTTP.
  if (m.transports !== undefined) {
    const problem = transportsProblem(m.transports);
    if (problem) problems.push({ file, message: problem });
  }

  // Modules are the organizing unit: the root of describe lists them, and every
  // entity and operation names one. An app with none has no root screen to serve.
  if (m.modules !== undefined) {
    if (!Array.isArray(m.modules)) {
      problems.push({ file, message: "modules must be an array of { name, summary? }" });
    } else if (m.modules.length === 0) {
      problems.push({ file, message: "modules must declare at least one module — the root screen lists them" });
    } else {
      const seen = new Set<string>();
      for (const entry of m.modules as Record<string, unknown>[]) {
        const name = entry?.name;
        if (typeof name !== "string") {
          problems.push({ file, message: `module entry has no name: ${JSON.stringify(entry)}` });
          continue;
        }
        const problem = moduleNameProblem(name);
        if (problem) problems.push({ file, message: problem });
        if (seen.has(name)) problems.push({ file, message: `duplicate module "${name}"` });
        seen.add(name);
      }
    }
  }
  const pipeline = m.pipeline as Record<string, unknown> | undefined;
  if (pipeline && typeof pipeline === "object") {
    for (const k of ["install", "build", "start", "health"]) {
      if (typeof pipeline[k] !== "string" || pipeline[k] === "") {
        problems.push({ file, message: `pipeline.${k} must be a non-empty string` });
      }
    }
  } else if (m.pipeline !== undefined) {
    problems.push({ file, message: "pipeline must be an object with install/build/start/health" });
  }
  return problems;
}

export function validateOperations(projectDir: string): FrameworkFileProblem[] {
  const file = "operations.json";
  const path = join(projectDir, file);
  if (!existsSync(path)) return []; // operations.json is optional for a data-only app
  let parsed: { operations?: unknown };
  try {
    parsed = readJsonFile(path) as { operations?: unknown };
  } catch (e) {
    return [{ file, message: (e as Error).message }];
  }
  if (!Array.isArray(parsed.operations)) {
    return [{ file, message: '"operations" must be an array' }];
  }
  const problems: FrameworkFileProblem[] = [];
  const seen = new Set<string>();
  const modules = new Set(declaredModules(projectDir));
  for (const raw of parsed.operations as Record<string, unknown>[]) {
    const name = raw.name;
    const unusable = typeof name === "string" ? operationNameProblem(name) : `invalid op name: ${JSON.stringify(name)}`;
    if (typeof name !== "string" || unusable !== null) {
      problems.push({ file, message: unusable ?? `invalid op name: ${JSON.stringify(name)}` });
      continue;
    }
    if (seen.has(name)) problems.push({ file, message: `duplicate op name: ${name}` });
    seen.add(name);
    if (typeof raw.destructive !== "boolean") {
      problems.push({ file, message: `${name}: "destructive" (boolean) is required` });
    }

    // Every operation appears on exactly one screen. One that names no module,
    // or a module the manifest never declared, is unreachable by the walk.
    //
    // The resolve check is NOT skipped when no modules are readable. An empty set
    // means the manifest is missing, unreadable, or declares none — in every one
    // of those cases the operation's module genuinely does not resolve, and
    // treating "nothing to check against" as "nothing wrong" is how an app ships
    // with an unreachable operation surface.
    if (typeof raw.module !== "string" || raw.module === "") {
      problems.push({ file, message: `${name}: "module" is required — which screen this operation appears on` });
    } else if (!modules.has(raw.module)) {
      problems.push({
        file,
        message: `${name}: module "${raw.module}" is not declared in manifest.json (declared: ${[...modules].join(", ") || "none readable"})`,
      });
    }

    // Typed params are what the record screen renders as the signature. Prose
    // inside `description` can be neither rendered nor checked before a call.
    if (raw.params === undefined || raw.params === null || typeof raw.params !== "object" || Array.isArray(raw.params)) {
      problems.push({
        file,
        message: `${name}: "params" is required and must be an object of typed parameters (declare {} if it takes none)`,
      });
    } else {
      for (const [param, spec] of Object.entries(raw.params as Record<string, unknown>)) {
        if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
          problems.push({ file, message: `${name}.params.${param}: must be an object with a "type"` });
          continue;
        }
        const type = (spec as Record<string, unknown>).type;
        if (typeof type !== "string" || !PROTOCOL_TYPE_NAMES.has(type)) {
          problems.push({
            file,
            message: `${name}.params.${param}: "type" must be one of the protocol types, got ${JSON.stringify(type)}`,
          });
        }
      }
    }

    if (raw.appliesWhen !== undefined) {
      if (typeof raw.entity !== "string" || raw.entity === "") {
        problems.push({
          file,
          message: `${name}: "appliesWhen" needs an "entity" — there is no record to evaluate the condition against`,
        });
      }
      for (const message of validatePredicate(raw.appliesWhen, `${name}.appliesWhen`)) {
        problems.push({ file, message });
      }
    }
  }
  for (const message of previewProblems(parsed.operations as Record<string, unknown>[])) problems.push({ file, message });
  return problems;
}

/** Required top-level sections of the app's manual, which every agent reads
 *  first (`describe/manual`): what each module is for, and the recipes and rules
 *  for working the app. Entities and operations are not listed there: the
 *  screens show them, and a copy would only go stale. */
const AGENT_APP_SECTIONS = ["Modules", "Conventions"];

/** The two-part spec: Part A (SRS — what must exist, walk-verify drives it) then
 *  Part B (Technical Specification — how it is built, with the Quality
 *  Conformance decision record). `## Changes` is the only section absent here:
 *  the first modification creates it. */
const PART_A_SECTIONS = [
  "Introduction",
  "Approval",
  "Product Description",
  "Features",
  "Non-Functional Requirements",
  "Data Requirements",
  "External Interfaces",
  "Out of Scope",
  "Quality of Life",
];
const REQUIREMENTS_SECTIONS = [
  ...PART_A_SECTIONS,
  "System Overview",
  "UI Design",
  "Quality Conformance",
  "Conventions and overrides",
  "Process Flows",
  "Operations Design",
];

/**
 * A heading line's level and the section it is, or null for another line. A spec
 * may be written in any language: the section a heading stands for is then named
 * in a comment on it, `## Funktionen <!-- a2app: Features -->`.
 */
function headingOf(line: string): { level: number; name: string; title: string } | null {
  const h = /^(#{1,3})\s+(.*)/.exec(line);
  if (h === null) return null;
  const marked = /<!--\s*a2app:\s*(.*?)\s*-->/.exec(h[2]!);
  const title = h[2]!.replace(/<!--.*?-->/g, "").trim();
  return { level: h[1]!.length, name: (marked?.[1] ?? title).toLowerCase(), title };
}

/** Where Part B begins: the template's plain line, or the same named in a comment. */
const PART_B = /^PART B\b|<!--\s*a2app:\s*PART B\s*-->/;

/** The template's fill markers. A spec still carrying one is not authored:
 *  the gate refuses it by name so a half-filled template can never reach
 *  verification, let alone the user. */
const TEMPLATE_MARKER = /<REPLACE:/;

function checkMarkdownSections(
  projectDir: string,
  file: string,
  sections: string[],
): FrameworkFileProblem[] {
  const path = join(projectDir, file);
  if (!existsSync(path)) return [{ file, message: "missing (required framework file)" }];
  const src = readFileSync(path, "utf8");
  const headings = new Set(src.split("\n").flatMap((l) => headingOf(l)?.name ?? []));
  const problems: FrameworkFileProblem[] = [];
  for (const section of sections) {
    if (![...headings].some((h) => h.startsWith(section.toLowerCase()))) {
      problems.push({ file, message: `missing required section "## ${section}" (in another language: \`## … <!-- a2app: ${section} -->\`)` });
    }
  }
  return problems;
}

/** The body lines of the first heading (any level, `#`–`###`) whose title
 *  starts with `section`, up to the next heading of the same or a higher
 *  level. Deeper subheadings and their bodies belong to the section —
 *  Features keeps its "### Module: <name>" groups, and a `###` section like
 *  Approval is addressable on its own. */
function sectionBody(src: string, section: string): string[] {
  const lower = section.toLowerCase();
  const out: string[] = [];
  let level = 0;
  for (const line of src.split("\n")) {
    const h = headingOf(line);
    if (h) {
      if (level > 0 && h.level <= level) break;
      if (level === 0 && h.name.startsWith(lower)) level = h.level;
      continue;
    }
    if (level > 0) out.push(line);
  }
  return out;
}

const LIST_ITEM = /^\s*[-*]\s+(.*\S)/;

export function validateAgentAppDoc(projectDir: string): FrameworkFileProblem[] {
  return checkMarkdownSections(projectDir, "AGENT_APP.md", AGENT_APP_SECTIONS);
}

export function validateRequirementsDoc(projectDir: string): FrameworkFileProblem[] {
  const file = join("reference", "requirements.md");
  const problems = checkMarkdownSections(projectDir, file, REQUIREMENTS_SECTIONS);
  // Content checks are skipped when sections are already missing — a second
  // problem derived from the first buries the real cause.
  if (problems.length > 0) return problems;
  const src = readFileSync(join(projectDir, file), "utf8");

  // An unauthored spec is refused before any content check: markers mean the
  // creator has not written this app's spec yet, and every downstream check
  // would only re-report that one fact in fragments.
  const markers = src.split("\n").filter((l) => TEMPLATE_MARKER.test(l)).length;
  if (markers > 0) {
    return [{
      file,
      message: `${markers} template placeholder(s) <REPLACE: …> remain — the spec is not authored; write Part A, get the user's approval, then Part B (creator skill)`,
    }];
  }

  // Features must carry at least one checkable statement, not just the heading:
  // walk-verify is an agent driving the app against these items one by one, and
  // an empty list would let a build claim "verified" with nothing verified.
  const features = requirementsFeatures(projectDir);
  if (features.length === 0) {
    problems.push({
      file,
      message: 'section "## Features" has no list items — each feature must be a checkable capability statement for walk-verify to drive',
    });
  }

  // Feature IDs (F-<MOD>-n) are how tasks and defect reports cite the spec; a
  // duplicated ID makes every citation ambiguous. IDs are a convention, not a
  // mandate — only duplicates fail, never absence.
  const ids = features.flatMap((f) => f.match(/\bF-[A-Z0-9]+-\d+\b/g) ?? []);
  const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (dupes.length > 0) {
    problems.push({ file, message: `duplicate Feature ID(s): ${dupes.join(", ")} — every citation of these is ambiguous` });
  }

  // Part A is frozen by an approval that actually happened; the record of it
  // is one dated line. A spec that cannot say when it was approved was not.
  if (!sectionBody(src, "Approval").some((l) => l.trim() !== "")) {
    problems.push({
      file,
      message: 'section "### Approval" is empty — record the user\'s approval of Part A (date) before building',
    });
  }

  // Scope nobody bounded is scope the builder invents — the documented failure
  // mode of every requirement-expanding agent. "- None declared." is honest and
  // passes; an absent decision does not.
  if (!sectionBody(src, "Out of Scope").some((l) => LIST_ITEM.test(l))) {
    problems.push({
      file,
      message: 'section "## Out of Scope" has no items — list the exclusions (exhaustive), or state "- None declared."',
    });
  }

  // A UI Design section that says nothing is a screen nobody designed.
  if (!sectionBody(src, "UI Design").some((l) => l.trim() !== "")) {
    problems.push({
      file,
      message: 'section "## UI Design" is empty — record the design system, layout, and each screen\'s primary object, primary action, states, and narrow-width behavior',
    });
  }

  // Quality Conformance is where the Quality Standard becomes this app's
  // decisions: one entry per standard section, Q1–Q18. A missing entry is a
  // quality area nobody decided — the exact hole the verifier keeps finding
  // in code instead of in the spec.
  const qNumbers = new Set(
    sectionBody(src, "Quality Conformance")
      .flatMap((l) => [...l.matchAll(/\*\*Q(\d+)\b/g)].map((m) => Number(m[1]))),
  );
  const missingQ = Array.from({ length: 18 }, (_, i) => i + 1).filter((n) => !qNumbers.has(n));
  if (missingQ.length > 0) {
    problems.push({
      file,
      message: `section "## Quality Conformance" is missing entr${missingQ.length === 1 ? "y" : "ies"} ${missingQ.map((n) => `Q${n}`).join(", ")} — every standard section gets this app's decision (or N/A with the reason)`,
    });
  }
  return problems;
}

/** The "## Features" list items: the checkable capability statements a
 *  walk-verify agent drives one by one, including those grouped under
 *  "### Module: <name>" subheadings. */
export function requirementsFeatures(projectDir: string): string[] {
  const path = join(projectDir, "reference", "requirements.md");
  if (!existsSync(path)) return [];
  return featureItems(readFileSync(path, "utf8"));
}

function featureItems(src: string): string[] {
  const out: string[] = [];
  for (const line of sectionBody(src, "Features")) {
    const m = line.match(LIST_ITEM);
    if (m) out.push(m[1]!);
  }
  return out;
}

/** The spec's path inside an app, `/`-separated. */
export const REQUIREMENTS_DOC = "reference/requirements.md";

/**
 * The spec split where Part B begins: the template's plain `PART B —` line,
 * else the first Part B heading. Part A is everything before it — what the
 * person reviews and approves before anything is built.
 */
export function splitRequirements(src: string): { partA: string; partB: string } {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let at = lines.findIndex((l) => PART_B.test(l));
  if (at < 0) at = lines.findIndex((l) => headingOf(l)?.name.startsWith("system overview") === true);
  if (at < 0) at = lines.length;
  return { partA: lines.slice(0, at).join("\n"), partB: lines.slice(at).join("\n") };
}

/**
 * Part A checked on its own, so it can be reviewed before Part B exists: its
 * sections, no placeholders (the approval line excepted — writing it is what
 * approval does), at least one feature, no duplicate Feature IDs, and a
 * bounded Out of Scope. The gate re-checks all of it, with Part B.
 */
export function partAProblems(src: string): string[] {
  const { partA } = splitRequirements(src);
  const headings = partA.split("\n").flatMap((l) => headingOf(l)?.name ?? []);
  const missing = PART_A_SECTIONS.filter((s) => !headings.some((h) => h.startsWith(s.toLowerCase())));
  if (missing.length > 0) return missing.map((s) => `Part A is missing the section "${s}"`);

  const markers = withApproval(partA, "").split("\n").filter((l) => TEMPLATE_MARKER.test(l)).length;
  if (markers > 0) return [`${markers} template placeholder(s) <REPLACE: …> remain in Part A — write it in full before the review`];

  const problems: string[] = [];
  const features = featureItems(partA);
  if (features.length === 0) problems.push('"## Features" has no items — each feature is one checkable statement');
  const ids = features.flatMap((f) => f.match(/\bF-[A-Z0-9]+-\d+\b/g) ?? []);
  const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (dupes.length > 0) problems.push(`duplicate Feature ID(s): ${dupes.join(", ")}`);
  if (!sectionBody(partA, "Out of Scope").some((l) => LIST_ITEM.test(l))) {
    problems.push('"## Out of Scope" has no items — list the exclusions, or "- None declared."');
  }
  return problems;
}

/** What a person reads to decide on Part A in chat: purpose, goals, the
 *  features by module, and what is out. The rest is in the file. */
export function partASummary(src: string): string {
  const { partA } = splitRequirements(src);
  const block = (section: string): string => sectionBody(partA, section).join("\n").trim();
  // sectionBody drops subheadings, and the features read by module.
  const features: string[] = [];
  let inFeatures = false;
  for (const line of partA.split("\n")) {
    const h = headingOf(line);
    if (h) {
      if (h.level <= 2) inFeatures = h.name.startsWith("features");
      else if (inFeatures) features.push(`*${h.title}*`);
      continue;
    }
    if (inFeatures && line.trim() !== "") features.push(line.trimEnd());
  }
  return [
    block("Purpose") !== "" ? `**Purpose:** ${block("Purpose")}` : "",
    block("Scope"),
    ["**Features**", ...features].join("\n"),
    block("Out of Scope") !== "" ? `**Out of scope**\n${block("Out of Scope")}` : "",
  ].filter((part) => part !== "").join("\n\n");
}

/** The spec with its `### Approval` body replaced by `line`. */
export function withApproval(src: string, line: string): string {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const at = lines.findIndex((l) => /^approval\b/.test(headingOf(l)?.name ?? ""));
  if (at < 0) throw new Error('the spec has no "### Approval" section');
  const level = lines[at]!.match(/^#+/)![0].length;
  let end = at + 1;
  while (end < lines.length) {
    const h = headingOf(lines[end]!);
    if ((h && h.level <= level) || PART_B.test(lines[end]!)) break;
    end += 1;
  }
  return [...lines.slice(0, at + 1), ...(line === "" ? [] : [line]), "", ...lines.slice(end)].join("\n");
}

/** The build ledger's path inside an app, `/`-separated. */
export const TASKS_DOC = "reference/tasks.md";

/** `reference/tasks.md` — the build ledger. A build with no ledger cannot show
 *  what it did: every task cites the Feature ID or Part B section it
 *  implements, and completed tasks are the record walk-verify's builder
 *  hand-off rests on. */
export function validateTasksDoc(projectDir: string): FrameworkFileProblem[] {
  const file = TASKS_DOC;
  const path = join(projectDir, file);
  if (!existsSync(path)) {
    return [{ file, message: "missing — derive the task ledger from the approved spec before building (one task per Feature ID or Q-entry)" }];
  }
  const src = readFileSync(path, "utf8");
  const markers = src.split("\n").filter((l) => TEMPLATE_MARKER.test(l)).length;
  if (markers > 0) {
    return [{ file, message: `${markers} template placeholder(s) <REPLACE: …> remain — derive real tasks from the approved spec` }];
  }
  if (!src.split("\n").some((l) => /^\s*[-*]\s+\[[ xX]\]\s+\S/.test(l))) {
    return [{ file, message: 'has no tasks — at least one "- [ ] T-n (F-…): …" item is required; the ledger is how the build shows what it did' }];
  }
  return [];
}

/** Run every framework-file check. */
export function validateFrameworkFiles(projectDir: string): FrameworkFileProblem[] {
  return [
    ...validateManifest(projectDir),
    ...validateOperations(projectDir),
    ...validateAgentAppDoc(projectDir),
    ...validateRequirementsDoc(projectDir),
    ...validateTasksDoc(projectDir),
  ];
}
