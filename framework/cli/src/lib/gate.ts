/**
 * The validation gate and the security gate.
 *
 * Stack-agnostic core: framework files valid → ownership canon (validation-gate
 * item AND the one v1-required security-gate check) → version control → build
 * (manifest pipeline) → toolkit-defined steps (migrations, footguns, ops
 * resolution).
 *
 * Every failure is machine-readable — `{ step, message }` — so an agent fixes it
 * without human interpretation.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { manifestDriftNote, verifySystemHashes } from "./canon.js";
import { validateFrameworkFiles } from "./frameworkFiles.js";
import { DESCRIBE_BUDGET_CHARS, MANUAL_BUDGET_CHARS } from "@a2app/rules";
import { A2AppClient, fetchEntityIndex } from "@a2app/sdk";
import { describeOverruns, walkDescribeBudget } from "./budget.js";
import { clientFor, type Manifest, type Project } from "./project.js";
import { gitAvailable, workTree } from "./repo.js";
import { runShell } from "./shell.js";
import { projectToolkit } from "./toolkit.js";
import { log } from "./log.js";

export interface GateError {
  step: string;
  message: string;
}

/**
 * A step that could NOT run.
 *
 * Distinct from a pass by construction. The whole point of a gate is that
 * "could not check" and "checked and fine" are different outcomes, and a caller
 * reading only an error list cannot tell them apart — which is the failure mode
 * `runGate` already calls out for its own skipped steps. Surfaced in the
 * `validate` output so an agent sees what went unverified.
 */
export interface GateUnchecked {
  step: string;
  reason: string;
}

export interface BudgetGateResult {
  errors: GateError[];
  unchecked: GateUnchecked[];
}

export interface GateOptions {
  /** skip the (slow) build step — used by data-only re-checks */
  skipBuild?: boolean;
  /** the caller has just run `pipeline.install` (install's dependencies step): build without repeating it */
  skipInstall?: boolean;
}

function runStep(errors: GateError[], step: string, fn: () => void): void {
  try {
    fn();
    log.ok(step);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push({ step, message: message.trim().slice(0, 4000) });
    log.error(`${step} failed`);
  }
}

