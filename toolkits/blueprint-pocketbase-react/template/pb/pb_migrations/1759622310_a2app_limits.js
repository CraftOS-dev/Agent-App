/// <reference path="../pb_data/types.d.ts" />
/**
 * Request limits (SYSTEM-OWNED — hash-locked in the ownership canon; applied
 * once).
 *
 * Turns on PocketBase's own rate limiter, per client address and minute, at the
 * limits every other adapter starts with (DEFAULT_RATE_LIMITS in adapter-core):
 * a page or an agent that loops is stopped long after anything a person does,
 * and before it fills the disk. Sign-in is held to far fewer, which is what
 * stands between a password and someone guessing it on an app that keeps its
 * own accounts; the adapter's own sign-in also counts failures per login.
 *
 * Once, so the settings stay the owner's: limits changed or turned off in the
 * PocketBase dashboard are left as they are, and an app that had them on keeps
 * its own.
 */
migrate(
  (app) => {
    const settings = app.settings();
    if (settings.rateLimits.enabled) return;
    settings.rateLimits.enabled = true;
    settings.rateLimits.rules = [
      { label: "*:auth", maxRequests: 30, duration: 60 },
      { label: "/api/collections/", maxRequests: 1200, duration: 60 },
      { label: "/api/ops/", maxRequests: 300, duration: 60 },
    ];
    app.save(settings);
  },
  () => {},
);
