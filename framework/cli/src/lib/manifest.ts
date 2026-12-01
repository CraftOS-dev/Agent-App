/**
 * Manifest ownership: which keys belong to the APP and which to the TOOLKIT.
 *
 * `manifest.json` is a system-owned, canon-covered file, but it is not a
 * toolkit file — it is the app's identity. Re-vendoring it wholesale from a
 * blueprint template destroys the app (its id, port, and the modules every
 * entity and operation names); keeping it wholesale from the app defeats the
 * point of re-vendoring, because `pipeline.build` and `pipeline.start` are shell
 * commands the gate and `serve` execute.
 *
 * So the file is merged, not copied: identity comes from the app, executable
 * configuration comes from the trusted toolkit. Both `toolkit-sync` and
 * `import` go through {@link mergeManifest} so the two can never drift.
 */
import type { ToolkitManifest } from "./toolkit.js";

/** The framework version stamped into every app's manifest. */
export const AGENT_APP_VERSION = "0.1.0";

/**
 * Keys that belong to the app and survive a re-vendor.
 *
 * Everything NOT listed here is taken from the toolkit — most importantly
 * `pipeline`, whose `build`/`start` strings are executed. An imported app's
 * pipeline is untrusted input; re-vendoring from a trusted toolkit has to
 * replace it, or the "trusted toolkit" only replaced the code around it. A
 * toolkit that ships no pipeline leaves it to the app ({@link appOwnedManifestKeys}).
 *
 * `modules` is app-owned because an app's modules ARE the app: the creator
 * flow declares them here, and they name nothing executable.
 *
 * `transports` is app-owned because it is how the app asks to be reached. It
 * names kinds only, so carrying it from an untrusted package decides an order
 * and nothing else (spec/v0_2/transports.md §2).
 *
 * `source` is the app's provenance (framework packaging §4): where it was
 * installed from. A `toolkit-sync` must not forget it; install overwrites it
 * with the real provenance, whatever a package claims.
 */
export const APP_OWNED_MANIFEST_KEYS = [
  "id",
  "name",
  "port",
  "authMode",
  "appVersion",
  "modules",
  "transports",
  "modificationLock",
  "capabilities",
  "source",
] as const;

export type Manifestish = Record<string, unknown>;

/**
 * The keys that belong to an app on `toolkit`: {@link APP_OWNED_MANIFEST_KEYS},
 * plus `pipeline` when the toolkit ships none and the app writes its own.
 */
export function appOwnedManifestKeys(toolkit?: ToolkitManifest | null): string[] {
  return toolkit?.appWritesPipeline ? [...APP_OWNED_MANIFEST_KEYS, "pipeline"] : [...APP_OWNED_MANIFEST_KEYS];
}

/**
 * The app-owned keys its builder edits: what the app is called, who signs in,
 * its modules, its version, the transports agents reach it by and the
 * capabilities it asks for. The ownership
 * canon leaves these out of `manifest.json`'s hash.
 *
 * The rest of {@link APP_OWNED_MANIFEST_KEYS} is the app's but not its
 * builder's: `id` and `port` are assigned at scaffold or install and held in
 * the registry, `modificationLock` is the owner's, and `source` is the
 * provenance install records. They survive a re-vendor and stay hash-locked,
 * so an agent that clears the lock or rewrites the identity fails the gate.
 */
export const APP_EDITABLE_MANIFEST_KEYS = ["name", "authMode", "appVersion", "modules", "transports", "capabilities"] as const;

/**
 * The keys the canon leaves out of `manifest.json`'s hash on `toolkit`:
 * {@link APP_EDITABLE_MANIFEST_KEYS}, plus `pipeline` when the app writes its own.
 */
export function appEditableManifestKeys(toolkit?: ToolkitManifest | null): string[] {
  return toolkit?.appWritesPipeline ? [...APP_EDITABLE_MANIFEST_KEYS, "pipeline"] : [...APP_EDITABLE_MANIFEST_KEYS];
}

/**
 * Merge an app's manifest onto a toolkit template's.
 *
 * @param template  the toolkit's manifest (trusted; source of `pipeline`)
 * @param existing  the app's current manifest (source of identity + modules)
 * @param adapterVersion  stamped from the toolkit's adapter, when known
 * @param toolkit  the toolkit's declaration, which says whether the app owns `pipeline`
 */
export function mergeManifest(
  template: Manifestish,
  existing: Manifestish,
  adapterVersion?: string,
  toolkit?: ToolkitManifest,
): Manifestish {
  const merged: Manifestish = { ...template };
  for (const key of appOwnedManifestKeys(toolkit)) {
    // Only carry a key the app actually has: a hand-assembled app may be
    // missing one, and writing `undefined` over a template default would
    // serialize as a dropped key rather than the default.
    if (Object.prototype.hasOwnProperty.call(existing, key)) merged[key] = existing[key];
  }
  merged.agentAppVersion = AGENT_APP_VERSION;
  if (adapterVersion !== undefined) merged.adapterVersion = adapterVersion;
  return merged;
}