export function runGate(projectDir: string, manifest: Manifest, opts: GateOptions = {}): GateError[] {
  const errors: GateError[] = [];

  runStep(errors, "framework files (present and valid)", () => {
    const problems = validateFrameworkFiles(projectDir);
    if (problems.length > 0) {
      throw new Error(problems.map((p) => `${p.file}: ${p.message}`).join("\n"));
    }
  });

  // Ownership canon FIRST — the one v1-required security-gate check. It must run
  // BEFORE any manifest/toolkit shell executes: the manifest's `pipeline` is
  // canon-covered (except on a toolkit that has the app write its own), so if it
  // was tampered to inject a malicious build/start string, the canon check has
  // to fail the gate before that shell ever runs. A
  // security check that runs after the code it is meant to gate protects nothing.
  runStep(errors, "ownership (system files unmodified)", () => {
    if (!existsSync(join(projectDir, ".a2app", "system-hashes.json")) &&
        !existsSync(join(projectDir, ".lui", "system-hashes.json"))) {
      throw new Error(
        "no ownership canon — run `agent-app toolkit-sync` to record system-file hashes",
      );
    }
    const drift = verifySystemHashes(projectDir);
    const problems = [
      ...drift.modified.map((p) => `modified: ${p}`),
      ...drift.missing.map((p) => `deleted: ${p}`),
      ...drift.added.map((p) => `added: ${p}`),
    ];
    if (problems.length > 0) {
      throw new Error(
        `system-managed files changed outside tooling:\n${problems.join("\n")}\n` +
          "If a toolkit upgrade is intended, run `agent-app toolkit-sync`; agent edits belong in app-owned paths." +
          manifestDriftNote(projectDir, drift),
      );
    }
  });

  // The app keeps its history (Quality Standard Q18): every change committed,
  // and the commit is what walk-verify verifies. Without git the history can
  // be neither kept nor checked, which is said rather than passed over.
  if (gitAvailable()) {
    runStep(errors, "version control (the app is in a git repository)", () => {
      if (workTree(projectDir) === null) {
        throw new Error(
          'not in a git repository — run `agent-app <dir> commit --message "<what and why>"`: it creates the ' +
            "app's repository and commits the app as it stands",
        );
      }
    });
  } else {
    log.warn("UNCHECKED: version control — git is not on PATH, so the app's history can be neither kept nor checked. Install git.");
  }

  if (!opts.skipBuild) {
    runStep(errors, "build (manifest pipeline)", () => {
      if (manifest.pipeline.install && opts.skipInstall !== true) runShell(manifest.pipeline.install, projectDir);
      runShell(manifest.pipeline.build, projectDir);
    });
  }

  // Toolkit-defined steps: migrations replay, known stack footguns, deep
  // operation resolution — whatever this stack needs.
  const tk = projectToolkit(projectDir);
  const steps = tk?.manifest.gate ?? [];
  for (const step of steps) {
    runStep(errors, step.name, () => {
      runShell(step.run, projectDir);
    });
  }

  // Operation resolution — every declared operation reaching a real
  // implementation — is stack-specific and can only run as a toolkit step. It
  // must be reported as UNCHECKED when no step covers it, never passed over in
  // silence: a step a gate cannot run is indistinguishable from one it ran and
  // passed, which is the failure mode gates exist to prevent. Previously this
  // warning fired only when a toolkit declared NO steps at all, so a toolkit
  // with unrelated steps produced a fully green gate with nothing said.
  if (!steps.some((s) => RESOLUTION_STEP.test(s.name))) {
    log.warn(
      "UNCHECKED: operation resolution (every declared operation reaches an implementation) — " +
        "no toolkit gate step covers it. Declare one named e.g. \"operations resolve\" in a2app.toolkit.json.",
    );
  }
  if (steps.length === 0) {
    log.warn(
      "UNCHECKED: migration replay on a fresh database — no toolkit gate steps " +
        "(hand-built or toolkit-less app). Declare gate steps in a2app.toolkit.json to cover them.",
    );
  }

  return errors;
}

/** A toolkit gate step that resolves declared operations to implementations. */
const RESOLUTION_STEP = /operation|ops/i;

/**
 * The describe budget walk (framework spec 5.3 step 7).
 *
 * Separated from {@link runGate} because it needs the app RUNNING: the budget is
 * a property of what the app serves, and only the app knows that. Callers run it
 * after `serve`/`dev`; when the app is unreachable it reports the step as
 * unchecked rather than passed.
 */
export async function runBudgetGate(project: Project): Promise<BudgetGateResult> {
  const step = `describe budget (every level ≤ ${DESCRIBE_BUDGET_CHARS.toLocaleString("en-US")} chars and complete, the manual's Modules and Conventions in its first ${MANUAL_BUDGET_CHARS.toLocaleString("en-US")})`;
  const unchecked = (reason: string): BudgetGateResult => {
    log.warn(`UNCHECKED: ${step} — ${reason}`);
    return { errors: [], unchecked: [{ step, reason }] };
  };

  let client;
  try {
    client = await clientFor(project);
  } catch (err) {
    // Surface the real reason — a stale dev route, for example, arrives here as
    // an EnvError whose message names the remedy, and hiding it behind a
    // generic line would send the agent hunting.
    return unchecked(err instanceof Error ? err.message : "could not build a client for the app");
  }

  let report;
  try {
    report = await walkDescribeBudget(client);
  } catch (err) {
    return unchecked(err instanceof Error ? err.message : String(err));
  }

  if (!report.reachable) {
    return unchecked("the app is not running, so no level could be measured — run `serve` first");
  }
  if (report.overruns.length > 0) {
    log.error(`${step} failed`);
    return {
      errors: [
        {
          step,
          message:
            `${report.overruns.length} problem(s) across ${report.checked} describe level(s): a level too long, a level cut short, or a manual too long:\n` +
            describeOverruns(report),
        },
      ],
      unchecked: [],
    };
  }
  log.ok(`${step} — ${report.checked} level(s)`);
  return { errors: [], unchecked: [] };
}

