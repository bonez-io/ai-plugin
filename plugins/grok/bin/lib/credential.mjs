// The computer credential: one Bonez sign-in per computer, read by every hook of every harness.
//
//   ~/.bonez/credentials.json (mode 600), or the OS keychain entry `bonez` where there is one:
//   { "version": 1, "server": "https://gateway.bonez.io", "org": "<org id>", "token": "...",
//     "refresh_token": "..." | null, "expires_at": "<ISO time>" | null,
//     "scopes": ["bonez:read", "bonez:memory", "bonez:sessions"], "session_saving": true | false }
//
// Whichever harness is used first asks for the sign-in (the Bonez page, once); a harness installed later finds
// this and asks nothing. The credential is for one organization: a folder of another organization's repository
// is never sent through it (orgVerdict in bonez-session-sync.mjs). The gateway issues it with recall (read and
// memory) and session saving, nothing else, and revokes it from Settings -> Bonez Plugin.
//
// `token` is a key from the connect page (no refresh token, no expiry) or an OAuth access token (refreshed
// here with its refresh token). Node built-ins only (Node 18+).
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { scryptSync } from "node:crypto"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { spawnSync } from "node:child_process"
import { SHIPPED_CLIENT_ID } from "./client-id.mjs"

export const VERSION = 1
export const SCOPE_READ = "bonez:read"
export const SCOPE_MEMORY = "bonez:memory"
export const SCOPE_SESSIONS = "bonez:sessions"
export const COMPUTER_SCOPES = [SCOPE_READ, SCOPE_MEMORY, SCOPE_SESSIONS]
const KEYCHAIN_SERVICE = "bonez"
const KEYCHAIN_ACCOUNT = "credentials"
const SKEW_MS = 120_000
const LOCK_STALE_MS = 30_000
const KEYCHAIN_TIMEOUT_MS = 2_500
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"]

// BONEZ_CREDENTIALS_FILE names the file; an explicit session-sync data folder (BONEZ_SESSION_SYNC_DATA) holds it too.
// Either one means a deliberate store: the file, never the keychain.
const explicitFile = () => process.env.BONEZ_CREDENTIALS_FILE || (process.env.BONEZ_SESSION_SYNC_DATA ? join(process.env.BONEZ_SESSION_SYNC_DATA, "credentials.json") : "")
export const credentialFile = () => explicitFile() || join(homedir(), ".bonez", "credentials.json")

// One name for session saving: `bonez:sessions`, the sign-in service's own scope. A credential saved with the earlier
// `bonez:upload` reads as `bonez:sessions`.
const SCOPE_ALIASES = { "bonez:upload": SCOPE_SESSIONS, upload: SCOPE_SESSIONS, sessions: SCOPE_SESSIONS, read: SCOPE_READ, memory: SCOPE_MEMORY }
export function normalizeScopes(scopes) {
  const list = Array.isArray(scopes) ? scopes : typeof scopes === "string" ? scopes.split(/\s+/) : []
  return [...new Set(list.filter(s => typeof s === "string" && s).map(s => SCOPE_ALIASES[s] ?? s))]
}

// A plain https address (or http on this machine), no user name, path or query: where a credential may go.
export function serverAllowed(base) {
  try {
    const url = new URL(base)
    const local = LOCAL_HOSTS.includes(url.hostname)
    return !url.username && !url.password && !url.search && !url.hash && (url.pathname === "/" || url.pathname === "") &&
      (url.protocol === "https:" || (local && url.protocol === "http:"))
  } catch {
    return false
  }
}

// A credential read from disk, or undefined when it is not one this code understands.
function parse(raw) {
  let value
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : raw
  } catch {
    return undefined
  }
  if (!value || typeof value !== "object" || value.version !== VERSION) return undefined
  if (typeof value.token !== "string" || !value.token.trim() || typeof value.server !== "string" || !serverAllowed(value.server)) return undefined
  const org = typeof value.org === "string" ? value.org : ""
  const expires = typeof value.expires_at === "string" && Number.isFinite(Date.parse(value.expires_at)) ? value.expires_at : null
  return {
    ...value,
    version: VERSION,
    server: new URL(value.server).origin,
    org,
    token: value.token.trim(),
    refresh_token: typeof value.refresh_token === "string" && value.refresh_token ? value.refresh_token : null,
    expires_at: expires,
    scopes: normalizeScopes(value.scopes),
    session_saving: value.session_saving === true,
  }
}

// ---- where it is kept -------------------------------------------------------------------------

function onPath(name) {
  const win = process.platform === "win32"
  for (const dir of (process.env.PATH ?? "").split(win ? ";" : ":")) {
    if (!dir) continue
    for (const ext of win ? ["", ".exe", ".cmd"] : [""]) if (existsSync(join(dir, name + ext))) return true
  }
  return false
}

