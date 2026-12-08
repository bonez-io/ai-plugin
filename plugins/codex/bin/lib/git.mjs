// Local Git lookups shared by the recall hook and session capture. Synchronous, short timeouts,
// stderr dropped: a missing Git or a scratch directory throws and the caller treats it as "no repo".
import { execFileSync } from "node:child_process"

export const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], {
  encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 600, maxBuffer: 8192,
}).trim()

// `owner/name` (or `group/sub/name`) from the origin remote of the repository holding `dir`.
export function originRepo(dir) {
  const origin = git(dir, "config", "--get", "remote.origin.url").replace(/\/$/, "").replace(/\.git$/, "")
  // https://host[:port]/o/n, ssh://git@host[:port]/o/n, or scp-style git@host:o/n. Credentials in the URL do not match.
  return /^(?:(?:https:\/\/|ssh:\/\/git@)[a-zA-Z0-9.-]+(?::\d+)?\/|git@[a-zA-Z0-9.-]+:)([\w.-]+(?:\/[\w.-]+)+)$/.exec(origin)?.[1]
}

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

// The same rule for the ids a Bonez server lists (already normalized there; tolerated here with a scheme or `.git`).
export function normalizeRepoId(id) {
  if (typeof id !== "string") return undefined
  const s = id.trim()
  return s.includes("://") || /^[^/]+@/.test(s) ? normalizeRemote(s) : normalizeRemote(`https://${s}`)
}

// The normalized ids of every remote of the repository holding `dir`, origin first (a fork has the team's
// repository as `upstream`). Throws when `dir` is no checkout or Git is missing.
export function remoteIds(dir, timeout = 600) {
  const out = execFileSync("git", ["-C", dir, "config", "--get-regexp", "^remote\\..*\\.url$"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout, maxBuffer: 65536, windowsHide: true,
  })
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean)
  lines.sort((a, b) => Number(b.startsWith("remote.origin.url ")) - Number(a.startsWith("remote.origin.url ")))
  return [...new Set(lines.map((l) => normalizeRemote(l.split(/\s+/).slice(1).join(" "))).filter(Boolean))]
}
