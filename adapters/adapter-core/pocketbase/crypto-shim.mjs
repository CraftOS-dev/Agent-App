/**
 * `node:crypto` for the bundled A2App core.
 *
 * The reference modules hash with `createHash("sha256")` and make ids with
 * `randomBytes`. Inside PocketBase the hooks runtime has no Node, but it has
 * `$security`; under `node … --selftest` the real crypto module is used. Only the
 * call shapes the core makes are supported.
 */
export function createHash(algorithm) {
  if (algorithm !== "sha256") throw new Error(`crypto shim: only sha256 is supported, not ${algorithm}`);
  let data = "";
  return {
    update(chunk) {
      data += String(chunk);
      return this;
    },
    digest(encoding) {
      if (encoding !== "hex") throw new Error("crypto shim: only hex digests are supported");
      // eslint-disable-next-line no-undef
      if (typeof $security !== "undefined") return $security.sha256(data);
      // eslint-disable-next-line no-undef
      return require("crypto").createHash("sha256").update(data, "utf8").digest("hex");
    },
  };
}

export function randomBytes(size) {
  return {
    toString(encoding) {
      if (encoding !== "hex") throw new Error("crypto shim: only hex random bytes are supported");
      // eslint-disable-next-line no-undef
      if (typeof $security !== "undefined") return $security.randomStringWithAlphabet(size * 2, "0123456789abcdef");
      // eslint-disable-next-line no-undef
      return require("crypto").randomBytes(size).toString("hex");
    },
  };
}
