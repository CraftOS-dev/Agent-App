/// <reference path="../pb_data/types.d.ts" />
/**
 * A language model for the app's own code (SYSTEM-OWNED — hash-locked).
 *
 *   const ai = require(`${__hooks}/_a2app_ai.js`);
 *   if (!ai.available()) …                          // offer the feature or not
 *   const text = ai.ask("Summarize: …", { system: "You are terse." });
 *   const data = JSON.parse(ai.ask(prompt, { json: true }) || "null");
 *
 * The app holds no key and picks no model: the program that runs the app
 * answers. Today that is CraftBot, which gives each app it starts an address and
 * a token in its environment. Anywhere else there is no model, `available()` is
 * false and `ask` answers "", so a feature built on it needs an answer for that.
 *
 * This is for a sentence or a field the app fills in while someone waits. Work
 * that takes judgment or several steps is a task for an agent: see `trigger`.
 *
 * It may take minutes, so never call it inside a runner or any transaction,
 * which holds the database's write lock until it returns. Call it from a
 * handler, a cron job or a hook that runs after the write.
 */

const TIMEOUT_SECONDS = 120;

/** Where the program that runs the app answers, or null. */
function host() {
  const url = String($os.getenv("CRAFTBOT_BRIDGE_URL") || "");
  const token = String($os.getenv("CRAFTBOT_BRIDGE_TOKEN") || "");
  return url !== "" && token !== "" ? { url: url, token: token } : null;
}

function available() {
  return host() !== null;
}

/** The model's answer, or "" when there is no model or it did not answer.
 *  `options` is `{ system, json }`; `json` asks for one JSON object, whose shape
 *  the prompt still has to describe. */
function ask(prompt, options) {
  const at = host();
  if (at === null) return "";
  const given = options || {};
  try {
    const res = $http.send({
      url: `${at.url}/api/bridge/llm`,
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${at.token}` },
      body: JSON.stringify({ prompt: String(prompt), system_message: String(given.system || ""), json_mode: given.json === true }),
      timeout: TIMEOUT_SECONDS,
    });
    const content = res.statusCode < 300 && res.json ? res.json.content : "";
    return typeof content === "string" ? content : "";
  } catch (err) {
    console.error(`a2app: the language model did not answer: ${err}`);
    return "";
  }
}

module.exports = { available: available, ask: ask };
