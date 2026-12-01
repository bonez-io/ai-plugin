#!/usr/bin/env node
// bonez-contribute: share your recent coding sessions with a team's Bonez, once, with no account and no install.
//
// A teammate runs the command from the team's share link (`curl -fsSL <server>/contribute/<token>/run | sh`, or
// `irm <server>/contribute/<token>/run.ps1 | iex` on Windows). That script downloads this program, checks its
// SHA-256, runs it with `--gateway <server> --token <token>`, and deletes it. This program:
//
//   1. asks the server which repositories the team works in (`GET /contribute/<token>/info`);
//   2. finds the Claude Code, Codex and Cursor sessions on this computer from the last N days whose working
//      directory is a checkout of one of those repositories (any git remote, ssh or https), with the same
//      readers session capture uses, sub-agent transcripts left out and secrets removed on this computer;
//   3. tells the server how many it found (`POST /found`), and asks "Send them? [Y/n]";
//   4. uploads them in the same format as session capture (`presign` → PUT → `complete`), and exits.
//
// It writes no settings and installs nothing. The only file it keeps is a small one in the system's temporary
// folder holding a random id for this computer and what it already sent with this link, so running it again
// sends only what is new. It talks only to the server it was given, and to the upload address that server hands
// back for each upload.
import { closeSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { homedir, platform, tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import { gzipSync } from "node:zlib"
import { createHash, randomUUID } from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

import {
  allBackfillTargets,
  cursorProjectSlug,
  parseCodexRollout,
  parseCursorFile,
  wireAgentFor,
} from "../bin/bonez-session-sync.mjs"
import { Scrubber, parseClaudeFile } from "../bin/vendor/agent-import.bundle.mjs"

export const VERSION = "0.1.0"

const AGENTS = ["claude", "codex", "cursor"]
const DEFAULT_DAYS = 30
// One upload holds at most this many sessions, or about this much NDJSON before compression: few requests for a
// normal history (rate limits), and a failed upload loses little.
const BATCH_SESSIONS = 20
const BATCH_RAW_BYTES = 4 * 1024 * 1024
const HTTP_TIMEOUT_MS = 30_000
const PUT_TIMEOUT_MS = 120_000
// Before the one retry of `complete` when the server's ingest is busy. Overridable for the tests.
const COMPLETE_RETRY_MS = Number.parseInt(process.env.BONEZ_CONTRIBUTE_RETRY_MS ?? "", 10) >= 0 ? Number.parseInt(process.env.BONEZ_CONTRIBUTE_RETRY_MS, 10) : 3000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------------------------------- repositories

// `host/owner/repo`, lowercase, for a git remote URL: https://host/o/r(.git), http://, ssh://[user@]host[:port]/o/r,
// git://host/o/r, scp-style [user@]host:o/r. Ports and credentials are dropped; a nested group path is kept
// (`gitlab.com/group/sub/repo`). Undefined for anything else (a local path, a file:// remote).
export function normalizeRemote(url) {
  if (typeof url !== "string") return undefined
  const u = url.trim()
  if (!u) return undefined
  let host
  let path
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(u)
  if (!u.includes("://") && scp) {
    host = scp[1]
    path = scp[2]
  } else {
    let parsed
    try {
      parsed = new URL(u)
    } catch {
      return undefined
    }
    if (!["https:", "http:", "ssh:", "git:", "git+ssh:", "ssh+git:"].includes(parsed.protocol)) return undefined
    host = parsed.hostname
    path = decodeURIComponent(parsed.pathname)
  }
  host = host.toLowerCase().replace(/^ssh\.github\.com$/, "github.com")
  const parts = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/").filter(Boolean)
  if (!host || parts.length < 2 || parts.some((p) => p === "." || p === "..")) return undefined
  return `${host}/${parts.join("/")}`.toLowerCase()
}

// The same rule for the ids the server lists (already normalized there; tolerated here with a scheme or `.git`).
export function normalizeRepoId(id) {
  if (typeof id !== "string") return undefined
  const s = id.trim()
  return s.includes("://") || /^[^/]+@/.test(s) ? normalizeRemote(s) : normalizeRemote(`https://${s}`)
}

const remoteCache = new Map()
// The normalized ids of every remote of the repository holding `dir` (forks have the team's repo as `upstream`).
// Empty when `dir` is gone, is no checkout, or git is missing.
export function remoteIdsFor(dir) {
  if (!dir) return []
  if (remoteCache.has(dir)) return remoteCache.get(dir)
  let ids = []
  try {
    if (statSync(dir).isDirectory()) {
      const out = execFileSync("git", ["-C", dir, "config", "--get-regexp", "^remote\\..*\\.url$"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000, maxBuffer: 65536, windowsHide: true,
      })
      ids = [...new Set(out.split("\n").map((l) => normalizeRemote(l.trim().split(/\s+/).slice(1).join(" "))).filter(Boolean))]
    }
  } catch {
    ids = []
  }
  remoteCache.set(dir, ids)
  return ids
}

// The person's git email, if they set one: it names them on the team's page. Never required.
function gitEmail(dir) {
  for (const args of [["config", "--global", "user.email"], dir ? ["-C", dir, "config", "user.email"] : null]) {
    if (!args) continue
    try {
      const v = execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000, windowsHide: true }).trim()
      if (/^[^\s@]+@[^\s@]+$/.test(v)) return v
    } catch {
      /* not set */
    }
  }
  return undefined
}