// "keychain" when this computer has one we can use and nothing asks for the file; else "file".
// BONEZ_CREDENTIAL_STORE=file|keychain forces one (tests, shared machines).
export function storeKind() {
  // Node's test workers and their child processes inherit this marker. A temporary
  // HOME does not isolate the OS credential store, even for a lookup or logout.
  if (process.env.NODE_TEST_CONTEXT) return "file"
  const forced = process.env.BONEZ_CREDENTIAL_STORE
  if (forced === "file" || explicitFile()) return "file"
  if (process.platform === "darwin" && onPath("security")) return "keychain"
  if (process.platform === "linux" && onPath("secret-tool") && (process.env.DBUS_SESSION_BUS_ADDRESS || forced === "keychain")) return "keychain"
  return "file"
}

function keychainRun(args, input) {
  const darwin = process.platform === "darwin"
  const command = darwin ? "security" : "secret-tool"
  const r = spawnSync(command, args, { input, encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS, stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
  return r.status === 0 ? r.stdout : undefined
}

// A hook asks for the credential several times in one run; each keychain read starts a process. Kept for a moment.
let kept
function keychainRead() {
  if (kept && Date.now() - kept.at < 1_000) return kept.text
  const text = keychainFetch()
  kept = { at: Date.now(), text }
  return text
}

function keychainFetch() {
  const out = process.platform === "darwin"
    ? keychainRun(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"])
    : keychainRun(["lookup", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT])
  return out?.trim() || undefined
}

function keychainWrite(text) {
  kept = undefined
  if (process.platform === "darwin") {
    // `security` has no stdin form for the secret: the hex of the JSON is on its command line for an instant.
    return keychainRun(["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-X", Buffer.from(text).toString("hex")]) !== undefined
  }
  return keychainRun(["store", "--label=Bonez", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT], text) !== undefined
}

function keychainDelete() {
  kept = undefined
  if (process.platform === "darwin") keychainRun(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT])
  else keychainRun(["clear", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT])
}

// macOS prints a keychain secret as hex when it is not plain text.
const unhex = (text) => /^[0-9a-f]+$/i.test(text) && text.length % 2 === 0 && !text.startsWith("{") ? Buffer.from(text, "hex").toString("utf8") : text

// ---- read, write, remove ----------------------------------------------------------------------

// The saved credential, or undefined. The file first (no process to start), then the keychain.
export function readCredential() {
  try {
    return parse(readFileSync(credentialFile(), "utf8"))
  } catch (err) {
    if (err.code !== "ENOENT") return undefined
  }
  if (storeKind() === "keychain") {
    const text = keychainRead()
    if (text) return parse(unhex(text))
  }
}

function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  chmodSync(temp, 0o600) // the umask can only narrow the mode above; say it anyway
  renameSync(temp, path)
}

// Saves `credential` (the fields of the file above; version is added). Returns where it went: "keychain" or "file".
export function writeCredential(credential) {
  const value = parse({ ...credential, version: VERSION })
  if (!value) throw new Error("not a usable Bonez credential")
  const text = `${JSON.stringify(value, null, 2)}\n`
  if (storeKind() === "keychain" && keychainWrite(text.trim())) {
    rmSync(credentialFile(), { force: true })
    return "keychain"
  }
  writeFileAtomic(credentialFile(), text)
  return "file"
}

export function clearCredential() {
  rmSync(credentialFile(), { force: true })
  if (storeKind() === "keychain") keychainDelete()
}

// The name other tools (the OpenCode plugin) import it by.
export const readComputerCredential = readCredential

// ---- who may use it ---------------------------------------------------------------------------

export const hasScope = (credential, scope) => normalizeScopes(credential?.scopes).includes(normalizeScopes([scope])[0])

// Session saving is on only when the person said yes AND the server issued the sessions scope with this credential.
export const savingOn = (credential) => Boolean(credential?.session_saving) && hasScope(credential, SCOPE_SESSIONS)

export function setSessionSaving(on) {
  return withCredentialStore((credential) => {
    if (!credential || credential.session_saving === Boolean(on)) return credential
    const next = { ...credential, session_saving: Boolean(on) }
    writeCredential(next)
    return next
  })
}

// ---- refresh ----------------------------------------------------------------------------------

function takeLock(lock, timeoutMs = 5_000) {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"))
      return true
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock)
          continue
        }
      } catch {
        // A contending writer may already have released it. Still respect the deadline.
      }
      if (Date.now() > deadline) return false
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
}

// Short read/modify/write sections only. Login and opt-out need not wait for discovery or a token request.
export function withCredentialStore(fn) {
  const lock = `${credentialFile()}.write-lock`
  if (!takeLock(lock)) throw new Error("Bonez sign-in is busy; try again shortly")
  try {
    kept = undefined
    return fn(readCredential())
  } finally {
    rmSync(lock, { force: true })
  }
}

async function fetchJson(url, init) {
  let res
  try {
    res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(8_000) })
  } catch (err) {
    if (err && typeof err === "object") err.host = new URL(url).host // fetch's own error names no host
    throw err
  }
  let json
  try {
    json = await res.json()
  } catch {
    json = undefined
  }
  return { ok: res.ok, status: res.status, json }
}

