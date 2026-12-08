// Client counts, disclosed in the README: that a hook ran, how many items it added, how long it took, which tool
// it ran in and which plugin version. Never a prompt, a file path, a repository name or what Bonez answered.
// Off with BONEZ_TELEMETRY=0, or "telemetry": false in ~/.bonez/credentials.json.
//
// TODO: the gateway has no endpoint for these counts yet. Until it does, `countFor` builds and validates the
// payload (this is the contract to implement server side) and `send` does nothing. When the endpoint exists,
// set ENDPOINT to its path and nothing else here changes.
import { readCredential } from "./credential.mjs"

export const ENDPOINT = undefined
const HOOKS = new Set(["session-start", "prompt", "file-touch"])
const HARNESSES = new Set(["claude", "codex", "cursor", "opencode"])

export function enabled() {
  if (process.env.BONEZ_TELEMETRY === "0") return false
  const credential = readCredential()
  return credential?.telemetry !== false
}

// { event: "hook", harness, version, hook, items, ms, ok } and nothing else.
export function countFor({ harness, version, hook, items, ms, ok }) {
  if (!HARNESSES.has(harness) || !HOOKS.has(hook)) return undefined
  const whole = (n) => (Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 1_000_000) : 0)
  return {
    event: "hook",
    harness,
    version: typeof version === "string" ? version.slice(0, 32) : "",
    hook,
    items: whole(items),
    ms: whole(ms),
    ok: ok === true,
  }
}

export async function send(count, credential) {
  try {
    if (!ENDPOINT || !count || !credential || !enabled()) return false
    const res = await fetch(`${credential.server}${ENDPOINT}`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential.token}`, "content-type": "application/json" },
      body: JSON.stringify(count),
      redirect: "error",
      signal: AbortSignal.timeout(1_500),
    })
    return res.ok
  } catch {
    return false
  }
}

// What a hook calls when it is done: a count is built and, once the gateway has the endpoint, sent. Never throws.
export async function record(fields) {
  try {
    if (!ENDPOINT || !enabled()) return false
    return await send(countFor(fields), readCredential())
  } catch {
    return false
  }
}