// ------------------------------------------------------------------------------------------- Cursor folders

// Cursor's transcripts carry no working directory: the folder they sit in (`~/.cursor/projects/<slug>/…`) is the
// workspace path with everything but letters and digits turned into "-" (cursorProjectSlug). The path is
// recovered from Cursor's own record of the workspaces it opened, or else by walking the disk along the slug.
function cursorStorageDirs() {
  const home = homedir()
  if (process.platform === "darwin") return [join(home, "Library", "Application Support", "Cursor", "User", "workspaceStorage")]
  if (process.platform === "win32") return [join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Cursor", "User", "workspaceStorage")]
  return [join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "Cursor", "User", "workspaceStorage")]
}

function filePath(uri) {
  try {
    return uri.startsWith("file:") ? fileURLToPath(uri) : undefined
  } catch {
    return undefined
  }
}

let _cursorMap
export function cursorWorkspaceMap() {
  if (_cursorMap) return _cursorMap
  _cursorMap = new Map()
  for (const root of cursorStorageDirs()) {
    let names = []
    try {
      names = readdirSync(root)
    } catch {
      continue
    }
    for (const name of names) {
      let rec
      try {
        rec = JSON.parse(readFileSync(join(root, name, "workspace.json"), "utf8"))
      } catch {
        continue
      }
      const folder = typeof rec?.folder === "string" ? filePath(rec.folder) : undefined
      if (folder) {
        const slug = cursorProjectSlug(folder)
        if (slug) _cursorMap.set(slug, folder)
        continue
      }
      // A multi-root workspace file: its folder is named after the file; it stands for one directory only when it
      // lists exactly one.
      const file = typeof rec?.workspace === "string" ? filePath(rec.workspace) : undefined
      if (!file) continue
      try {
        const folders = JSON.parse(readFileSync(file, "utf8"))?.folders ?? []
        const only = folders.length === 1 && typeof folders[0]?.path === "string" ? resolve(dirname(file), folders[0].path) : undefined
        const slug = cursorProjectSlug(file)
        if (only && slug) _cursorMap.set(slug, only)
      } catch {
        /* unreadable workspace file */
      }
    }
  }
  return _cursorMap
}

