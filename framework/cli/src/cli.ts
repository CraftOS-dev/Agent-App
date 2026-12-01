#!/usr/bin/env node
/**
 * The framework's two CLIs, one dispatcher.
 *
 * Spec section 5.1 splits the command set across two binaries, on scope:
 *
 *   agent-app   build / evolve / manage — the framework. Needs the app's files.
 *   a2app       operate — the A2App protocol client, and nothing more.
 *
 * The split exists because A2App is operate-only: the binary carrying the
 * protocol's name must carry exactly the protocol, so that a third party
 * implementing A2App ships that client and is not led to believe conformance
 * requires `scaffold` or `promote`. Both are machine-first (the split is
 * framework-vs-protocol, NOT human-vs-agent) and share one exit-code contract:
 *   0 success · 1 rejected (gate/guard) · 2 usage error · 3 app unreachable.
 * On success the machine-readable result is on stdout; diagnostics go to stderr.
 *
 * Each binary knows the other's commands and redirects by name, so the one fact
 * this split adds is taught at the moment it is needed rather than surfacing as
 * "Unknown command".
 */
import { readFileSync } from "node:fs";
import { A2AppUnreachableError, PROTOCOL_VERSION } from "@a2app/sdk";
import { EnvError, UsageError } from "./lib/project.js";
import { ValuelessFlagError } from "./lib/args.js";
import { log } from "./lib/log.js";
import { SourceUnreachableError } from "./lib/packageErrors.js";

/** This package's version, read from its own package.json (dist/ sits beside it). */
export const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** Which binary owns a command. */
export type Surface = "agent-app" | "a2app";

/**
 * Whether a command addresses ONE app or the machine's set of apps.
 *
 * "app" commands take the app as their first positional (spec 5.1); "registry"
 * commands take no app and stand alone. The set of registry commands is closed —
 * a command that acts on an app is never added to it, because that is what lets
 * the parser treat the first positional as an app unconditionally.
 */
export type Scope = "app" | "registry";

interface CommandMeta {
  summary: string;
  surface: Surface;
  scope: Scope;
  /** Verb arguments shown in usage, after `<binary> <app> <verb>`. */
  args?: string;
}

