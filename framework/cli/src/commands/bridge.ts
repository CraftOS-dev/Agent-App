/**
 * agent-app <app> bridge [status|start|stop] [--flags]
 *
 * The app→agent direction, made to actually happen.
 *
 * A2App gives an app a queue it can put work in. Nothing in the protocol makes
 * an agent turn up to take it, because that step is the one part of this that
 * depends on the harness rather than on the app. The bridge is that step: a
 * background service on THIS machine that watches one app's queue, claims what
 * appears, and triggers the harness by whichever route the harness offers —
 * inbound endpoint, headless CLI, gateway, or (when the harness can only poll)
 * by handing over the listen command instead.
 *
 * It is an `agent-app` command, not an `a2app` one, and the split (spec 5.1)
 * decides that by itself: `a2app` is the protocol and nothing else, and this
 * spawns local processes, manages a pid file, and reads a machine's harness
 * configuration. None of that is A2App, and a third party implementing the
 * protocol must not be led to think it is.
 *
 * It is also deliberately opt-in and per-app. Nothing starts a bridge on the
 * user's behalf: a bridge makes an app able to start agent runs, which is a
 * capability a person grants once, knowingly, for an app they chose.
 */
import { existsSync, mkdirSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { flag, flagAll, hasFlag, positionals } from "../lib/args.js";
import { A2AppClient } from "@a2app/sdk";
import {
  bridgeLockPath,
  bridgeLogPath,
  bridgeRecordPath,
  chooseTransport,
  clearBridgeRecord,
  DEFAULT_INTERVAL_MS,
  DEFAULT_TASK_TIMEOUT_MS,
  logTail,
  ensureGateway,
  pumpLoop,
  pumpOnce,
  readBridgeRecord,
  writeBridgeRecord,
  type BridgeContext,
} from "../lib/bridge.js";
import { chooseRoute, harnessesPath, loadHarnesses, selectProfile, type RungReport } from "../lib/harness.js";
import { readDevRecord } from "../lib/instance.js";
import { withLock } from "../lib/lock.js";
import { isPidAlive, killTreeForce, terminateTree, waitForExit } from "../lib/proc.js";
import { clientFor, loadProject, UsageError, type Project } from "../lib/project.js";
import { log } from "../lib/log.js";
import {
  agentWorkLine,
  appCommand,
  inspectAgentWork,
  inspectLocalBridge,
  printLine,
  shellRef,
  tasksPhrase,
  type RunningBridge,
} from "../lib/delivery.js";

/** A bridge that is recorded AND actually alive. A record whose process is gone
 *  is not a running bridge — it is a leftover, and treating it as one would make
 *  `start` refuse forever after a crash. */
function runningBridge(dir: string): RunningBridge | null {
  const rec = inspectLocalBridge(dir).running;
  if (rec === null) return null;
  if (rec.pid === process.pid) return null;
  return rec;
}

/**
 * Where a start would take work from. A background bridge is the hand-off, so
 * it is always the live app (and it refuses to start while dev is up). A
 * one-shot or foreground run follows operate routing: the dev instance while
 * one is recorded, so a change can be tried end to end before it is promoted.
 */
function startTarget(project: Project, detached: boolean): string {
  const dev = detached ? null : readDevRecord(project.dir);
  return dev !== null ? dev.url : project.baseUrl;
}

/**
 * A bridge is already running. That is success only when it takes work from
 * where this start would: a bridge left on a dev instance is alive and still
 * delivers nothing to the live app, and "already running" is how that went
 * unnoticed. Returns the exit code.
 */
async function alreadyRunning(already: RunningBridge, project: Project, detached: boolean, app: string): Promise<number> {
  const target = startTarget(project, detached);
  const restart = `${appCommand(app, "bridge stop")}, then ${appCommand(app, "bridge start")}`;
  if (already.baseUrl === undefined || already.baseUrl === target) {
    // A live pid is not proof: one reused after a reboot looks just like this.
    // Before calling it running, check it is picking work up.
    if (detached) {
      const work = await inspectAgentWork(project.dir, project.manifest.id, project.baseUrl);
      if (work.notPickedUp) {
        log.error(
          `a bridge is recorded as running (pid ${already.pid}), but it has not picked up work waiting ` +
            `${Math.round((work.oldestWaitingMs ?? 0) / 1000)}s; pid ${already.pid} may no longer be the bridge. Restart it: ${restart}`,
        );
        log.raw(JSON.stringify({ ok: false, started: false, alreadyRunning: true, notPickedUp: true, ...already }, null, 2));
        return 1;
      }
    }
    log.ok(`a bridge is already running for this app (pid ${already.pid}, ${already.harness} via ${already.mode})`);
    if (already.baseUrl === undefined) log.info(`an older agent-app started it without recording its target; restart it to record it: ${restart}`);
    log.raw(JSON.stringify({ ok: true, started: false, alreadyRunning: true, ...already }, null, 2));
    return 0;
  }
  // A background restart while dev is up would be refused, so say what comes first.
  const devUp = readDevRecord(project.dir) !== null;
  const fix = !detached
    ? `Stop it first: ${appCommand(app, "bridge stop")}`
    : devUp
      ? `Promote or abandon the dev change (${appCommand(app, "promote")} or ${appCommand(app, "stop --dev")}), then restart it: ${restart}`
      : `Restart it: ${restart}`;
  log.error(
    `a bridge is already running for this app (pid ${already.pid}), but it takes work from ${already.baseUrl}, not ${target}. ${fix}`,
  );
  log.raw(JSON.stringify({ ok: false, started: false, alreadyRunning: true, ...already, target }, null, 2));
  return 1;
}

/** The five rungs as a person needs to read them when nothing worked. */
function explainNoRoute(app: string, ladder: RungReport[]): void {
  log.error(
    `no way to reach an agent harness from here — bi-directional operation is NOT supported for this app right now.`,
  );
  if (ladder.length > 0) {
    log.info("what was tried, deepest integration first:");
    for (const rung of ladder) log.info(`  ${rung.available ? "✓" : "✗"} ${rung.mode.padEnd(10)} ${rung.detail}`);
  }
  log.info(
    `Any one of these fixes it:\n` +
      `  · install a harness with a headless mode (claude, codex, gemini, aider) — nothing else to configure\n` +
      `  · describe your harness in ${harnessesPath()} (an inbound endpoint, a gateway, or its own headless command)\n` +
      `  · or drive it from the harness's side instead: a2app ${shellRef(app)} tasks next --wait 60000`,
  );
}

/** `bridge` with no subcommand: what would happen, and what is happening. */
async function status(args: string[], app: string, project: Project): Promise<number> {
  const loaded = loadHarnesses();
  const selection = await selectProfile(loaded, flag(args, "harness"));
  // Always the live app, even while a dev instance takes operate traffic: the
  // question is whether the app people use will have its work picked up.
  const agentWork = await inspectAgentWork(project.dir, project.manifest.id, project.baseUrl);
  const running = agentWork.running;

  let ladder: RungReport[] = [];
  let mode: string | null = null;
  let transport: string | null = null;
  if (selection.profile !== null) {
    const chosen = await chooseRoute(selection.profile);
    ladder = chosen.ladder;
    mode = chosen.route?.mode ?? null;
    // What a run would operate the app by, from what the app publishes now: an
    // app that is down says nothing, and a guess would be wrong half the time.
    if (chosen.route !== null && chosen.route.mode !== "subscribe") {
      const identity = await new A2AppClient({ baseUrl: project.baseUrl }).identity().catch(() => null);
      if (identity !== null) {
        const credential = identity.protocol !== "0.1";
        transport = chooseTransport(chosen.route, identity, project.manifest.transports, project.baseUrl, { credential }).transport;
      }
    }
  }

  const report = {
    a2app: true,
    app: { id: project.manifest.id, name: project.manifest.name },
    harness: selection.profile === null ? null : { id: selection.profile.id, name: selection.profile.name ?? null },
    why: selection.why,
    mode,
    transport,
    supported: mode !== null,
    ladder,
    running,
    tasksWaiting: agentWork.tasksWaiting,
    agentWork,
    config: existsSync(harnessesPath()) ? harnessesPath() : null,
    profiles: loaded.profiles.map((p) => p.id),
  };

  // The bridge first, then the route a start would take, then the queue.
  const line = agentWorkLine(agentWork, app);
  if (line === null) log.info("no bridge is running for this app");
  printLine(line);
  if (selection.profile === null) log.warn(selection.why);
  else if (mode === null) explainNoRoute(app, ladder);
  else if (mode === "subscribe") log.info(`${selection.profile.id} subscribes — start it to be shown the listen command`);
  else if (running === null) log.info(`bridge start would run ${selection.profile.id} via ${mode}${transport === null ? "" : `, operating the app by ${transport}`} (${selection.why})`);
  const waiting = agentWork.tasksWaiting;
  if (waiting === null) {
    const down = agentWork.queueError === "the app is not answering";
    log.info(`couldn't read the task queue: ${agentWork.queueError ?? "unknown"}${down ? `. Start it: ${appCommand(app, "serve")}` : ""}`);
  } else if (line === null || !line.counted) {
    log.info(`${tasksPhrase(waiting)} waiting`);
  }
  for (const entry of logTail(project.dir)) log.info(`  log: ${entry}`);

  log.raw(JSON.stringify(report, null, 2));
  return 0;
}

/** Re-launch this same CLI as a detached background bridge. */
async function startBackground(passthrough: string[], app: string, project: Project): Promise<number> {
  // Re-check under the lock. The check before the lock keeps the common case
  // cheap; this one is what makes two simultaneous `start`s spawn one bridge
  // rather than two, which would double every delivery.
  const already = runningBridge(project.dir);
  if (already !== null) return alreadyRunning(already, project, true, app);
  mkdirSync(join(project.dir, ".a2app"), { recursive: true });
  const entry = fileURLToPath(new URL("../agent-app.js", import.meta.url));
  const outFd = openSync(bridgeLogPath(project.dir), "a");
  // The child is handed the RESOLVED directory, never the string the caller
  // typed. It runs with its own working directory, so a relative `apps/thing`
  // would resolve against that instead — and the bridge would go looking for an
  // app inside the app.
  //
  // No shell, either: the arguments include user-supplied values, and a shell
  // would reinterpret them. `serve` may use one because a manifest pipeline is
  // a trusted string; nothing on this line is.
  const child = spawn(process.execPath, [entry, project.dir, "bridge", "start", "--foreground", ...passthrough], {
    cwd: project.dir,
    detached: true,
    shell: false,
    stdio: ["ignore", outFd, outFd],
    windowsHide: true,
  });
  let spawnError: Error | null = null;
  child.on("error", (err) => {
    spawnError = err;
  });
  if (child.pid === undefined) {
    log.error(`could not start the bridge${spawnError ? `: ${(spawnError as Error).message}` : ""}`);
    return 1;
  }
  child.unref();

  // The child records itself, so the pid in the file is the process that is
  // really polling — never a parent's guess that survives the child dying at
  // startup. Wait for that record to appear, and report the log if it does not.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const rec = readBridgeRecord(project.dir);
    if (rec !== null && rec.pid === child.pid) {
      log.ok(
        `bridge started (pid ${rec.pid}) — ${rec.harness} via ${rec.mode}, ` +
          `checking ${rec.baseUrl ?? project.baseUrl} every ${rec.intervalMs}ms`,
      );
      log.info(`it keeps running until: ${appCommand(app, "bridge stop")} · log: ${bridgeLogPath(project.dir)}`);
      log.raw(JSON.stringify({ ok: true, started: true, ...rec }, null, 2));
      return 0;
    }
    if (!isPidAlive(child.pid)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  killTreeForce(child.pid);
  clearBridgeRecord(project.dir);
  log.error(`the bridge did not come up — see ${bridgeLogPath(project.dir)}`);
  for (const line of logTail(project.dir, 12)) log.error(`  ${line}`);
  return 1;
}

/** A `--flag <ms>` that must be a number, rejected as a usage error when it is not. */
function millis(args: string[], name: string, fallback: number, floor: number): number {
  const raw = flag(args, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < floor) {
    throw new UsageError(`--${name} takes a number of milliseconds >= ${floor} (got ${raw})`);
  }
  return value;
}

async function start(args: string[], app: string, project: Project): Promise<number> {
  const once = hasFlag(args, "once");
  const dryRun = hasFlag(args, "dry-run");
  const detached = !hasFlag(args, "foreground") && !once && !dryRun;

  // A dry run claims nothing and records nothing, so it may run beside a bridge.
  const already = dryRun ? null : runningBridge(project.dir);
  if (already !== null) return alreadyRunning(already, project, detached, app);

  // Parse every option HERE, before the fork in the road. A background start
  // that only discovered `--interval banana` inside its own detached child
  // would report "the bridge did not come up" and make the caller read a log to
  // find a typo the parent could have named.
  const intervalMs = millis(args, "interval", DEFAULT_INTERVAL_MS, 250);
  const taskTimeoutMs = millis(args, "task-timeout", DEFAULT_TASK_TIMEOUT_MS, 1_000);
  const capabilities = flagAll(args, "capability");
  const harnessFlag = flag(args, "harness");

  const loaded = loadHarnesses();
  const selection = await selectProfile(loaded, harnessFlag);
  if (selection.profile === null) {
    log.error(selection.why);
    log.info(`profiles known here: ${loaded.profiles.map((p) => p.id).join(", ")} · configure more in ${harnessesPath()}`);
    return 1;
  }
  const profile = selection.profile;
  const { route, ladder } = await chooseRoute(profile);

  // Rung 5 — say so plainly. A bridge that "starts" and then delivers nothing
  // is worse than no bridge: the user believes their app can reach an agent.
  if (route === null) {
    explainNoRoute(app, ladder);
    log.raw(JSON.stringify({ ok: false, supported: false, harness: profile.id, ladder }, null, 2));
    return 1;
  }

  // Rung 4 — this harness cannot be triggered, only subscribed to. The
  // framework's half is the listen command; there is nothing to daemonize.
  if (route.mode === "subscribe") {
    const ref = shellRef(app);
    log.ok(`${profile.id} is driven by its own background loop, not by delivery.`);
    log.info(
      `Run this inside the harness (it blocks until a task arrives, claims it, prints it, and exits):\n` +
        `  a2app ${ref} tasks next --wait 60000\n` +
        `Loop it, and report each task with \`a2app ${ref} tasks complete <id> …\`.` +
        (route.hint !== undefined ? `\n${route.hint}` : ""),
    );
    log.raw(
      JSON.stringify(
        { ok: true, started: false, mode: "subscribe", harness: profile.id, listen: `a2app ${ref} tasks next --wait 60000` },
        null,
        2,
      ),
    );
    return 0;
  }

  if (detached) {
    // A background bridge outlives this session and the dev instance. Started
    // while dev is up, it would take work from dev: alive, and delivering
    // nothing to the live app once dev is gone. Trying a change on dev is what
    // `--once` and `--foreground` are for.
    const dev = readDevRecord(project.dir);
    if (dev !== null && !isPidAlive(dev.pid)) {
      // A crashed dev left its record behind. Operate routing refuses a stale
      // record rather than fall back to live, so the bridge could not start
      // either — clearing it is the fix, and it is one command.
      log.error(
        `a dev instance is recorded but no longer running (pid ${dev.pid}). ` +
          `Clear it: ${appCommand(app, "stop --dev")}, then: ${appCommand(app, "bridge start")}`,
      );
      log.raw(JSON.stringify({ ok: false, started: false, reason: "dev_record_stale", dev: dev.url }, null, 2));
      return 1;
    }
    if (dev !== null) {
      log.error(
        `a dev instance is up (${dev.url}), so a background bridge would take work from it, not from the live app. ` +
          `Promote or abandon the change first (${appCommand(app, "promote")} or ${appCommand(app, "stop --dev")}), ` +
          `then: ${appCommand(app, "bridge start")}. To try it on dev: ${appCommand(app, "bridge start --once")}`,
      );
      log.raw(JSON.stringify({ ok: false, started: false, reason: "dev_instance_up", dev: dev.url }, null, 2));
      return 1;
    }
    if (capabilities.length > 0) {
      log.info(`only ${capabilities.join(", ")} tasks will be delivered; others wait in the queue`);
    }
    // Rebuild the child's arguments from what was parsed rather than filtering
    // the original tokens: a token-filter would strip a flag's VALUE if it
    // happened to read like a subcommand, leaving the child a valueless flag.
    const passthrough = ["--interval", String(intervalMs), "--task-timeout", String(taskTimeoutMs)];
    if (harnessFlag !== undefined) passthrough.push("--harness", harnessFlag);
    for (const capability of capabilities) passthrough.push("--capability", capability);
    return withLock(bridgeLockPath(project.dir), () => startBackground(passthrough, app, project));
  }

  // ---- foreground: this process is the bridge ----
  // The app's admin credential: the bridge claims tasks and asks for each
  // one's credential, and hands the harness only the latter.
  const client = await clientFor(project);
  const identity = await client.identity();
  if (identity === null) {
    throw new UsageError(
      `${project.manifest.name} is not answering at ${client.baseUrl}. A bridge polls a RUNNING app — ` +
        `launch it first: ${appCommand(app, "serve")}`,
    );
  }
  // Ask WHO answered, not just whether something did — the same discipline
  // `serve` and `stop` apply to a port. A bridge that polled a stranger holding
  // this port would take that stranger's tasks and start agent runs from them,
  // and every request would look perfectly successful while it did.
  if (identity.app?.id !== project.manifest.id) {
    throw new UsageError(
      `${client.baseUrl} is answering as "${identity.app?.id ?? "an app with no id"}", but this directory is ` +
        `"${project.manifest.id}". Refusing to take work from an app that is not the one addressed — ` +
        `something else is holding that port.`,
    );
  }

  let gatewayPid: number | undefined;
  if (route.mode === "gateway") {
    const up = await ensureGateway(route, project.dir);
    if (!up.ok) {
      log.error(`gateway not available: ${up.detail}`);
      return 1;
    }
    log.ok(up.detail);
    gatewayPid = up.pid;
    // A gateway outlives the run that started it, and only a LONG-RUNNING bridge
    // records its pid (in `.a2app/bridge.json`, for `bridge stop`). A one-shot
    // pass clears that record on the way out, so a gateway it started would be
    // left with nothing tracking it. That is the right behaviour — a gateway is
    // a service, and a cron'd `--once` should reuse it rather than restart it
    // every time — but it must be said, or the process becomes unstoppable by
    // anything except the task manager.
    if ((once || dryRun) && gatewayPid !== undefined) {
      log.warn(
        `this pass started the gateway (pid ${gatewayPid}) and it keeps running after the pass ends — ` +
          `later runs reuse it. \`bridge stop\` only takes down a gateway that a long-running ` +
          `\`bridge start\` owns, so stop this one by its pid when you are done with it.`,
      );
    }
  }

  const ctx: BridgeContext = {
    project,
    client,
    profile,
    route,
    // The prompt addresses the app by resolved directory, not by whatever the
    // caller typed: the harness is a separate process that may start anywhere,
    // and a relative path in its instructions would be a path to somewhere else.
    prompt: {
      appRef: project.dir,
      appName: project.manifest.name,
      appId: project.manifest.id,
      // Only a headless run's end is observable from here, so only a headless
      // run is promised a safety net.
      closesOnExit: route.mode === "headless",
      // `deliverHeadless` runs the child in the app's directory unless the route
      // names its own. Anything reached over HTTP runs wherever it already was,
      // so only the first case may shorten the app's address to `.`.
      cwdIsApp: route.mode === "headless" && (route.cwd === undefined || route.cwd === "app"),
    },
    taskTimeoutMs,
    capabilities: capabilities.length > 0 ? capabilities : null,
    dryRun,
    taskCredentials: identity.protocol !== "0.1",
  };

  let stop = false;
  const stopped = (): boolean => stop;
  const onSignal = (): void => {
    if (stop) return;
    stop = true;
    log.info("stopping after the current task…");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // A dry run records nothing: it claims nothing and runs nothing, so it should
  // not leave a file behind either, however briefly.
  if (!dryRun) {
    writeBridgeRecord(project.dir, {
      pid: process.pid,
      harness: profile.id,
      mode: route.mode,
      intervalMs,
      startedAt: new Date().toISOString(),
      baseUrl: client.baseUrl,
      // So status can tell work this bridge skips from work it is not reaching.
      ...(capabilities.length > 0 ? { capabilities } : {}),
      ...(gatewayPid !== undefined ? { gatewayPid } : {}),
    });
  }

  try {
    if (once || dryRun) {
      const result = await pumpOnce(ctx, stopped);
      if (dryRun) {
        log.ok(`dry run: ${result.prompts?.length ?? 0} of ${result.seen} waiting task(s) would be delivered — nothing was claimed or run`);
      } else {
        log.ok(`one pass: ${result.delivered} delivered, ${result.failed} failed, ${result.skipped} skipped of ${result.seen} waiting`);
      }
      log.raw(
        JSON.stringify({ ok: true, ...(dryRun ? { dryRun: true } : { once: true }), harness: profile.id, mode: route.mode, ...result }, null, 2),
      );
      return result.failed > 0 ? 1 : 0;
    }
    log.ok(`bridge up: ${project.manifest.name} → ${profile.id} via ${route.mode}, polling every ${intervalMs}ms`);
    await pumpLoop(ctx, intervalMs, stopped);
    log.ok("bridge stopped");
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    // Only the record this run wrote: a dry run may share the app with a
    // running bridge, and clearing ITS record would orphan it.
    if (!dryRun) clearBridgeRecord(project.dir);
  }
}

/**
 * Stop the recorded bridge, with the same pid discipline `stop` uses on apps: a
 * recorded pid can have been reused after a reboot, so a record whose process is
 * gone is cleared rather than signalled, and a kill that does not take is
 * reported as a failure with the record KEPT for a retry — never as "stopped".
 */
async function stopBridge(project: Project, app: string): Promise<number> {
  return withLock(bridgeLockPath(project.dir), async () => {
    const rec = readBridgeRecord(project.dir);
    if (rec === null && existsSync(bridgeRecordPath(project.dir))) {
      // Unreadable, or names no usable pid: nothing to signal, only a leftover.
      clearBridgeRecord(project.dir);
      log.info("cleared an unreadable bridge record");
      log.raw(JSON.stringify({ ok: true, stopped: null, cleared: true }, null, 2));
      return 0;
    }
    if (rec === null) {
      log.info("no bridge is recorded for this app");
      log.raw(JSON.stringify({ ok: true, stopped: null }, null, 2));
      return 0;
    }
    if (!isPidAlive(rec.pid)) {
      clearBridgeRecord(project.dir);
      log.info(`the recorded bridge (pid ${rec.pid}) is gone — cleared the record`);
      log.raw(JSON.stringify({ ok: true, stopped: null, cleared: true }, null, 2));
      return 0;
    }
    terminateTree(rec.pid);
    let exited = await waitForExit(rec.pid, 5_000);
    if (!exited) {
      killTreeForce(rec.pid);
      exited = await waitForExit(rec.pid, 2_000);
    }
    if (!exited) {
      log.error(`could not stop the bridge (pid ${rec.pid}) — it is still running. Record kept for a retry.`);
      log.raw(JSON.stringify({ ok: false, stopped: null, pid: rec.pid }, null, 2));
      return 1;
    }
    // A gateway this bridge started is ours to take down; one that was already
    // up when we arrived has no pid here and is left alone.
    if (rec.gatewayPid !== undefined && isPidAlive(rec.gatewayPid)) {
      killTreeForce(rec.gatewayPid);
      log.info(`also stopped the gateway this bridge started (pid ${rec.gatewayPid})`);
    }
    clearBridgeRecord(project.dir);
    log.ok(`bridge stopped (pid ${rec.pid})`);
    // Stopping takes the process tree, so a harness run in flight goes with it.
    // That task is not lost: it stays `working` until the app's own sweeper
    // returns it to the queue, which is the same path a crashed agent takes.
    log.info(
      `new agent tasks now wait in the queue until: ${appCommand(app, "bridge start")} ` +
        `(a run this stop cut short goes back to the queue by itself)`,
    );
    log.raw(JSON.stringify({ ok: true, stopped: rec.pid }, null, 2));
    return 0;
  });
}

export async function run(args: string[], app: string): Promise<number> {
  const project = loadProject(app);
  const [sub] = positionals(args);
  switch (sub) {
    case undefined:
    case "status":
      return status(args, app, project);
    case "start":
      return start(args, app, project);
    case "stop":
      return stopBridge(project, app);
    default:
      throw new UsageError(
        `unknown bridge subcommand "${sub}" — it is one of: status (the default), start, stop.`,
      );
  }
}
