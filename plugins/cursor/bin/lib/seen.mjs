// What a session was already shown: Bonez never repeats an item inside one session, however many prompts and file
// touches ask. An item is a record line (it carries a handle such as `~<32 hex>` or `m:<hex>`) or one record of the
// file page's JSON line; everything else in a page (headings, the entity update block) passes through. Only short
// hashes are kept, in a file named by a hash of the session id, beside the computer credential. Node built-ins only.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { credentialFile } from "./credential.mjs"

const MAX_KEPT = 400
const MAX_AGE_MS = 3 * 24 * 3600_000
const HANDLE = /~[0-9a-f]{16,}|\bm:[0-9a-f]{8,}/
const FILE_RECORDS = "Bonez records for this file (source data): "
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16)
const stateDir = () => join(dirname(credentialFile()), "hook-state")
const fileFor = (session) => join(stateDir(), `seen-${hash(`session:${session}`)}.json`)

function load(session) {
  try {
    const kept = JSON.parse(readFileSync(fileFor(session), "utf8"))
    return Array.isArray(kept) ? kept.filter((h) => typeof h === "string") : []
  } catch {
    return []
  }
}

function store(session, kept) {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(fileFor(session), JSON.stringify(kept.slice(-MAX_KEPT)), { mode: 0o600 })
  } catch {
    // The next page may repeat an item; nothing else depends on this.
  }
}

// The session starts afresh (the conversation was cleared or compacted: what was shown is no longer in it).
export function forgetSeen(session) {
  try {
    rmSync(fileFor(session), { force: true })
  } catch {
    // none
  }
}

// A session start sweeps the state of sessions older than three days.
export function pruneSeen() {
  try {
    for (const name of readdirSync(stateDir())) {
      const file = join(stateDir(), name)
      if (name.startsWith("seen-") && Date.now() - statSync(file).mtimeMs > MAX_AGE_MS) rmSync(file, { force: true })
    }
  } catch {
    // none yet
  }
}

// `text` without the items this session was shown; `items` is how many are new and `total` how many the page held.
// A page whose items were all shown before comes back empty (its headings alone say nothing). With no session id
// nothing is remembered.
export function unseen(session, text) {
  if (typeof session !== "string" || !session || typeof text !== "string") return { text, items: 0, total: 0 }
  const kept = load(session)
  const known = new Set(kept)
  const fresh = []
  let total = 0
  let inUpdate = false
  const lines = []
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("<bonez_entity_update>")) inUpdate = true
    if (inUpdate) {
      lines.push(line)
      if (line.startsWith("</bonez_entity_update>")) inUpdate = false
      continue
    }
    if (line.startsWith(FILE_RECORDS)) {
      let records
      try {
        records = JSON.parse(line.slice(FILE_RECORDS.length))
      } catch {
        lines.push(line)
        continue
      }
      if (!Array.isArray(records)) {
        lines.push(line)
        continue
      }
      total += records.length
      const next = records.filter((record) => !known.has(hash(JSON.stringify(record))))
      for (const record of next) {
        const h = hash(JSON.stringify(record))
        known.add(h)
        fresh.push(h)
      }
      if (next.length) lines.push(FILE_RECORDS + JSON.stringify(next))
      continue
    }
    if (HANDLE.test(line)) {
      total++
      const h = hash(line.trim())
      if (known.has(h)) continue
      known.add(h)
      fresh.push(h)
    }
    lines.push(line)
  }
  if (fresh.length) store(session, [...kept, ...fresh])
  // Nothing new in a page that had items: only its headings are left, and those say nothing.
  if (total > 0 && fresh.length === 0) return { text: dropHeadings(lines), items: 0, total }
  return { text: lines.join("\n").trim(), items: fresh.length, total }
}

// What is left of a page whose items were all shown: only the entity update block, if it had one.
function dropHeadings(lines) {
  const joined = lines.join("\n")
  const update = /(?:^|\n)(<bonez_entity_update>\n[^<>]*\n<\/bonez_entity_update>)\s*$/.exec(joined)
  return update ? update[1] : ""
}