const COMMANDS: Record<string, CommandMeta> = {
  // agent-app — the framework: build, evolve, and manage Agent Apps.
  scaffold: {
    summary: "Scaffold a new Agent App on a blueprint (`agent-app blueprints` lists them): framework files + ownership canon",
    surface: "agent-app",
    scope: "app",
    args: "--blueprint <id> [--name <name>] [--port <n>] [--auth-mode none|multi-user] [--transport cli|mcp|http] [--checkpoints ui|chat]",
  },
  import: {
    summary: "Install this folder in place through the install pipeline (untrusted): credentials, data and runtime state dropped, system files re-vendored from a local toolkit, fresh identity + port",
    surface: "agent-app",
    scope: "app",
    args: "[--blueprint <id>] [--name <name>] [--port <n>] [--set KEY=VALUE]… [--no-start] [--open] [--events]",
  },
  export: { summary: "Write the app as a package zip: no credentials, data, runtime state or build output", surface: "agent-app", scope: "app", args: "[--out <file.zip>]" },
  validate: { summary: "Run the validation + security gate", surface: "agent-app", scope: "app" },
  commit: {
    summary: "Commit the app's changes to its own git repository (created if missing): the history walk-verify verifies, and re-verifies from",
    surface: "agent-app",
    scope: "app",
    args: '--message "<what changed and why>"',
  },
  checkpoint: {
    summary:
      "Stop a build for the person: ask the builder's questions, or open Part A of the requirements for review; then record their answer or approval (a harness's build panel shows it, or the builder relays it in chat)",
    surface: "agent-app",
    scope: "app",
    args:
      "ask (--file <questions.json> | --json '<questions>') | review | show | " +
      'answer (--file <answers.json> | --json \'<answers>\' | --text "<reply>" | --changes "<request>" [--part-a <file>]) | ' +
      "approve [--part-a <file>] [--by <where>] | cancel",
  },
  "toolkit-sync": { summary: "Re-vendor system files and re-record the ownership canon", surface: "agent-app", scope: "app" },
  "adapter-sync": { summary: "Deliver/update the A2App adapter (no rebuild)", surface: "agent-app", scope: "app" },
  serve: {
    summary: "Launch the app via its manifest pipeline as a managed background process (health-polled); --install runs the pipeline's install first",
    surface: "agent-app",
    scope: "app",
    args: "[--install] [--open]",
  },
  stop: { summary: "Stop an app launched with `agent-app <app> serve` (--dev stops the dev instance instead)", surface: "agent-app", scope: "app", args: "[--dev]" },
  open: { summary: "Open a running app in a browser (--if-needed opens only when no tab is already on it)", surface: "agent-app", scope: "app", args: "[--if-needed] [--print-only]" },
  bridge: {
    summary: "Watch this app's task queue and trigger an agent harness when work appears (the app→agent direction)",
    surface: "agent-app",
    scope: "app",
    args: "[status|start|stop] [--harness <id>] [--once] [--dry-run]",
  },
  dev: {
    summary:
      "Boot the candidate on a hidden port with a fresh, migration-replayed database; operate commands target it until promote. --install runs the pipeline's install first (a fresh scaffold has no dependencies yet)",
    surface: "agent-app",
    scope: "app",
    args: "[--install]",
  },
  promote: { summary: "Require a fresh gate pass, take the pre-promote backup, apply the new migrations to live, destroy the dev instance", surface: "agent-app", scope: "app" },
  backup: { summary: "Take an explicit backup of the live database", surface: "agent-app", scope: "app" },
  restore: { summary: "Restore a backup (captures current state, rolls back on failure)", surface: "agent-app", scope: "app", args: "[<backup-id>]" },
  owner: { summary: "Print a one-time setup link for an owner account (multi-user apps): how the first owner is created", surface: "agent-app", scope: "app" },
  invite: { summary: "Print a one-time setup link for a new account (multi-user apps)", surface: "agent-app", scope: "app", args: "[--role member|owner]" },
  credential: {
    summary: "List, mint or revoke the agent credentials acting for this app's people (mint prints the token once)",
    surface: "agent-app",
    scope: "app",
    args: "list | mint [--for <login>] [--scopes data:<entity>:read,op:<name>] [--expires 30d] [--name <agent>] | revoke <id>",
  },
  forget: { summary: "Drop an app from the registry, releasing its port (never touches files)", surface: "agent-app", scope: "app", args: "[--force]" },
  remove: {
    summary:
      "Delete an app's files and drop it from the registry; its data and backups are kept first under removed/ in the framework home (needs --yes)",
    surface: "agent-app",
    scope: "app",
    args: "[--yes] [--force]",
  },
  // agent-app registry commands: the machine's set of apps, not one app.
  list: { summary: "List every known Agent App with its port and derived status", surface: "agent-app", scope: "registry" },
  blueprints: { summary: "List the blueprints an app can be scaffolded from, and what each is built with", surface: "agent-app", scope: "registry" },
  global: { summary: "Show the cross-app conventions (GLOBAL_AGENT_APP.md), seeding it on first use", surface: "agent-app", scope: "registry" },
  skills: { summary: "List the framework skills, or install them into a harness (--install <dir>)", surface: "agent-app", scope: "registry" },
  catalogue: {
    summary: "List the marketplace's apps, each marked compatible (or not, and why) without downloading it",
    surface: "agent-app",
    scope: "registry",
    args: "[--search <words>] [--source <marketplace>]",
  },
  inspect: {
    summary: "Stage an app (catalogue id or --from), report what it is and what installing it would do; installs nothing",
    surface: "agent-app",
    scope: "registry",
    args: "<catalogue id> [--source <marketplace>] | --from <zip | folder | github:… | git+…>  [--keep <dir>]",
  },
  install: {
    summary: "Install an app from the marketplace, or --from a zip, folder, GitHub repo or git URL (one pipeline for every source)",
    surface: "agent-app",
    scope: "registry",
    args:
      "<catalogue id> [--source <marketplace>] | --from <zip | folder | github:… | git+…> [--into <dir>] [--name <name>] [--port <n>] " +
      "[--blueprint <id>] [--set KEY=VALUE]… [--no-start] [--open] [--events]",
  },
  // a2app — the A2App protocol client. Operate only; never a build command.
  identity: { summary: "Probe the app's identity document", surface: "a2app", scope: "app" },
  data: {
    summary: "Read/write records; `<app> data schema` lists entities",
    surface: "a2app",
    scope: "app",
    args: 'schema | <entity> [list|get <id>|create|update <id>|delete <id>] [--<field> "…" | <field>="…"]',
  },
  whoami: { summary: "Show the calling credential's grant (scopes)", surface: "a2app", scope: "app" },
  context: { summary: "Show what the user is currently viewing", surface: "a2app", scope: "app" },
  tasks: {
    summary: "Poll/claim/progress/complete the app→agent task queue (no subcommand: the tasks waiting)",
    surface: "a2app",
    scope: "app",
    args:
      '[next [--wait <ms>] [--capability <name>] | get <id> | claim <id> | progress <id> --step "…" [--percent <n>] | ' +
      "complete <id> --summary \"…\" | complete <id> --result '{…}' | complete <id> --reason <code> | cancel <id>]",
  },
  events: { summary: "Poll the app's event log", surface: "a2app", scope: "app" },
  login: {
    summary: "Ask the person to approve this agent in the app; stores the credential it is given (never printed)",
    surface: "a2app",
    scope: "app",
    args: "[--scopes data:<entity>:read,data:<entity>:write,op:<name>] [--expires 30d] [--name <agent>] [--no-browser | --print-only] [--events] | --confirm <code> [--events]",
  },
  logout: { summary: "Revoke and forget this agent's stored credential for the app", surface: "a2app", scope: "app" },
};