/**
 * That an app which puts MCP first serves it (spec/v0_2/transports.md §2),
 * checked on the running app: only its adapter knows. A list with MCP further
 * down is fine on an adapter without it, since agents pass it over.
 */
export async function runTransportGate(project: Project): Promise<BudgetGateResult> {
  const declared = project.manifest.transports;
  if (!Array.isArray(declared) || declared[0] !== "mcp") return { errors: [], unchecked: [] };
  const step = "transports (the first one is served)";
  let identity;
  try {
    identity = await (await clientFor(project)).identity();
  } catch {
    identity = null;
  }
  if (identity === null) {
    const reason = "the app is not running, so what it serves could not be read — run `serve` first";
    log.warn(`UNCHECKED: ${step} — ${reason}`);
    return { errors: [], unchecked: [{ step, reason }] };
  }
  if (typeof identity.mcpUrl === "string") {
    log.ok(step);
    return { errors: [], unchecked: [] };
  }
  log.error(`${step} failed`);
  const message = 'manifest.json puts "mcp" first in `transports`, but this app serves no MCP endpoint. Put "cli" or "http" first, or remove the key.';
  return { errors: [{ step, message }], unchecked: [] };
}

/**
 * Who a multi-user app answers (spec/v0_2/auth.md §4, §9), checked on the
 * running app the way a stranger would meet it: sign-in must be on, and no
 * entity may be readable by a request with no session and no credential. That
 * covers a backend's own record routes too, where a public access rule would
 * hand anyone the data whatever the adapter does.
 *
 * Reads only. A write probe could create a record, and the gate does not change
 * the app it checks.
 */
export async function runAccessGate(project: Project): Promise<BudgetGateResult> {
  if (project.manifest.authMode !== "multi-user") return { errors: [], unchecked: [] };
  const step = "multi-user access (sign-in on, nothing readable without it)";
  const unchecked = (reason: string): BudgetGateResult => {
    log.warn(`UNCHECKED: ${step} — ${reason}`);
    return { errors: [], unchecked: [{ step, reason }] };
  };

  let admin;
  try {
    admin = await clientFor(project);
  } catch (err) {
    return unchecked(err instanceof Error ? err.message : "could not build a client for the app");
  }
  const stranger = new A2AppClient({ baseUrl: admin.baseUrl, token: null, agentName: "agent-app validate" });

  const problems: string[] = [];
  try {
    if ((await admin.identity()) === null) return unchecked("the app is not running — run `serve` first");
    const session = await stranger.request("GET", "/api/_a2app/session");
    const code = (session.json as { code?: unknown } | null)?.code;
    if (session.status !== 401 || code !== "sign_in_required") {
      problems.push(
        `sign-in is not on: GET /api/_a2app/session with no session answered ${session.status}` +
          `${typeof code === "string" ? ` ${code}` : ""}, not 401 sign_in_required.`,
      );
    }
    for (const entity of (await fetchEntityIndex(admin)).keys()) {
      const res = await stranger.listRecords(entity, { perPage: 1 });
      if (res.ok) {
        problems.push(
          `anyone can read "${entity}" without signing in (GET /api/collections/${entity}/records answered ` +
            `${res.status}): its access rules must require a signed-in person.`,
        );
      }
    }
  } catch (err) {
    return unchecked(err instanceof Error ? err.message : String(err));
  }

  if (problems.length > 0) {
    log.error(`${step} failed`);
    return { errors: [{ step, message: problems.join("\n") }], unchecked: [] };
  }
  log.ok(step);
  return { errors: [], unchecked: [] };
}
