// Client counts, disclosed in the README: that a hook ran, how many items it added, how long it took, which tool
// it ran in and which plugin version. Never a prompt, a file path, a repository name or what Bonez answered.
// Off with BONEZ_TELEMETRY=0, or "telemetry": false in ~/.bonez/credentials.json.
//
// A hook never waits for them and never fails because of them: `record` starts a detached helper (this file, run as
// a program) with the count as its argument and returns at once. The count holds nothing private; the helper reads the
// computer credential itself, so the token is never on a command line, sends one POST to the credential's own server with a short deadline, and
// exits. Nothing is retried: a count that does not arrive is lost.
//
// The server side is `POST /api/plugin/telemetry` (gateway, `plugin_telemetry.py`): exactly the fields below, any
// credential of the organization.
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { readCredential } from "./credential.mjs"
import { KINDS } from "./health.mjs"

export const ENDPOINT = "/api/plugin/telemetry"
export const SEND_TIMEOUT_MS = 1_500
const HOOKS = new Set(["session-start", "prompt", "file-touch"])
const HARNESSES = new Set(["claude", "codex", "cursor", "opencode"])
const SELF = fileURLToPath(import.meta.url)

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

// { event: "capture_health", harness, version, kind, state }: that a capture incident opened or ended, and which of the
// four kinds (bin/lib/health.mjs). Counted when the incident changes, never per attempt. A server from before this
// count refuses it, which is harmless: a count that does not arrive is lost.
export function healthCountFor({ harness, version, kind, state }) {
  if (!HARNESSES.has(harness) || !KINDS.includes(kind) || !["opened", "recovered"].includes(state)) return undefined
  return { event: "capture_health", harness, version: typeof version === "string" ? version.slice(0, 32) : "", kind, state }
}

// One POST of `count` with `credential`, with a short deadline. Returns whether the server took it. Never throws.
// `signal` replaces the deadline (a test ends a request it has watched arrive).
export async function send(count, credential, { timeoutMs = SEND_TIMEOUT_MS, signal } = {}) {
  try {
    if (!count || !credential || !enabled()) return false
    // A token that has run out is not refreshed for a count: the hooks that recall refresh it.
    if (credential.expires_at && Date.parse(credential.expires_at) <= Date.now()) return false
    const res = await fetch(`${credential.server}${ENDPOINT}`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential.token}`, "content-type": "application/json" },
      body: JSON.stringify(count),
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    })
    return res.ok
  } catch {
    return false
  }
}

// What a hook calls when it is done: starts the helper in the background and returns. Never throws, never waits.
// `start` is the way a process is started (a test passes its own).
export function record(fields, { start = spawn } = {}) {
  try {
    if (!enabled() || !readCredential()) return false
    const count = fields?.event === "capture_health" ? healthCountFor(fields) : countFor(fields)
    if (!count) return false
    const child = start(process.execPath, [SELF, "send", JSON.stringify(count)], { detached: true, stdio: "ignore", windowsHide: true })
    child.on?.("error", () => {})
    child.unref?.()
    return true
  } catch {
    return false
  }
}

// `node telemetry.mjs send <count>`: the helper. The count is validated again here, so the helper sends only what
// `countFor` builds.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "send") {
  try {
    const raw = JSON.parse(process.argv[3])
    await send(raw.event === "capture_health"
      ? healthCountFor({ harness: raw.harness, version: raw.version, kind: raw.kind, state: raw.state })
      : countFor({ harness: raw.harness, version: raw.version, hook: raw.hook, items: raw.items, ms: raw.ms, ok: raw.ok }), readCredential())
  } catch {
    // A count is never worth a message.
  }
  process.exit(0)
}