// Follows `slug` down the disk: at each folder, the entries whose own slug is the next part of it. Bounded, and
// only ever reads folder listings.
export function cursorSlugToPath(slug, start) {
  if (!slug) return undefined
  const slugOf = (name) => name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  let root = start
  let rest = slug
  if (!root) {
    const drive = /^([A-Za-z])-(.*)$/.exec(slug)
    if (process.platform === "win32" && drive) {
      root = `${drive[1].toUpperCase()}:\\`
      rest = drive[2]
    } else {
      root = sep
    }
  }
  let visited = 0
  const walk = (dir, remaining, depth) => {
    if (depth > 16 || ++visited > 4000) return undefined
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return undefined
    }
    for (const name of names) {
      const s = slugOf(name)
      if (!s) continue
      const p = join(dir, name)
      if (remaining === s) {
        try {
          if (statSync(p).isDirectory()) return p
        } catch {
          /* gone */
        }
      } else if (remaining.startsWith(`${s}-`)) {
        const hit = walk(p, remaining.slice(s.length + 1), depth + 1)
        if (hit) return hit
      }
    }
    return undefined
  }
  return walk(root, rest, 0)
}

function cursorCwdFor(transcriptPath) {
  const parts = transcriptPath.split(/[\\/]/)
  const at = parts.lastIndexOf("agent-transcripts")
  const slug = at > 0 ? parts[at - 1] : undefined
  if (!slug) return undefined
  return cursorWorkspaceMap().get(slug) ?? cursorSlugToPath(slug)
}

// ------------------------------------------------------------------------------------------- finding sessions

function parseOne(agent, path) {
  const scrubber = new Scrubber()
  let conversation
  if (agent === "claude") conversation = parseClaudeFile(path, scrubber, [], "global")
  else if (agent === "codex") conversation = parseCodexRollout(path, scrubber, [], "global").conversation
  else {
    // No folder to place it in: it has no working directory, so it cannot be one of the team's.
    const cwd = cursorCwdFor(path)
    if (!cwd) return { outside: true }
    conversation = parseCursorFile(path, scrubber, [], "global", cwd)
  }
  return conversation ? { conversation, scrub: scrubber.report() } : null
}

// The sessions from the last `days` days in the team's repositories, newest first, read and redacted, and how many
// others there were. A session counts as the team's when any remote of the checkout it ran in is one of `repos`.
export function findSessions({ repos, days }) {
  const wanted = new Set((repos ?? []).map(normalizeRepoId).filter(Boolean))
  const since = Date.now() - days * 86_400_000
  const { targets } = allBackfillTargets(AGENTS, {}, since)
  const found = []
  let outside = 0
  for (const t of targets) {
    let parsed
    try {
      parsed = parseOne(t.agent, t.transcriptPath)
    } catch {
      parsed = null
    }
    if (!parsed) continue // no messages, or unreadable: not a session
    if (parsed.outside) {
      outside++
      continue
    }
    const cwd = parsed.conversation.workspacePath
    const repo = cwd && isAbsolute(cwd) ? remoteIdsFor(cwd).find((id) => wanted.has(id)) : undefined
    if (!repo) {
      outside++
      continue
    }
    found.push({ agent: t.agent, repo, mtime: t.mtime, ...parsed })
  }
  return { found, outside }
}

// ------------------------------------------------------------------------------------------- the upload

// The format session capture and the desktop importer upload: one `manifest` line, then one `conversation` line per
// session, gzipped. The manifest names no host: a random id stands for this computer.
export function buildContributeBundle(agent, items) {
  const byType = {}
  let total = 0
  for (const it of items) {
    total += it.scrub.total
    for (const [k, v] of Object.entries(it.scrub.byType)) byType[k] = (byType[k] ?? 0) + v
  }
  const manifest = {
    type: "manifest",
    tool: "bonez-contribute",
    toolVersion: VERSION,
    extractedAt: new Date().toISOString(),
    platform: platform(),
    agents: [wireAgentFor(agent)],
    scope: "repo",
    repos: [...new Set(items.map((it) => it.repo))],
    conversationCount: items.length,
    messageCount: items.reduce((n, it) => n + it.conversation.messages.length, 0),
    artifactCount: 0,
    scrubReport: { total, byType },
  }
  const lines = [JSON.stringify(manifest), ...items.map((it) => JSON.stringify({ type: "conversation", ...it.conversation }))]
  return gzipSync(Buffer.from(`${lines.join("\n")}\n`, "utf8"))
}