/**
 * The first path segments `a2app` keeps for the protocol surface. Everything
 * else in that position is a module name, which is why these eight are forbidden
 * as module names (framework spec 5.1) — a module called `data` would be
 * permanently unreachable, and the build gate rejects one.
 *
 * Kept in lockstep with `RESERVED_PATH_SEGMENTS` in `@a2app/rules`, which the
 * gate checks against; this copy exists so the dispatcher does not have to load
 * the rules package to route a command.
 */
const RESERVED_SEGMENTS = new Set(["data", "identity", "whoami", "context", "tasks", "events", "login", "logout"]);

function isReservedSegment(segment: string): boolean {
  return RESERVED_SEGMENTS.has(segment);
}

const TAGLINE: Record<Surface, string> = {
  "agent-app": "build, evolve, and manage Agent Apps",
  a2app: "operate a running Agent App (the A2App protocol client)",
};

/** How a command is written, for usage and error messages (spec 5.1). */
function shape(surface: Surface, cmd: string, meta: CommandMeta): string {
  const target = surface === "a2app" ? "<app>" : "<dir>";
  return meta.scope === "registry"
    ? `${surface} ${cmd}${meta.args ? ` ${meta.args}` : ""}`
    : `${surface} ${target} ${cmd}${meta.args ? ` ${meta.args}` : ""}`;
}

