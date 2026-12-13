/**
 * Reading an app's transports (spec/v0_2/transports.md): the order it asks
 * agents to try, and where its MCP endpoint is.
 */
import { transportsOf, transportsProblem, type Transport } from "@a2app/rules";
import type { Identity } from "./types.js";

/**
 * The order to try an app's transports in.
 *
 * `identity` is what the running app publishes. `declared` is its manifest's
 * `transports`, for a caller that has the app's files: an app whose adapter
 * predates transports publishes none, and its manifest still says what it asks
 * for. MCP is left out when the app serves no endpoint for it, whatever the
 * order says.
 */
export function transportOrder(identity: Pick<Identity, "transports" | "mcpUrl"> | null, declared?: unknown): Transport[] {
  const published = identity?.transports;
  const order = transportsProblem(published) === null ? transportsOf(published) : transportsOf(declared);
  const reachable = order.filter((t) => t !== "mcp" || mcpPath(identity) !== null);
  // A list of `mcp` alone, on an app that does not serve it, leaves nothing:
  // the CLI and the wire it speaks are always there.
  return reachable.length > 0 ? reachable : ["cli", "http"];
}

/**
 * The URL of an app's MCP endpoint, or null when it serves none.
 *
 * `mcpUrl` is the app's own text, and a credential follows it. So it is used
 * only as a path on the origin the app was reached at: a full URL, or a
 * scheme-relative `//host`, would send the credential somewhere else.
 */
export function mcpEndpoint(baseUrl: string, identity: Pick<Identity, "mcpUrl"> | null): string | null {
  const path = mcpPath(identity);
  if (path === null) return null;
  const origin = new URL(baseUrl).origin;
  const url = new URL(path, origin);
  return url.origin === origin ? url.href : null;
}

function mcpPath(identity: Pick<Identity, "mcpUrl"> | null): string | null {
  const value = identity?.mcpUrl;
  // A backslash is a slash to a URL parser, so `/\host` is `//host`.
  return typeof value === "string" && /^\/[^/\\]/.test(value) ? value : null;
}
