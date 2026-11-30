/**
 * What to say to an agent that arrived by CLI at an app that asks for another
 * transport first (spec/v0_2/transports.md §4). It is a fact for the agent to
 * weigh, on stderr: the command it ran still works, and whether it can reach
 * the other transport is something only it knows.
 */
import { mcpEndpoint, transportOrder, type Identity } from "@a2app/sdk";
import type { Target } from "./target.js";

/** The line, or null when the CLI is what the app asks for. */
export function transportNotice(identity: Identity | null, target: Target): string | null {
  const order = transportOrder(identity, target.kind === "local" ? target.project.manifest.transports : undefined);
  const first = order[0]!;
  if (first === "cli") return null;
  const rest = order.slice(1);
  const where = first === "mcp" ? mcpEndpoint(target.baseUrl, identity) : target.baseUrl;
  return (
    `This app asks agents to use ${first === "mcp" ? "MCP" : "HTTP"} first (${where}), ` +
    `${rest.length > 0 ? `then ${rest.join(", ")}` : "and lists no other transport"}. The CLI is for when that one can't be reached.`
  );
}