function usage(surface: Surface): void {
  const other: Surface = surface === "agent-app" ? "a2app" : "agent-app";
  const target = surface === "a2app" ? "<app>" : "<dir>";
  log.raw(`${surface} v${VERSION} — ${TAGLINE[surface]}\n`);
  if (surface === "a2app") {
    // The walk is the surface; the reserved verbs are the exception to it. Show
    // the walk first, because an agent that reads only the first lines should
    // learn to navigate rather than learn a verb table.
    log.raw(`  Usage: ${surface} ${target} [<path…>] [<operation>] [--flags]   (the app comes first)\n`);
    log.raw(`  ${target}                        the app's root screen: its modules`);
    log.raw(`  ${target} <module>               a module's entities and operations`);
    log.raw(`  ${target} <module> <entity>      one entity's fields and operations`);
    log.raw(`  ${target} <module> <entity> <id> one record, and what it allows now`);
    log.raw(`  ${target} … <operation> [--…]    invoke, at the path that identifies it`);
    log.raw(`  ${target} --find <term>          search names, get locations\n`);
    log.raw(`  Every screen ends by naming the legal next moves.\n`);
    // A URL is the whole of connect from the caller's side: the same walk,
    // against an app that is not on this machine. Saying so here is what makes
    // it discoverable without a separate verb to learn.
    log.raw(`  ${target} is a directory, a registered id/name, or an http(s) URL.`);
    log.raw(`  A URL operates a REMOTE app: its identity is verified and pinned, and the`);
    log.raw(`  credential comes from A2APP_TOKEN or the credential store — never from the app.\n`);
    log.raw(`  Reserved (never module names):`);
  } else {
    log.raw(`  Usage: ${surface} ${target} <verb> [args] [--flags]   (the app comes first)\n`);
  }
  const mine = Object.entries(COMMANDS).filter(([, m]) => m.surface === surface);
  for (const [cmd, meta] of mine.filter(([, m]) => m.scope === "app")) {
    log.raw(`  ${target} ${cmd.padEnd(13)} ${meta.summary}`);
  }
  const registry = mine.filter(([, m]) => m.scope === "registry");
  if (registry.length > 0) {
    log.raw(`\n  Across all apps (no app argument):`);
    for (const [cmd, meta] of registry) log.raw(`  ${" ".repeat(target.length)} ${cmd.padEnd(13)} ${meta.summary}`);
  }
  log.raw(`\n  To ${TAGLINE[other]}: ${other} help`);
}

/**
 * Whether a verb's arguments are asking for that verb's usage.
 *
 * This exists because the alternative was destructive. `--help` used to fall
 * through to the command as an ordinary argument, and commands ignore arguments
 * they do not recognise — so `agent-app <dir> scaffold --help` did not print
 * help, it SCAFFOLDED AN APP. A flag that reads as a question must never be
 * answered with a side effect.
 */
