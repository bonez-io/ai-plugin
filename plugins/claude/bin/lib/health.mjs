// Capture health, as incidents. Pure functions over the small record kept in health.json (see bonez-session-sync.mjs),
// with the clock passed in, so every rule is tested with synthetic errors and a fake clock.
//
// Four causes are told apart, because each one asks the person for something different:
//   refresh_rejected   the sign-in was refused (a revoked refresh, a 401 or 403): saving stays paused until the person
//                      reconnects. Alerts at the first failure: retrying cannot help.
//   upload_transient   the network, the server or the upload store failed (timeouts, 5xx, 429): usually passes by
//                      itself, so it alerts only when three attempts in a row failed.
//   ingestion_delayed  an upload was accepted and its import is still not done after a long time.
//   import_failed      the server says the import of an accepted upload failed.
//
// An incident alerts once, however many attempts fail while it is open, and ends with one "recovered" notice, when the
// next attempt (or import) succeeds. Doing nothing is never an incident: no sessions, no attempts, no failure. A notice
// waits in the `outbox` until a surface shows it; a recovery that arrives before its alert was shown cancels both.
import { RECONNECT } from "./credential.mjs"

export const KINDS = ["refresh_rejected", "upload_transient", "ingestion_delayed", "import_failed"]
export const TRANSIENT_ALERT_AFTER = 3
export const INGEST_DELAY_MS = 30 * 60_000
export const GIVE_UP_MS = 24 * 3600_000
export const CHECK_EVERY_MS = 5 * 60_000
export const PENDING_LIMIT = 20
// What the server issues as an upload id, and all that is ever asked about: this computer's own, 32 lowercase hex.
export const UPLOAD_ID = /^[0-9a-f]{32}$/
const OUTBOX_LIMIT = 8

export const NOTICE_TEXT = {
  refresh_rejected: {
    opened: "Bonez session saving is paused because its sign-in expired or was refused. Reconnect with the Bonez setup command (login); saving resumes with the existing settings.",
    recovered: "Bonez session saving is working again.",
  },
  upload_transient: {
    opened: "Bonez could not upload your last few sessions (the server or the network). It keeps trying on its own; nothing to do unless it continues.",
    recovered: "Bonez session saving is working again.",
  },
  ingestion_delayed: {
    opened: "Bonez received a saved session, but has not finished reading it for over half an hour. It is still waiting; nothing to do yet.",
    recovered: "Bonez has finished reading the session that was delayed.",
  },
  import_failed: {
    opened: "Bonez received a saved session but could not read it. Check `status`; a later session may still work.",
    recovered: "Bonez read a saved session successfully again.",
  },
}

export const noticeText = (notice) => NOTICE_TEXT[notice.kind]?.[notice.state]

// Health belongs to one sign-in (server, organization and account). When the sign-in on this computer is another one,
// nothing recorded under the earlier one is kept, asked about or shown: the new sign-in starts with no incident and no
// waiting upload. Only the last attempts and the day-of-notice record, which are not about an account, carry over.
export function bindScope(health, scope) {
  if (health?.scope === scope) return health ?? {}
  return { ...(health?.attempts && { attempts: health.attempts }), ...(health?.notified && { notified: health.notified }), scope }
}

const fresh = (health) => ({
  ...health,
  incidents: { ...(health?.incidents ?? {}) },
  pending: [...(health?.pending ?? [])],
  outbox: [...(health?.outbox ?? [])],
})

// A refused sign-in versus anything that may pass. 401 and 403 mean a refused sign-in only from Bonez's own server (the
// token refresh, the presign and the complete call). The same status from the presigned storage upload (`step` is
// "upload") is the storage service refusing that one expired or malformed upload URL: the next upload gets a new one, so
// it is a transient upload error and never asks the person to sign in again.
export function failureKind({ status, message, step } = {}) {
  if (typeof message === "string" && message.includes(RECONNECT)) return "refresh_rejected"
  if ((status === 401 || status === 403) && step !== "upload") return "refresh_rejected"
  return "upload_transient"
}

// The notices a surface has not shown yet. A recovery that arrives before its alert was shown removes that alert
// instead of adding a second line: the person never hears about an incident that already ended.
function queue(h, kind, state, now) {
  const unseen = state === "recovered" ? h.outbox.findIndex((n) => n.kind === kind && n.state === "opened") : -1
  if (unseen !== -1) h.outbox.splice(unseen, 1)
  else h.outbox = [...h.outbox, { kind, state, at: now }].slice(-OUTBOX_LIMIT)
}

// `notices` returned by the functions below are the changes of state (for counting); the outbox is what is shown.
function open(h, kind, now) {
  if (h.incidents[kind]) return []
  h.incidents[kind] = { since: now, last: now, count: 1, alerted: true }
  queue(h, kind, "opened", now)
  return [{ kind, state: "opened" }]
}

