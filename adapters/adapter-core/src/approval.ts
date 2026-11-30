/**
 * Asking for approval (spec/v0_2/approvals.md).
 *
 * A destructive call is refused once, with a key, and runs when the key comes
 * back. The key says what was approved: the operation, its arguments, and — when
 * the operation names a preview — what the app said the call would do. So an
 * approval ends when the thing it would do changes, and not when anything else
 * does.
 */
import { approvalKey, canonicalize, sha256Prefixed } from "./canon.js";
import { DESCRIBE_BUDGET_CHARS } from "@a2app/rules";
import type { StateStore } from "./store.js";
import type { CallContext } from "./types.js";

/** Why a destructive call was not run. */
export type ApprovalReason =
  /** no key was presented: this is the first ask */
  | "asked"
  /** what the call would do is not what was approved */
  | "changed"
  /** the key expired, was used, or was issued to another caller */
  | "spent"
  /** the key is for another call */
  | "mismatch";

const REASON_MESSAGE: Record<ApprovalReason, (operation: string, preview: boolean) => string> = {
  asked: (o, preview) =>
    `Operation "${o}" is destructive and requires approval.${preview ? " What it would do is in `preview`." : ""}`,
  changed: () => "What this call would do has changed since it was approved. Nothing was run: see `preview`, and ask again.",
  spent: () => "This approval key expired, was already used, or was issued to another caller. Nothing was run: ask again.",
  mismatch: () => "Approval key does not match this exact call. Nothing was run: ask again.",
};

/** What an operation's preview answered, as plain JSON; absent when it has none. */
export interface Preview {
  operation: string;
  result: unknown;
}

/** A preview's answer with anything JSON does not carry removed, so the key is
 *  computed over what a caller is shown. */
export function plainJson(value: unknown): unknown {
  return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
}

/**
 * A preview cut to the describe budget, with how many entries were left out. The
 * key always covers the whole of it: what is cut is only what is shown.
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

export interface Refusal {
  reason: ApprovalReason;
  message: string;
  extra: Record<string, unknown>;
}

/**
 * Judge one destructive call: null to run it, or the refusal to send.
 *
 * Every refusal carries a key that works, issued to this caller: one that did
 * not would send a caller that retries with it round for ever.
 */
export function judgeApproval(
  store: StateStore,
  call: { operation: string; args: Record<string, unknown>; ctx: CallContext; presented: string | undefined; preview: Preview | null },
): Refusal | null {
  const { operation, args, ctx, presented, preview } = call;
  const plain = approvalKey(operation, args);
  const key = preview === null ? plain : sha256Prefixed(canonicalize({ operation, args, preview: preview.result })).slice("sha256:".length);
  // Issued to the caller that asked, for this call: another caller's key, or the
  // same caller's key for another call, is not in the table under this name.
  const entry = (k: string): string => `${ctx.credentialId}|${ctx.principal}|${plain}|${k}`;

  let reason: ApprovalReason = "asked";
  if (presented) {
    const held = store.approvalConsume(entry(presented));
    if (held && presented === key) return null;
    reason = held ? "changed" : presented === key ? "spent" : "mismatch";
  }
  store.approvalIssue(entry(key));

  const extra: Record<string, unknown> = { approvalKey: key, reason };
  if (preview !== null) {
    const { preview: shown, omitted } = fitPreview(preview.result);
    extra.preview = shown;
    extra.previewOperation = preview.operation;
    if (omitted > 0) extra.previewOmitted = omitted;
  }
  return { reason, message: REASON_MESSAGE[reason](operation, preview !== null), extra };
}