function wantsHelp(args: string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

/** One verb's usage: how it is written, and what it does. */
function verbUsage(surface: Surface, cmd: string, meta: CommandMeta): void {
  log.raw(`${shape(surface, cmd, meta)}\n`);
  log.raw(`  ${meta.summary}\n`);
  log.raw(`  All commands: ${surface} help`);
}

/**
 * Parse `<binary> <app> <verb> [args]` (spec 5.1).
 *
 * The first positional is the app, unconditionally — it is never inspected to
 * decide whether it "looks like" a command, so an app directory named `./data`
 * or `./serve` parses correctly. The only commands read from position one are
 * the closed set of registry commands, which take no app at all.
 */
export async function main(surface: Surface): Promise<number> {
  const [, , first, ...rest] = process.argv;
  if (!first || first === "help" || first === "--help" || first === "-h") {
    usage(surface);
    return 0;
  }
  if (first === "version" || first === "--version" || first === "-v") {
    log.raw(JSON.stringify({ [surface]: VERSION, protocol: PROTOCOL_VERSION }));
    return 0;
  }

  // Position one is a verb ONLY for registry commands.
  const asRegistry = COMMANDS[first];
  if (asRegistry?.scope === "registry") {
    if (asRegistry.surface !== surface) return wrongBinary(surface, first, asRegistry, rest);
    if (wantsHelp(rest)) {
      verbUsage(surface, first, asRegistry);
      return 0;
    }
    const mod = (await import(`./commands/${first}.js`)) as { run: (args: string[]) => Promise<number> };
    return mod.run(rest);
  }

  if (first.startsWith("-")) {
    log.error(`Unknown option: ${first}`);
    log.raw(`Usage: ${surface} <app> <verb> [args]  —  the app comes first. Try: ${surface} help`);
    return 2;
  }

  // Everything else: `<app> <verb> [args]`.
  const app = first;
  const name = rest[0];

  // `a2app` is a walk, not a verb table (A2APP-SPEC 4.1). Its first path segment
  // is a module unless it is one of the reserved protocol segments, and a bare
  // app is the root screen rather than a usage error — arriving at an app is the
  // first thing an agent does, and it must land somewhere.
  if (surface === "a2app" && (name === undefined || !isReservedSegment(name))) {
    const walk = (await import("./commands/walk.js")) as { run: (args: string[], app: string) => Promise<number> };
    return walk.run(rest, app);
  }

  if (name === undefined) {
    log.error(`No command given for "${app}".`);
    log.raw(`Usage: ${surface} ${app} <verb> [args]  —  try: ${surface} help`);
    return 2;
  }
  const meta = COMMANDS[name];
  if (meta === undefined) {
    // A verb-first invocation (`agent-app scaffold ./app`) lands here: position
    // one held a verb name and position two the app. Name the mistake and show
    // the correct line — but still reject it. Accepting both orders would mean
    // inspecting position one to guess, which is exactly what spec 5.1 forbids.
    const misplaced = COMMANDS[app];
    if (misplaced !== undefined && misplaced.scope === "app") {
      log.error(`The app comes first: \`${app}\` is a verb, not an app.`);
      log.raw(`Run: ${misplaced.surface} ${name} ${app} ${rest.slice(1).join(" ")}`.trimEnd());
      return 2;
    }
    log.error(`Unknown command: ${name}`);
    log.raw(`Try: ${surface} help`);
    return 2;
  }
  if (meta.scope === "registry") {
    // A registry command addresses every app, so it never takes one.
    log.error(`\`${name}\` acts across all apps and takes no app argument.`);
    log.raw(`Run: ${meta.surface} ${name}`);
    return 2;
  }
  // Right command, wrong binary: name the one that has it. Guessing on the
  // caller's behalf would hide the split instead of teaching it.
  if (meta.surface !== surface) return wrongBinary(surface, name, meta, rest.slice(1), app);

  // `data` is exempt: its flags are record FIELDS, and `help` is a legal field
  // name, so intercepting there would make a column unwritable from the CLI.
  // Every other verb takes a closed set of flags, where `--help` can only be a
  // question.
  if (name !== "data" && wantsHelp(rest.slice(1))) {
    verbUsage(surface, name, meta);
    return 0;
  }

  const mod = (await import(`./commands/${name}.js`)) as {
    run: (args: string[], app: string) => Promise<number>;
  };
  return mod.run(rest.slice(1), app);
}

/** The command exists, on the other binary. Teach the split at the point of the
 *  mistake rather than reporting "unknown command". */
function wrongBinary(surface: Surface, name: string, meta: CommandMeta, args: string[], app?: string): number {
  log.error(`\`${name}\` is an ${meta.surface} command, not ${surface}.`);
  const target = app !== undefined ? `${app} ` : "";
  log.raw(`Run: ${meta.surface} ${target}${name} ${args.join(" ")}`.trimEnd());
  return 2;
}

/** Run a binary's dispatcher and apply the shared exit-code contract. */
export function dispatch(surface: Surface): void {
  main(surface).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      if (err instanceof UsageError || err instanceof ValuelessFlagError) {
        log.error(err.message);
        process.exitCode = 2;
      } else if (err instanceof A2AppUnreachableError || err instanceof SourceUnreachableError) {
        log.error(err.message);
        process.exitCode = 3;
      } else if (err instanceof EnvError) {
        // Environment fault, not a gate rejection: framed and actionable.
        log.error(err.message);
        process.exitCode = 1;
      } else {
        log.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    },
  );
}
