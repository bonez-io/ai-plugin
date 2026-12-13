import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { delegation } from "./delegation.js"
import { captureOpenCode, openCodeCaptureConfig, openCodeUploadedAt } from "../bin/bonez-session-sync.mjs"

const run = promisify(execFile)
const DAY = 86_400_000
// A session written to this recently may still be running: the live events save it, not the backfill.
const QUIET_MS = 10 * 60_000
export const RECENT_DAYS = 14
export const MAX_SESSIONS = 100
const STORAGE_KEY = "backfill-pr-v1"

const opencodeBin = () => process.env.BONEZ_OPENCODE_BIN || "opencode"

export async function opencodeCli(args, cwd) {
  // The CLI only: the SQLite store behind it is never opened. A session export is JSON on stdout.
  const { stdout } = await run(opencodeBin(), args, { cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, shell: process.platform === "win32" })
  return JSON.parse(stdout)
}

// The sessions of the project at `directory`, newest first, as `opencode session list --format json` prints them:
// [{ id, title, updated, created, projectId, directory }].
export async function listSessions(directory, { limit = MAX_SESSIONS, exec = opencodeCli } = {}) {
  const list = await exec(["session", "list", "--format", "json", "--max-count", String(limit)], directory)
  return Array.isArray(list) ? list.filter(s => s && typeof s.id === "string" && typeof s.directory === "string") : []
}

// `opencode session export <id>`: { info, messages }, the same visible conversation ctx.session.context returns.
export async function exportSession(id, directory, { exec = opencodeCli } = {}) {
  const out = await exec(["session", "export", id], directory)
  return out && out.info && Array.isArray(out.messages) ? out : undefined
}

// Saves the project's sessions of the last `days` days that this plugin has not saved at their current state.
// `store` keeps what was sent ({ [id]: updated }), so a session is not exported again until it changes.
// Capture's own rules (saving on, scope, another organization's checkout, secrets removed) apply to each.
export async function backfillOpenCode({ directory, store, days = RECENT_DAYS, now = Date.now(), exec, log = () => {} }) {
  if (!openCodeCaptureConfig(directory)) return { saved: 0, considered: 0 }
  const done = (await store.get(STORAGE_KEY)) || {}
  const since = now - days * DAY
  let sessions
  try {
    sessions = await listSessions(directory, { exec })
  } catch (err) {
    log(`could not list OpenCode sessions: ${err?.message ?? err}`)
    return { saved: 0, considered: 0 }
  }
  const due = sessions.filter(s => s.updated >= since && now - s.updated >= QUIET_MS && done[s.id] !== s.updated)
  let saved = 0
  for (const s of due) {
    try {
      const out = await exportSession(s.id, s.directory, { exec })
      if (!out) continue
      const info = { ...out.info, id: s.id, location: { directory: s.directory } }
      const sent = await captureOpenCode(info, () => out.messages,
        records => delegation(info, records, async id => {
          const child = await exportSession(id, s.directory, { exec })
          return { info: child?.info, readMessages: () => child.messages }
        }))
      if (sent) saved++
      // Done once sent, or when an upload of this very state is on record (unchanged since): a session left out
      // by capture's rules is asked about again, as the person may widen them.
      if (sent || (openCodeUploadedAt(s.id) ?? 0) >= s.updated) done[s.id] = s.updated
    } catch (err) {
      log(`could not save OpenCode session ${s.id}: ${err?.message ?? err}`)
    }
  }
  const keep = Object.fromEntries(Object.entries(done).slice(-1000))
  if (due.length) await store.set(STORAGE_KEY, keep)
  return { saved, considered: due.length }
}
