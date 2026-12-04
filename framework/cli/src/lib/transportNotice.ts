/**
 * What to say to an agent that arrived by CLI at an app that asks for another
 * transport first (spec/v0_2/transports.md §4). It is a fact for the agent to
 * weigh, on stderr: the command it ran still works, and whether it can reach
 * the other transport is something only it knows.
 */
import { TRANSPORT_TABLE } from "@a2app/rules";
import { mcpEndpoint, transportOrder, type A2AppClient, type Identity } from "@a2app/sdk";
import { log } from "./log.js";
import type { Target } from "./target.js";

/**
 * The line, or null when there is nothing to say: the CLI is what the app asks
 * for, or the answers come from a dev candidate (`baseUrl` is where they come
 * from). Only `a2app` goes to the candidate; the app's own address is the live
 * app, and sending an agent there would put its test data in the person's.
 */
export function transportNotice(identity: Identity | null, target: Target, baseUrl: string): string | null {
  if (baseUrl !== target.baseUrl) return null;
  const order = transportOrder(identity, target.kind === "local" ? target.project.manifest.transports : undefined);
  const first = order[0]!;
  if (first === "cli") return null;
  const rest = order.slice(1);
  const where = first === "mcp" ? mcpEndpoint(target.baseUrl, identity) : target.baseUrl;
  return (
    `This app asks agents to use ${TRANSPORT_TABLE[first].label} first (${where}), ` +
    `${rest.length > 0 ? `then ${rest.join(", ")}` : "and lists no other transport"}. The CLI is for when that one can't be reached.`
  );
}

/** The same for a command that reads no identity of its own. An app whose files
 *  are here and put the CLI first, or say nothing, costs no request. */
export async function announceTransport(client: A2AppClient, target: Target): Promise<void> {
  const declared = target.kind === "local" ? target.project.manifest.transports : undefined;
  if (!Array.isArray(declared) || declared[0] === "cli") return;
  const notice = transportNotice(await client.identity().catch(() => null), target, client.baseUrl);
  if (notice !== null) log.info(notice);
}
