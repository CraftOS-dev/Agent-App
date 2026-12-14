/**
 * Stage the installable OpenClaw plugin into `dist/`.
 *
 * OpenClaw installs a plugin by copying its folder, rejects node_modules symlinks
 * that escape it, and never installs dependencies for a local-dir install, so the
 * artifact must be self-contained: the entry is bundled with the shared engine
 * inlined (only `openclaw/plugin-sdk/*` stays external), the generated
 * package.json declares it via `openclaw.extensions` (OpenClaw ignores `main`),
 * and the manifest and repo-root skills/ are copied in so `./skills` resolves
 * inside the plugin root.
 *
 * Install with: openclaw plugins install ./harness-plugins/openclaw/dist
 */
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(pluginDir));
const dist = join(pluginDir, "dist");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [join(pluginDir, "src", "index.ts")],
  outfile: join(dist, "index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["openclaw/*"],
  // The inlined engine pulls in cross-spawn (CommonJS, require("child_process") at module scope).
  // In an ESM bundle esbuild turns that into a shim that throws at import, so OpenClaw marks the
  // plugin as failed to load. A real require restores it (same fix as the dsh bundle).
  banner: {
    js: "import { createRequire as __a2appCreateRequire } from 'node:module';\nconst require = __a2appCreateRequire(import.meta.url);",
  },
  define: { "process.env.A2APP_PLUGIN_BUILD": JSON.stringify(new Date().toISOString()) },
});

const pkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"));
writeFileSync(
  join(dist, "package.json"),
  JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      license: pkg.license,
      type: pkg.type,
      engines: pkg.engines,
      keywords: pkg.keywords,
      // ClawHub rejects a code plugin without both fields (version is not a fallback).
      // Tested against OpenClaw 2026.12.11; raise the floor only after testing older hosts.
      openclaw: {
        extensions: ["./index.js"],
        compat: { pluginApi: ">=2026.12.11" },
        build: { openclawVersion: "2026.12.11" },
      },
    },
    null,
    2,
  ) + "\n",
);

cpSync(join(pluginDir, "openclaw.plugin.json"), join(dist, "openclaw.plugin.json"));
cpSync(join(repoRoot, "skills"), join(dist, "skills"), { recursive: true });

// Plugin identity for catalogs: assets/icon.png (valid PNG, at most 512 KiB).
mkdirSync(join(dist, "assets"), { recursive: true });
cpSync(join(repoRoot, "assets", "agent-app-logo.png"), join(dist, "assets", "icon.png"));

process.stdout.write("openclaw plugin staged: install with `openclaw plugins install ./harness-plugins/openclaw/dist`\n");
