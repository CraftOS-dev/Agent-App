/**
 * Transports (spec/v0_2/transports.md): the channels an agent reaches an app by,
 * and the order the app asks agents to try them in.
 *
 * A declaration names KINDS, never addresses. Every transport of an app is
 * reached at the app's own origin, so nothing an app declares can send an
 * agent's credential anywhere else.
 */

/**
 * The transports, in the default order: the one table everything in TypeScript
 * reads. Extending it is a protocol version change, and whatever must then say
 * what the new one means is keyed by {@link Transport}, so it does not compile
 * until it does. Outside TypeScript the set is in the 0.2 schemas
 * (`identity`, `manifest`, `inspect-report`) and in each native adapter.
 */
export const TRANSPORT_TABLE = {
  /** `label` for people and logs; `named` inside a sentence an agent reads */
  cli: { label: "CLI", named: "the a2app CLI" },
  mcp: { label: "MCP", named: "its MCP server" },
  http: { label: "HTTP", named: "HTTP requests" },
} as const;

export type Transport = keyof typeof TRANSPORT_TABLE;

export const TRANSPORTS = Object.keys(TRANSPORT_TABLE) as Transport[];

/** What an app that declares nothing asks for: the CLI, then the rest. */
export const DEFAULT_TRANSPORTS: readonly Transport[] = TRANSPORTS;

export function isTransport(value: unknown): value is Transport {
  return typeof value === "string" && (TRANSPORTS as readonly string[]).includes(value);
}

/** Why this is not a usable `transports` declaration, or null if it is one. */
export function transportsProblem(value: unknown): string | null {
  const rule = `transports is an ordered list of ${TRANSPORTS.map((t) => `"${t}"`).join(", ")}, each at most once (the first is the one agents try first)`;
  if (!Array.isArray(value)) return `${rule}, got ${JSON.stringify(value)}`;
  if (value.length === 0) return `${rule}, got an empty list`;
  const unknown = value.filter((t) => !isTransport(t));
  if (unknown.length > 0) return `${rule}; not a transport: ${unknown.map((t) => JSON.stringify(t)).join(", ")}`;
  if (new Set(value).size !== value.length) return `${rule}, got ${JSON.stringify(value)}`;
  return null;
}

/**
 * The order an app asks for: its declaration, or the default when it declares
 * nothing. A malformed declaration reads as none: the gate reports it, and a
 * reader that met one anyway (an older app, a foreign identity document) must
 * still have an order to follow.
 */
export function transportsOf(declared: unknown): Transport[] {
  return transportsProblem(declared) === null ? [...(declared as Transport[])] : [...DEFAULT_TRANSPORTS];
}

/** The default order with one transport moved to the front. */
export function transportsFirst(first: Transport): Transport[] {
  return [first, ...DEFAULT_TRANSPORTS.filter((t) => t !== first)];
}