const sessionKey = (it) => `${wireAgentFor(it.agent)}:${it.conversation.sessionId}`
const contentHash = (it) => createHash("sha256").update(JSON.stringify(it.conversation.messages)).digest("hex").slice(0, 32)

// Upload groups: one agent per upload (the server's presign takes one), at most BATCH_SESSIONS or BATCH_RAW_BYTES each.
function batches(items) {
  const out = []
  for (const agent of AGENTS) {
    let cur = []
    let size = 0
    for (const it of items.filter((x) => x.agent === agent)) {
      const n = JSON.stringify(it.conversation).length
      if (cur.length && (cur.length >= BATCH_SESSIONS || size + n > BATCH_RAW_BYTES)) {
        out.push({ agent, items: cur })
        cur = []
        size = 0
      }
      cur.push(it)
      size += n
    }
    if (cur.length) out.push({ agent, items: cur })
  }
  return out
}

// ------------------------------------------------------------------------------------------- the server

class Stop extends Error {}

// The workspace has not switched sharing on (its server pins no uploader yet): said plainly, and it is not an error.
const UNAVAILABLE = "Sharing isn't switched on for this workspace yet. Nothing was sent; try the link again later."

export function checkGateway(raw) {
  let u
  try {
    u = new URL(String(raw ?? "").trim())
  } catch {
    return undefined
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return undefined
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return undefined
  return u.origin
}

function client(gateway, token, org) {
  const host = new URL(gateway).host
  const base = `${gateway}/contribute/${encodeURIComponent(token)}`
  // What the person reads for each answer the server can give. 404 only ever means the link is no longer valid.
  const explain = (status, code, step) => {
    if (status === 404 || code === "contribute_link_invalid") return "This link has expired or was turned off. Ask for a new one."
    if (code === "contribute_unavailable") return UNAVAILABLE
    if (code === "contribute_machines_cap") return `This link has been used on as many computers as it allows. Ask ${org()}'s admin for a new link.`
    if (code === "contribute_sessions_cap") return "This computer has sent as many sessions as this link takes from one computer."
    if (code === "contribute_bytes_cap") return "This computer has sent as much as this link takes from one computer."
    if (status === 413) return `${org()}'s Bonez has received as much as this link allows.`
    if (status === 429) return "Too many requests right now. Wait a minute and run the command again."
    if (status === 422) return `${host} did not accept what this program sent (HTTP 422${code ? `, ${code}` : ""}). That is a bug in this program, not something you did: please tell ${org()}'s admin.`
    if (status === 503) return `${host} is busy right now (HTTP 503) while ${step}. Run the command again in a few minutes.`
    return `${host} answered with an error (HTTP ${status}) while ${step}. Run the command again later.`
  }
  const call = async (method, path, body, step) => {
    let res
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: { accept: "application/json", ...(body !== undefined && { "content-type": "application/json" }), "user-agent": `bonez-contribute/${VERSION}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
    } catch {
      throw new Stop(`Could not reach ${host}. Check your internet connection and run the command again.`)
    }
    const text = await res.text().catch(() => "")
    let json = {}
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = {}
    }
    if (!res.ok) {
      const code = typeof json?.code === "string" ? json.code : typeof json?.detail?.code === "string" ? json.detail.code : undefined
      throw Object.assign(new Stop(explain(res.status, code, step)), { status: res.status, code })
    }
    return json
  }
  return {
    info: () => call("GET", "/info", undefined, "looking up the link"),
    found: (body) => call("POST", "/found", body, "reporting what was found"),
    presign: (body) => call("POST", "/presign", body, "preparing an upload"),
    complete: (id) => call("POST", `/uploads/${encodeURIComponent(id)}/complete`, {}, "finishing an upload"),
    put: async (url, gz, contentType) => {
      let target
      try {
        target = new URL(url)
      } catch {
        throw new Stop(`${host} answered with an upload address that is not understood.`)
      }
      // The upload address comes from the server (storage it chose); plain http only back to the server itself.
      if (target.protocol !== "https:" && target.origin !== gateway) throw new Stop(`${host} answered with an upload address that is not https.`)
      let res
      try {
        res = await fetch(target, { method: "PUT", headers: { "content-type": contentType || "application/gzip" }, body: gz, signal: AbortSignal.timeout(PUT_TIMEOUT_MS) })
      } catch {
        throw new Stop(`Could not upload to ${target.host}. Check your internet connection and run the command again.`)
      }
      if (!res.ok) throw new Stop(`The upload to ${target.host} failed (HTTP ${res.status}). Run the command again later.`)
    },
  }
}

// ------------------------------------------------------------------------------------------- this computer

// A random id for this computer and this link, and what was already sent with it, in the system's temporary folder
// (gone when it is cleaned). Lets a second run send only what is new; never anything else.
function memoryPath(gateway, token) {
  const h = createHash("sha256").update(`${gateway}\n${token}`).digest("hex").slice(0, 20)
  return join(tmpdir(), `bonez-contribute-${h}.json`)
}
// `machineId`: the id the team's page gave this computer (`--machine-id`). It wins over the remembered one; what was
// remembered under another id (sent sessions, the totals the limits count) is not carried over, so the page that
// asked sees this run's whole count arrive under its id.
const MACHINE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
function loadMemory(path, machineId) {
  try {
    const m = JSON.parse(readFileSync(path, "utf8"))
    if (typeof m?.machine_id === "string" && MACHINE_ID_RE.test(m.machine_id) && (!machineId || m.machine_id === machineId)) {
      const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0)
      return { machine_id: m.machine_id, sent: m.sent && typeof m.sent === "object" ? m.sent : {}, sessions: n(m.sessions), bytes: n(m.bytes) }
    }
  } catch {
    /* first run */
  }
  // `sessions` and `bytes`: what this computer declared to this link on earlier runs (the link's limits are totals).
  return { machine_id: machineId || randomUUID(), sent: {}, sessions: 0, bytes: 0 }
}
function saveMemory(path, mem) {
  try {
    writeFileSync(path, JSON.stringify(mem), { mode: 0o600 })
  } catch {
    /* a re-run then sends again; the server keeps one copy per session */
  }
}

// ------------------------------------------------------------------------------------------- the terminal

const out = (s = "") => process.stdout.write(`${s}\n`)
const tty = Boolean(process.stdout.isTTY)
const bold = (s) => (tty ? `\x1b[1m${s}\x1b[22m` : s)
const dim = (s) => (tty ? `\x1b[2m${s}\x1b[22m` : s)
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// Where the answer to the question comes from. Under `curl … | sh` this program's stdin is the script's pipe, so
// the terminal itself is opened (/dev/tty). With no terminal (CI, a coding agent's shell) there is no one to ask.
function openAnswerFd() {
  if (process.stdin.isTTY) return 0
  if (process.platform === "win32") return undefined
  try {
    return openSync("/dev/tty", "r")
  } catch {
    return undefined
  }
}
function readLine(fd) {
  const buf = Buffer.alloc(1)
  let line = ""
  for (;;) {
    let n
    try {
      n = readSync(fd, buf, 0, 1, null)
    } catch (err) {
      if (err?.code === "EAGAIN") continue
      return null
    }
    if (n === 0) return line.length ? line : null
    const ch = buf.toString("utf8")
    if (ch === "\n") return line
    if (ch !== "\r") line += ch
  }
}

// The team's page for this computer: `<page_url>?machine=<id>`, from the link's `page_url`. Only a plain http(s) address
// whose path is letters, digits and `._~/-` (it is handed to a browser-opening command; on Windows that goes through
// cmd.exe); anything else, or none (an older server), gives no link.
export function pageLink(pageUrl, machineId) {
  let u
  try {
    u = new URL(String(pageUrl ?? ""))
  } catch {
    return undefined
  }
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) return undefined
  if (!/^[A-Za-z0-9._~/-]*$/.test(u.pathname) || !MACHINE_ID_RE.test(machineId)) return undefined
  return `${u.origin}${u.pathname}?machine=${machineId}`
}

// Whether a browser can be opened here: never in CI, over SSH, or (Linux and the like) without a display.
// BONEZ_CONTRIBUTE_NO_OPEN=1 turns it off.
export function canOpenBrowser(env = process.env, plat = process.platform) {
  if (env.BONEZ_CONTRIBUTE_NO_OPEN === "1") return false
  if (env.CI && !["0", "false"].includes(String(env.CI).toLowerCase())) return false
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false
  if (plat === "darwin" || plat === "win32") return true
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
}

// Opens `url` (already checked by pageLink) in the default browser, and does not wait. Silent when it cannot.
function openBrowser(url) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd.exe", ["/d", "/c", "start", "", url]] : ["xdg-open", [url]]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true })
    child.on("error", () => {})
    child.unref()
  } catch {
    /* the link is printed anyway */
  }
}

const HELP = `bonez-contribute ${VERSION}: share your recent coding sessions with your team's Bonez, once.

Usage: bonez-contribute --gateway <server> --token <token> [--days N] [--yes] [--dry-run] [--machine-id <id>]

  --gateway   the team's Bonez server (https://…), from the link you were given
  --token     the link's token
  --days      how far back to look (default: what the link says, usually 30)
  --yes       send without asking
  --dry-run   show what would be sent, and send nothing
  --machine-id  the id the team's page gave this computer (the page's own command passes it)

Only sessions from your team's repositories are sent; secrets are removed on this computer first.
Nothing is installed and no settings are written.`

export function parseArgs(argv) {
  const o = { yes: false, dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const [k, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined]
    const val = () => (inline !== undefined ? inline : argv[++i])
    if (k === "--gateway") o.gateway = val()
    else if (k === "--token") o.token = val()
    else if (k === "--days") o.days = val()
    else if (k === "--yes" || k === "-y") o.yes = true
    else if (k === "--dry-run") o.dryRun = true
    else if (k === "--machine-id") o.machineId = val()
    else if (k === "--help" || k === "-h") o.help = true
    else if (k === "--version") o.version = true
    else o.unknown = a
  }
  return o
}

export async function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv)
  if (o.help || o.version) {
    out(o.help ? HELP : VERSION)
    return 0
  }
  if (o.unknown) {
    process.stderr.write(`Unknown option: ${o.unknown}\n\n${HELP}\n`)
    return 2
  }
  const gateway = checkGateway(o.gateway)
  if (!gateway || !o.token || !/^[A-Za-z0-9._~-]{8,200}$/.test(o.token)) {
    process.stderr.write("This command needs the server and token from your team's link. Copy the command from the link again.\n")
    return 2
  }
  if (o.machineId !== undefined && !MACHINE_ID_RE.test(String(o.machineId))) {
    process.stderr.write("--machine-id must be 8 to 64 letters, digits, '-' or '_'. Copy the command from the link again.\n")
    return 2
  }
  let days
  if (o.days !== undefined) {
    days = Number(o.days)
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      process.stderr.write("--days must be a whole number from 1 to 365.\n")
      return 2
    }
  }

  let orgName = "your team"
  let sent = 0
  const api = client(gateway, o.token, () => orgName)
  try {
    const info = await api.info()
    orgName = typeof info?.org?.name === "string" && info.org.name.trim() ? info.org.name.trim() : orgName
    if (info?.available === false) {
      out(UNAVAILABLE)
      return 0
    }
    const repos = Array.isArray(info?.repos) ? info.repos : []
    days ??= Number.isInteger(info?.days) && info.days > 0 ? info.days : DEFAULT_DAYS
    const maxSessions = Number(info?.limits?.max_sessions_per_machine) > 0 ? Number(info.limits.max_sessions_per_machine) : Infinity
    const maxBytes = Number(info?.limits?.max_bytes) > 0 ? Number(info.limits.max_bytes) : Infinity

    // Who answers the question: the person at a terminal, or `--yes`. With neither, this is a dry run.
    const fd = o.dryRun || o.yes ? undefined : openAnswerFd()
    const willSend = !o.dryRun && (o.yes || fd !== undefined)
    const memPath = memoryPath(gateway, o.token)
    const mem = loadMemory(memPath, o.machineId)

    out(`${bold(`Bonez · ${orgName}`)}`)
    // Started from the terminal rather than from the team's page: the page for this computer, to follow along. A page
    // that started it passed its own id, and is open already.
    const link = willSend && !o.machineId ? pageLink(info?.page_url, mem.machine_id) : undefined
    if (link) {
      out(`Follow along in your browser: ${link}`)
      if (canOpenBrowser()) openBrowser(link)
    }
    out(dim(`Looking for coding sessions from the last ${plural(days, "day")}…`))
    const { found, outside } = findSessions({ repos, days })

    const fresh = found.filter((it) => mem.sent[sessionKey(it)] !== contentHash(it))
    const already = found.length - fresh.length
    // The link's limits are totals for this computer across runs: what earlier runs sent counts. The server keeps the
    // real count (413 when it is reached); this only avoids sending what it would refuse.
    const sessionRoom = Math.max(0, maxSessions - mem.sessions)
    const toSend = fresh.slice(0, sessionRoom)
    const overCap = fresh.length - toSend.length
    const repoCount = new Set(found.map((it) => it.repo)).size

    const others = outside ? ` ${plural(outside, "other")} stay${outside === 1 ? "s" : ""} on your computer.` : ""
    out(
      found.length
        ? `Found ${bold(plural(found.length, "session"))} in ${plural(repoCount, `${orgName} repository`, `${orgName} repositories`)} (last ${plural(days, "day")}).${others}`
        : `No sessions from ${orgName}'s repositories in the last ${plural(days, "day")}.${others}`,
    )
    const perRepo = new Map()
    for (const it of found) perRepo.set(it.repo, (perRepo.get(it.repo) ?? 0) + 1)
    for (const [repo, n] of [...perRepo].sort((a, b) => b[1] - a[1])) out(dim(`  ${repo}  ${n}`))
    if (already) out(`${plural(already, "session")} ${already === 1 ? "was" : "were"} already sent with this link.`)
    if (overCap) {
      out(toSend.length
        ? `This link takes ${plural(maxSessions, "session")} from each computer${mem.sessions ? ` and ${mem.sessions} were sent already` : ""}: the newest ${toSend.length} are sent, ${overCap} older stay here.`
        : `This computer has sent as many sessions as this link takes from one computer: ${overCap} stay here.`)
    }

    if (!willSend) {
      out(o.dryRun ? "Dry run: nothing was sent." : "Nothing was sent: there is no terminal to ask in. To send them, run the same command with --yes.")
      return 0
    }
    // The page shows "Found …" (and who, when git knows) while the person decides.
    const email = gitEmail(found[0]?.conversation.workspacePath)
    await api.found({ machine_id: mem.machine_id, found: found.length, repos: [...perRepo.keys()].sort(), ...(email && { git_email: email }) })
    if (!toSend.length) {
      if (fd !== undefined && fd !== 0) closeSync(fd)
      out("Nothing to send. Nothing was installed.")
      return 0
    }

    if (!o.yes) {
      out(dim("Secrets (API keys, tokens, passwords) are removed on this computer before anything is sent."))
      process.stdout.write(`Send ${toSend.length === found.length ? "them" : plural(toSend.length, "session")} to ${orgName}'s Bonez? [Y/n] `)
      const answer = readLine(fd)
      if (fd !== 0) closeSync(fd)
      if (answer === null || !/^\s*(y|yes)?\s*$/i.test(answer)) {
        out("Nothing was sent.")
        return 0
      }
    }

    let bytes = mem.bytes
    let skippedForSize = 0
    // presign → PUT → complete for one bundle; returns the bytes declared to the server. `complete` answering 409 (the
    // server does not know that upload on this link) is tried once more as a new upload; a second 409 stops. A busy
    // ingest (503 contribute_ingest_unavailable) gets one more `complete` after a pause.
    const upload = async (agent, items, gz) => {
      let declared = 0
      for (let attempt = 1; ; attempt++) {
        const pre = await api.presign({ agent: wireAgentFor(agent), machine_id: mem.machine_id, ...(email && { git_email: email }), sessions: items.length, bytes: gz.length })
        if (typeof pre?.upload_id !== "string" || typeof pre?.url !== "string") throw new Stop(`${new URL(gateway).host} answered in a way this program does not understand. Ask for a new link.`)
        declared += gz.length
        await api.put(pre.url, gz, pre.content_type)
        try {
          await api.complete(pre.upload_id)
          return declared
        } catch (err) {
          if (err?.status === 409 && attempt === 1) continue
          if (err?.status === 409) throw new Stop(`${new URL(gateway).host} lost track of an upload twice (HTTP 409). Run the command again later: what was sent already is not sent twice.`)
          if (err?.code !== "contribute_ingest_unavailable") throw err
          await sleep(COMPLETE_RETRY_MS)
          await api.complete(pre.upload_id)
          return declared
        }
      }
    }
    const progress = () => (tty ? process.stdout.write(`\r\x1b[2KSending… ${sent}/${toSend.length}`) : out(`Sending… ${sent}/${toSend.length}`))
    progress()
    for (const b of batches(toSend)) {
      let items = b.items
      let gz = buildContributeBundle(b.agent, items)
      // Within the link's size allowance (a total for this computer, earlier runs included): drop the oldest of this
      // upload until it fits.
      while (items.length && bytes + gz.length > maxBytes) {
        items = items.slice(0, -1)
        skippedForSize++
        gz = items.length ? buildContributeBundle(b.agent, items) : gz
      }
      if (!items.length) continue
      const declared = await upload(b.agent, items, gz)
      bytes += declared
      sent += items.length
      for (const it of items) mem.sent[sessionKey(it)] = contentHash(it)
      mem.sessions += items.length
      mem.bytes += declared
      saveMemory(memPath, mem)
      progress()
    }
    if (tty) out()
    if (skippedForSize) out(`${plural(skippedForSize, "older session")} did not fit in what this link takes, and stay${skippedForSize === 1 ? "s" : ""} here.`)
    out(`${bold("Done.")} ${plural(sent, "session")} sent to ${orgName}'s Bonez. Nothing was installed.`)
    return 0
  } catch (err) {
    if (tty) process.stdout.write("\r\x1b[2K")
    const before = sent ? `${plural(sent, "session")} ${sent === 1 ? "was" : "were"} sent before that; nothing more was.\n` : ""
    if (err instanceof Stop) {
      // A workspace that switched sharing off between /info and the upload: the same plain line, not an error.
      if (err.code === "contribute_unavailable") {
        out(err.message)
        if (before) process.stdout.write(before)
        return 0
      }
      process.stderr.write(`${err.message}\n${before}`)
      return 1
    }
    process.stderr.write(`Something went wrong: ${err instanceof Error ? err.message : String(err)}\n${before || "Nothing more was sent.\n"}`)
    return 1
  }
}

// Run when started as a program (node, or the compiled binary), not when a test imports it.
const isMain = (() => {
  if (process.env.BONEZ_CONTRIBUTE_NO_MAIN === "1") return false
  // Bun knows the entry point even in a compiled Windows executable with a virtual file URL.
  if (typeof import.meta.main === "boolean") return import.meta.main
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()
if (isMain) process.exitCode = (await main()) ?? 0

