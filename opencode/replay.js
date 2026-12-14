// Replay: look again at the OpenCode sessions already on this computer and send the delegation evidence capture did not
// have when they ended (PRs created by a delegated session, and the delegation tree). It reads only through the
// supported OpenCode CLI (`session list`, `session export`), applies capture's own rules to every session (saving on,
// capture scope, the organization's repositories, secrets removed), and never reconstructs anything from what a message
// says: a PR counts only through a completed `gh pr create` receipt, as in live capture.
//
//   node opencode/replay.js [--directory <folder>] [--days 90] [--limit 25] [--apply] [--recheck] [--json]
//
// It is a dry run unless --apply is given. A run looks at most `limit` sessions, newest first, and --apply keeps a
// checkpoint, so running it again continues where it stopped and a finished session is not read again. Sending a session
// whose delegation evidence is unchanged is skipped, so a second pass adds nothing, with or without the checkpoint
// (--recheck ignores it).
import { existsSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { openCodeCaptureConfig, openCodeCurrent, openCodeReplayStore, planOpenCode, uploadOpenCodePlan } from "../bin/bonez-session-sync.mjs"
import { exportSession, listSessions, opencodeCli } from "./backfill.js"
import { delegation } from "./delegation.js"

const DAY = 86_400_000
// A session written to this recently may still be running: live capture saves it.
const QUIET_MS = 10 * 60_000
export const DEFAULTS = { days: 90, limit: 25, listMax: 500, exportBudget: 600 }
export const MAXIMUM = { days: 365, limit: 100, listMax: 1000 }
const CHECKPOINT_VERSION = 1
const CHECKPOINT_KEEP = 5000
// Only a conclusive result is remembered as done. Everything that depends on something that can change (a folder
// outside the capture scope, saving turned off, an export that failed, a child that could not be read, the
// organization's repositories not known or not yet connected, a refused or failed upload) stays retryable: the session
// is read again by a later run, after the sessions never tried.
const CONCLUSIVE = new Set(["sent", "already_current", "no_evidence", "child_session", "fork", "no_visible_messages"])

const clamp = (value, fallback, max) => Math.min(Math.max(Number.isInteger(value) && value > 0 ? value : fallback, 1), max)
const bump = (counts, key, by = 1) => { if (by > 0) counts[key] = (counts[key] ?? 0) + by }

export async function replayOpenCode({
  directory, apply = false, recheck = false, days, limit, now = Date.now(), exec, store = openCodeReplayStore(),
  exportBudget = DEFAULTS.exportBudget, upload = uploadOpenCodePlan,
} = {}) {
  days = clamp(days, DEFAULTS.days, MAXIMUM.days)
  limit = clamp(limit, DEFAULTS.limit, MAXIMUM.limit)
  const report = {
    mode: apply ? "apply" : "dry-run", directory, days, limit,
    listed: 0, inWindow: 0, checked: 0, remaining: 0, alreadyChecked: 0,
    result: { would_send: 0, sent: 0, already_current: 0, no_evidence: 0, upload_failed: 0 },
    evidence: { receipts: 0, delegatedSessions: 0, truncatedTrees: 0 },
    // Separate on purpose: what could not be read, what capture's rules keep out, and what cannot be told apart.
    unavailable: {}, excluded: {}, ambiguous: 0,
  }
  if (!directory || !isAbsolute(directory) || !openCodeCaptureConfig(directory)) {
    return { ...report, ok: false, reason: "capture_off",
      detail: "Session saving is off for this folder, outside its capture scope, or the sign-in needs reconnecting. Nothing was read." }
  }
  const checkpoint = store.read()
  const valid = checkpoint?.version === CHECKPOINT_VERSION
  const done = valid && checkpoint.done && typeof checkpoint.done === "object" ? { ...checkpoint.done } : {}
  const tried = valid && checkpoint.tried && typeof checkpoint.tried === "object" ? { ...checkpoint.tried } : {}

  let sessions
  try {
    sessions = await listSessions(directory, { limit: DEFAULTS.listMax, exec })
  } catch {
    return { ...report, ok: false, reason: "list_failed", detail: "The OpenCode CLI could not list sessions. Nothing was read." }
  }
  report.listed = sessions.length
  const since = now - days * DAY
  const window = sessions.filter(s => Number.isFinite(s.updated) && s.updated >= since)
  report.inWindow = window.length

  let exports = 0
  const base = exec ?? opencodeCli
  const run = (args, cwd) => { exports++; return base(args, cwd) }

  const isDone = s => !recheck && done[s.id]?.updated === s.updated
  const wasTried = s => tried[s.id]?.updated === s.updated
  // Sessions never tried come first, so a few that cannot be read never keep the later ones from being reached.
  const queue = [...window.filter(s => !wasTried(s)), ...window.filter(wasTried)]
  let refused = false

  for (const s of queue) {
    if (isDone(s)) {
      report.alreadyChecked++
      continue
    }
    if (now - s.updated < QUIET_MS) {
      bump(report.excluded, "recently_active")
      continue
    }
    if (refused) {
      report.remaining++
      continue
    }
    if (report.checked >= limit) {
      report.remaining++
      continue
    }
    if (exports >= exportBudget) {
      report.remaining++
      report.stoppedBecause = "export_budget"
      continue
    }
    report.checked++
    const { result, conclusive, signInRefused } = await one(s)
    if (conclusive) {
      done[s.id] = { updated: s.updated, result }
      delete tried[s.id]
    } else tried[s.id] = { updated: s.updated, result }
    // Dry runs never write anything: the checkpoint records only what was really done.
    if (apply) store.write({ version: CHECKPOINT_VERSION, savedAt: now, done: trim(done), tried: trim(tried) })
    // A refused sign-in refuses every upload after it: stop here instead of trying the rest of the batch.
    if (signInRefused) {
      refused = true
      report.stoppedBecause = "sign_in_refused"
    }
  }
  return { ...report, ok: true }

  // One session: { result, conclusive, signInRefused }.
  async function one(s) {
    const inconclusive = result => ({ result, conclusive: false })
    if (!openCodeCaptureConfig(s.directory)) {
      bump(report.excluded, "outside_capture_scope")
      return inconclusive("outside_capture_scope")
    }
    let out
    try {
      out = await exportSession(s.id, s.directory, { exec: run })
    } catch {
      out = undefined
    }
    if (!out) {
      bump(report.unavailable, "export_failed")
      return inconclusive("export_failed")
    }
    const info = { ...out.info, id: s.id, location: { directory: s.directory } }
    const readEvidence = records => delegation(info, records, async id => {
      const child = await exportSession(id, s.directory, { exec: run })
      return { info: child?.info, readMessages: async () => child.messages }
    })
    const outcome = {}
    let plan
    try {
      plan = await planOpenCode(info, () => out.messages, readEvidence)
    } catch {
      bump(report.unavailable, "unreadable")
      return inconclusive("unreadable")
    }
    if (plan.skip) {
      bump(report.excluded, plan.skip)
      return { result: plan.skip, conclusive: CONCLUSIVE.has(plan.skip) }
    }
    const e = plan.evidence
    report.ambiguous += e.ambiguous
    bump(report.excluded, "unconfirmed_child", e.excluded)
    bump(report.excluded, "other_repository", e.otherRepository)
    bump(report.unavailable, "child_unreadable", e.unavailable)
    bump(report.unavailable, "organization_repositories_unknown", e.receiptsUnchecked)
    // What this read could not see: a child that could not be read, repositories not known or not connected (yet).
    const complete = !e.unavailable && !e.receiptsUnchecked && !e.otherRepository
    const finished = result => ({ result, conclusive: complete && CONCLUSIVE.has(result) })
    if (!e.createdPrs && !e.delegatedSessions && !e.truncated) {
      report.result.no_evidence++
      return finished("no_evidence")
    }
    if (openCodeCurrent(plan)) {
      report.result.already_current++
      return finished("already_current")
    }
    report.evidence.receipts += e.createdPrs
    report.evidence.delegatedSessions += e.delegatedSessions
    if (e.truncated) report.evidence.truncatedTrees++
    if (!apply) {
      report.result.would_send++
      return inconclusive("would_send")
    }
    if (await upload(plan, outcome)) {
      report.result.sent++
      return finished("sent")
    }
    // Rejected by capture's own last checks (another organization, the server address) or failed on the way.
    if (outcome.reason === "unchanged") {
      report.result.already_current++
      return finished("already_current")
    }
    const signInRefused = outcome.kind === "refresh_rejected"
    if (outcome.reason === "upload_failed") {
      report.result.upload_failed++
      return { ...inconclusive("upload_failed"), signInRefused }
    }
    bump(report.excluded, outcome.reason ?? "not_sent")
    return inconclusive(outcome.reason ?? "not_sent")
  }
}

// The newest entries only: the checkpoint stays small however long the history is.
function trim(done) {
  const entries = Object.entries(done)
  return entries.length <= CHECKPOINT_KEEP ? done : Object.fromEntries(entries.sort((a, b) => b[1].updated - a[1].updated).slice(0, CHECKPOINT_KEEP))
}

export function describeReport(r) {
  if (!r.ok) return [`OpenCode replay: nothing done. ${r.detail}`]
  const list = counts => Object.entries(counts).map(([k, v]) => `${k.replaceAll("_", " ")} ${v}`).join(", ")
  const row = (label, value) => `  ${`${label}:`.padEnd(18)} ${value}`
  const apply = r.mode === "apply"
  const lines = [
    `OpenCode replay (${apply ? "applied" : "dry run: nothing is sent"})`,
    row("folder", r.directory),
    row("sessions", `${r.listed} listed, ${r.inWindow} in the last ${r.days} days, ${r.checked} checked now, ${r.alreadyChecked} checked before, ${r.remaining} left${r.stoppedBecause ? ` (stopped: ${r.stoppedBecause.replaceAll("_", " ")})` : ""}`),
    row(apply ? "sent" : "would send", `${apply ? r.result.sent : r.result.would_send} (${r.evidence.receipts} PR receipts, ${r.evidence.delegatedSessions} delegated sessions${r.evidence.truncatedTrees ? `, ${r.evidence.truncatedTrees} trees cut at the limit` : ""})`),
    row("already current", r.result.already_current),
    row("nothing to add", r.result.no_evidence),
  ]
  if (r.result.upload_failed) lines.push(row("upload failed", `${r.result.upload_failed} (tried again by the next run; see \`status\`)`))
  lines.push(row("unavailable", Object.keys(r.unavailable).length ? list(r.unavailable) : "none"))
  lines.push(row("excluded", Object.keys(r.excluded).length ? list(r.excluded) : "none"))
  lines.push(row("ambiguous", `${r.ambiguous} PR creations that could not be confirmed (never sent)`))
  if (r.stoppedBecause === "sign_in_refused") lines.push(`The sign-in was refused, so the batch stopped with ${r.remaining} left. Reconnect with the Bonez setup command (login), then run again.`)
  else if (!apply) lines.push("Run again with --apply to send.")
  else if (r.remaining) lines.push(`Run again to continue with the ${r.remaining} remaining.`)
  return lines
}

function parse(argv) {
  const out = { apply: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => argv[++i]
    if (a === "--apply") out.apply = true
    else if (a === "--dry-run") out.apply = false
    else if (a === "--json") out.json = true
    else if (a === "--recheck") out.recheck = true
    else if (a === "--directory") out.directory = value()
    else if (a === "--days") out.days = Number(value())
    else if (a === "--limit") out.limit = Number(value())
    else throw new Error(`unknown option ${a}`)
  }
  return out
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const options = parse(process.argv.slice(2))
    const directory = resolve(options.directory ?? process.cwd())
    if (!existsSync(directory)) throw new Error(`${directory} does not exist`)
    const report = await replayOpenCode({ ...options, directory })
    console.log(options.json ? JSON.stringify(report, null, 2) : describeReport(report).join("\n"))
    process.exit(report.ok ? 0 : 1)
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : err}\nusage: node replay.js [--directory <folder>] [--days N] [--limit N] [--apply] [--recheck] [--json]`)
    process.exit(2)
  }
}