// The token endpoint is the gateway's own authorization server's (RFC 9728, then OIDC discovery); nothing is held here.
async function tokenEndpoint(server) {
  const prm = await fetchJson(`${server}/.well-known/oauth-protected-resource`)
  const issuer = prm.json?.authorization_servers?.[0]
  if (!prm.ok || typeof issuer !== "string") return undefined
  const base = issuer.replace(/\/+$/, "")
  const meta = await fetchJson(`${base}/.well-known/openid-configuration`)
  const endpoint = meta.json?.token_endpoint
  if (!meta.ok || typeof endpoint !== "string") return undefined
  try {
    return new URL(endpoint).protocol === "https:" || LOCAL_HOSTS.includes(new URL(endpoint).hostname) ? endpoint : undefined
  } catch {
    return undefined
  }
}

const stale = (credential) => credential.expires_at !== null && Date.parse(credential.expires_at) - Date.now() < SKEW_MS

// The credential with a token that is good for a while: the saved one, or one refreshed with its refresh token.
// Undefined when it is stale and cannot be refreshed (revoked, no refresh token, the server is down).
// `throwing`: the reason, as an Error (with `host` when the server could not be reached), for a caller that logs it.
// One refresh at a time across processes: several hooks start together, and a rotating refresh token used twice
// reads as stolen. Inside the lock the file is read again, since another process may have refreshed already.
export async function freshCredential(credential = readCredential(), { throwing = false } = {}) {
  if (!credential) return undefined
  try {
    if (credential.reconnect_required) throw new Error(RECONNECT)
    if (!stale(credential)) return credential
    return await refresh(credential)
  } catch (err) {
    if (throwing) throw err
    return undefined
  }
}

// Only a refresh can carry a waiting worker across a token change. A new login, even with the
// same client and organization, is a different sign-in. Never store a second copy of the old tokens.
const sameGeneration = (a, b) => a.server === b.server && a.org === b.org && a.client_id === b.client_id &&
  a.token === b.token && a.refresh_token === b.refresh_token

// Older sign-ins have no id yet. Workers sharing that file must derive the same opaque id before the
// first rotation. Retain the id across rotations; never derive it again from the replacement tokens.
export const signInId = (c) => c.sign_in_id ?? scryptSync(
  JSON.stringify([c.token, c.refresh_token]), JSON.stringify(["bonez-sign-in", c.server, c.org, c.client_id]), 32,
).toString("hex")
const changed = () => new Error("Bonez sign-in changed; retry with the current settings")
export const RECONNECT = "Bonez session capture needs a new sign-in. Run `bonez-session-sync.mjs login` to reconnect with the same capture settings."

async function refresh(credential) {
  const lock = `${credentialFile()}.lock`
  if (!takeLock(lock)) throw new Error("Bonez sign-in refresh is busy; try again shortly")
  try {
    kept = undefined
    const current = readCredential()
    if (!current) throw changed()
    if (!sameGeneration(current, credential)) {
      if (signInId(current) === signInId(credential) && !stale(current)) return current
      throw changed()
    }
    if (!stale(current)) return current
    if (current.reconnect_required || !current.refresh_token) throw new Error(RECONNECT)
    const commit = (fields) => withCredentialStore((latest) => {
      if (!latest || !sameGeneration(latest, current)) throw changed()
      const next = { ...latest, ...fields }
      writeCredential(next)
      return next
    })
    const endpoint = await tokenEndpoint(current.server)
    if (!endpoint) throw new Error(`${new URL(current.server).host} does not say where to refresh a sign-in`)
    const res = await fetchJson(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: current.refresh_token, client_id: current.client_id || SHIPPED_CLIENT_ID }).toString(),
    })
    if (!res.ok || typeof res.json?.access_token !== "string") {
      // Never persist or print a provider's free-form description: it can contain credentials.
      if ([401, 403].includes(res.status) || (res.status === 400 &&
        ["invalid_grant", "invalid_client", "unauthorized_client", "unauthorized", "access_denied"].includes(res.json?.error))) {
        commit({ reconnect_required: true })
        throw new Error(RECONNECT)
      }
      throw new Error(`token service returned HTTP ${res.status}`)
    }
    const next = {
      sign_in_id: signInId(current),
      token: res.json.access_token,
      // Auth0 leaves the field out when it does not rotate.
      refresh_token: res.json.refresh_token ?? current.refresh_token,
      expires_at: new Date(Date.now() + (Number(res.json.expires_in) || 3600) * 1000).toISOString(),
    }
    // A refresh can narrow the saved grant, never widen it. An omitted scope keeps the original grant.
    if (typeof res.json.scope === "string") next.scopes = normalizeScopes(res.json.scope).filter(scope => current.scopes.includes(scope))
    return commit(next)
  } finally {
    rmSync(lock, { force: true })
  }
}

// What a hook may use for `scope`: the credential (refreshed if need be), or undefined when there is none or it was
// not issued with that scope. A credential without the recall scopes is never sent to the recall tool.
export async function credentialFor(scope) {
  const credential = readCredential()
  if (!credential || (scope && !hasScope(credential, scope))) return undefined
  const fresh = await freshCredential(credential)
  return scope && !hasScope(fresh, scope) ? undefined : fresh
}