function close(h, kind, now, { announce = true } = {}) {
  const incident = h.incidents[kind]
  if (!incident) return []
  delete h.incidents[kind]
  if (!incident.alerted || !announce) return []
  queue(h, kind, "recovered", now)
  return [{ kind, state: "recovered" }]
}

// One upload attempt. `attempt`: { ok } or { ok: false, status?, message?, kind? }. A failure with no `kind` and no cause
// (a configuration problem with its own notice) leaves the incidents alone.
export function noteAttempt(health, attempt, now) {
  const h = fresh(health)
  const notices = []
  if (attempt.ok) {
    h.lastOkAt = now
    delete h.failedRun
    for (const kind of ["refresh_rejected", "upload_transient"]) notices.push(...close(h, kind, now))
    return { health: h, notices }
  }
  const kind = attempt.kind ?? (attempt.status !== undefined || attempt.message !== undefined ? failureKind(attempt) : undefined)
  if (!kind) return { health: h, notices }
  if (h.incidents[kind]) {
    h.incidents[kind] = { ...h.incidents[kind], count: h.incidents[kind].count + 1, last: now }
    return { health: h, notices }
  }
  if (kind === "refresh_rejected") return { health: h, notices: open(h, kind, now) }
  // Count the failures before the first alert. A single timeout is not an incident.
  const run = (h.failedRun?.[kind] ?? 0) + 1
  h.failedRun = { ...h.failedRun, [kind]: run }
  if (run >= TRANSIENT_ALERT_AFTER) {
    notices.push(...open(h, kind, now))
    h.incidents[kind] = { ...h.incidents[kind], count: run }
  }
  return { health: h, notices }
}

// An upload the server accepted, to be followed up until its import is done.
export function noteAccepted(health, uploadId, now) {
  const h = fresh(health)
  if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) return h
  h.pending = [...h.pending.filter((p) => p.id !== uploadId), { id: uploadId, at: now }].slice(-PENDING_LIMIT)
  return h
}

// A check time in the future (a clock that moved back) counts as due.
// The uploads to ask about: this computer's own, at most PENDING_LIMIT, each a well-formed id.
export const pendingIds = (health) => (health?.pending ?? []).map((p) => p.id).filter((id) => UPLOAD_ID.test(id)).slice(-PENDING_LIMIT)

export const dueForCheck = (health, now) => (health?.pending?.length ?? 0) > 0 && (health.checkedAt > now || now - (health.checkedAt ?? 0) >= CHECK_EVERY_MS)

// What the server said about the uploads asked about: rows of { upload_id, state } with state one of uploading,
// processing, processed, partial, failed. Rows for any other id are ignored. A row that is missing, or any state not listed, changes nothing.
export function noteImports(health, rows, now) {
  const h = fresh(health)
  const notices = []
  const states = new Map((Array.isArray(rows) ? rows : []).filter((r) => r && typeof r.upload_id === "string").map((r) => [r.upload_id, String(r.state)]))
  h.checkedAt = now
  let processed = false, failed = false, delayed = false
  h.pending = h.pending.filter((p) => {
    const state = states.get(p.id)
    if (state === "processed" || state === "partial") {
      processed = true
      return false
    }
    if (state === "failed") {
      failed = true
      return false
    }
    if (now - p.at > GIVE_UP_MS) return false
    if ((state === "uploading" || state === "processing") && now - p.at > INGEST_DELAY_MS) delayed = true
    return true
  })
  if (failed) notices.push(...open(h, "import_failed", now))
  else if (processed) notices.push(...close(h, "import_failed", now))
  if (delayed) notices.push(...open(h, "ingestion_delayed", now))
  else notices.push(...close(h, "ingestion_delayed", now, { announce: processed && !failed }))
  return { health: h, notices }
}

// The notices waiting to be shown, once each.
export function takeOutbox(health) {
  const h = fresh(health)
  const notices = h.outbox
  h.outbox = []
  return { health: h, notices }
}

// Lines for `status`.
export function describeIncidents(health, when = (ms) => new Date(ms).toISOString()) {
  const lines = []
  for (const kind of KINDS) {
    const incident = health?.incidents?.[kind]
    if (incident) lines.push(`${kind.replaceAll("_", " ")} since ${when(incident.since)} (${incident.count} attempt${incident.count === 1 ? "" : "s"})`)
  }
  const waiting = health?.pending?.length ?? 0
  if (waiting) lines.push(`${waiting} accepted upload${waiting === 1 ? "" : "s"} not yet confirmed as read by the server`)
  return lines
}
