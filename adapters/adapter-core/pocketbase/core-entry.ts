/**
 * The A2App core a PocketBase adapter runs, bundled from the SAME sources the
 * reference adapter (`@a2app/adapter-core`) is built from.
 *
 * A second hand-written port of the guard and of describe is a second place for
 * the protocol to drift, and the marketplace's PocketBase kit drifted that way
 * while it kept its own copy. Bundling the reference modules means a PocketBase
 * app answers with the reference's own code: describe levels, guard violations,
 * blocked reasons, call fingerprints, approval answers and the schema
 * fingerprint are byte-identical across stacks by construction, and every fix
 * here reaches every PocketBase app on its next adapter sync.
 *
 * Everything exported here is pure: no PocketBase, no Node, no I/O. The one
 * system dependency, SHA-256 and random bytes, comes from the shim the build
 * aliases `node:crypto` to (PocketBase's `$security` inside the hooks runtime,
 * Node's crypto under `--selftest`).
 */
export * from "@a2app/rules";
export {
  buildEntity,
  buildFind,
  buildManual,
  buildModule,
  buildOperation,
  buildRecord,
  buildRelation,
  buildRoot,
  modelProblems,
  notInGrant,
  levelSize,
  FULL_ACCESS,
  NO_ACCESS,
} from "../src/describe.js";
export { canonicalize, callFingerprint, sha256Prefixed } from "../src/canon.js";
export { AGENT_TEXT, APP_TEXT_MAX, boundAppText } from "../src/agentText.js";
export { DEFAULT_RATE_LIMITS } from "../src/rate.js";
export {
  APPROVAL_KEPT_MS,
  APPROVAL_PENDING_MS,
  approvalMessage,
  approvalWire,
  fitPreview,
  plainJson,
} from "../src/approval.js";
