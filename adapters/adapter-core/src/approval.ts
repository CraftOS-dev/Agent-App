/**
 * A person's approval (A2APP-SPEC 7, spec/v0_2/approvals.md).
 *
 * An agent's call to a destructive operation does not run: it opens a request,
 * and a person decides it on the app's account page (or wherever the harness
 * shows that page). Approving runs the call, as the agent that asked, with the
 * arguments the person saw. The agent collects the outcome by making the same
 * call again. Nothing the agent holds can approve anything: there is no key.
 *
 * A request is found again by the caller and the call's fingerprint, so asking
 * twice for the same thing opens one request, not two, and an agent that makes
 * the call again while the person has not decided is told the same link.
 */
import { randomBytes } from "node:crypto";
import { DESCRIBE_BUDGET_CHARS } from "@a2app/rules";
import type { StateStore } from "./store.js";
import type { CallContext } from "./types.js";

/** Where a request stands. */
export type ApprovalStatus =
  /** waiting for a person */
  | "pending"
  /** approved, ran, and has its result */
  | "done"
  /** approved, and the call failed: the error is kept */
  | "failed"
  /** a person said no */
  | "declined"
  /** what the call would do changed before it was approved: nothing ran */
  | "changed";

/** How long a person has to decide. */
export const APPROVAL_PENDING_MS = 24 * 60 * 60 * 1000;
/** How long a decided request waits for the agent to collect it. */
export const APPROVAL_KEPT_MS = 24 * 60 * 60 * 1000;

/** What an operation's preview answered, as plain JSON; absent when it has none. */
export interface Preview {
  operation: string;
  result: unknown;
}

/** One request, as the adapter keeps it. */
export interface ApprovalRow {
  id: string;
  operation: string;
  args: Record<string, unknown>;
  /** the call's fingerprint (canon.ts `callFingerprint`) */
  call: string;
  /** who asked: the call runs as them */
  credentialId: string;
  principal: string;
  agentName: string | null;
  role: string;
  preview: Preview | null;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  result?: unknown;
  error?: { status: number; code: string; message: string; extra?: Record<string, unknown> };
  /** the agent has been given the outcome */
  collected: boolean;
}

/** A preview's answer with anything JSON does not carry removed, so it compares
 *  as what a caller is shown. */
export function plainJson(value: unknown): unknown {
  return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
}

/**
 * A preview cut to the describe budget, with how many entries were left out. The
 * request covers the whole of it: what is cut is only what is shown.
 */
export function fitPreview(result: unknown, budget = DESCRIBE_BUDGET_CHARS): { preview: unknown; omitted: number } {
  const size = (v: unknown): number => (JSON.stringify(v) ?? "null").length;
  if (size(result) <= budget) return { preview: result, omitted: 0 };
  /** The longest prefix of `list` that fits once `wrap` has placed it. */
  const cut = (list: unknown[], wrap: (kept: unknown[]) => unknown): { preview: unknown; omitted: number } | null => {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (size(wrap(list.slice(0, mid))) <= budget) low = mid;
      else high = mid - 1;
    }
    const preview = wrap(list.slice(0, low));
    return size(preview) <= budget ? { preview, omitted: list.length - low } : null;
  };
  if (Array.isArray(result)) return cut(result, (kept) => kept) ?? { preview: null, omitted: result.length };
  if (result !== null && typeof result === "object") {
    // The list in the answer is what grows, so it is what is cut.
    const lists = Object.entries(result).filter((e): e is [string, unknown[]] => Array.isArray(e[1]));
    const longest = lists.sort((a, b) => size(b[1]) - size(a[1]))[0];
    if (longest) {
      const fitted = cut(longest[1], (kept) => ({ ...result, [longest[0]]: kept }));
      if (fitted) return fitted;
    }
  }
  return { preview: null, omitted: 1 };
}

/** Drop requests nobody can use any more: undecided past their time, or decided
 *  and kept long enough for the agent to collect. */
export function pruneApprovals(store: StateStore, nowMs: number): void {
  for (const [id, row] of store.rows<ApprovalRow>("approvals")) {
    const gone =
      row.status === "pending"
        ? Date.parse(row.expiresAt) <= nowMs
        : row.collected || Date.parse(row.decidedAt ?? row.createdAt) + APPROVAL_KEPT_MS <= nowMs;
    if (gone) store.deleteRow("approvals", id);
  }
}

/** This caller's request for this call that the agent has not collected yet. */
export function openApproval(store: StateStore, ctx: CallContext, call: string): ApprovalRow | null {
  for (const [, row] of store.rows<ApprovalRow>("approvals")) {
    if (row.collected || row.call !== call) continue;
    if (row.credentialId === ctx.credentialId && row.principal === ctx.principal) return row;
  }
  return null;
}

/** Open a request for this call, as this caller. */
export function askApproval(
  store: StateStore,
  input: { operation: string; args: Record<string, unknown>; call: string; ctx: CallContext; preview: Preview | null },
  nowMs: number,
): ApprovalRow {
  const row: ApprovalRow = {
    id: `apr_${randomBytes(12).toString("hex")}`,
    operation: input.operation,
    args: input.args,
    call: input.call,
    credentialId: input.ctx.credentialId,
    principal: input.ctx.principal,
    agentName: input.ctx.agentName,
    role: input.ctx.role,
    preview: input.preview,
    status: "pending",
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + APPROVAL_PENDING_MS).toISOString(),
    decidedAt: null,
    decidedBy: null,
    collected: false,
  };
  store.putRow<ApprovalRow>("approvals", row.id, row);
  return row;
}

/**
 * A request as the wire shows it. `url` is where a person decides it. The
 * arguments and the preview are what the person is shown, so they are what is
 * listed; the result and error are there once it ran.
 */
export function approvalWire(row: ApprovalRow, url: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: row.id,
    status: row.status,
    url,
    operation: row.operation,
    args: row.args,
    agentName: row.agentName,
    principal: row.principal,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
  if (row.preview !== null) {
    const { preview, omitted } = fitPreview(row.preview.result);
    out.preview = preview;
    out.previewOperation = row.preview.operation;
    if (omitted > 0) out.previewOmitted = omitted;
  }
  if (row.decidedAt !== null) out.decidedAt = row.decidedAt;
  if (row.decidedBy !== null) out.decidedBy = row.decidedBy;
  if (row.status === "done") out.result = row.result ?? null;
  if (row.error !== undefined) out.error = row.error;
  return out;
}

/** What an agent is told when its call waits for a person. */
export function approvalMessage(operation: string, url: string): string {
  return (
    `"${operation}" needs a person's approval before it runs. ` +
    `Send the person this link to approve it: ${url} ` +
    "Once they approve, it runs: make the same call again to get its result."
  );
}
