// The computer credential: one Bonez sign-in per computer, read by every hook of every harness.
//
// Covers its store (file, mode 600, one function every hook reads it with), its refresh (one at a time across
// processes), its scopes (a hook recalls only with a credential that was issued with recall), another
// organization's repository (it gets nothing), one sign-in across two harnesses (the second asks nothing), and the
// counts the hooks may send (nothing but counts).
//
// Offline and dependency-free (Node's built-in runner).
// Run: node --test tests/credential.test.mjs   (or ./tests/test_credential.sh)
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createServer } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { startStubOAuth } from "./lib/stub-oauth.mjs"

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..")
const CREDENTIAL = pathToFileURL(join(REPO, "bin", "lib", "credential.mjs")).href
const RECALL_HOOK = join(REPO, "bin", "bonez-recall-hook.mjs")
const SYNC = join(REPO, "bin", "bonez-session-sync.mjs")

const roots = []
process.on("exit", () => roots.forEach((d) => rmSync(d, { recursive: true, force: true })))
const freshDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), `bonez-${prefix}-`))
  roots.push(dir)
  return dir
}

// Token-shaped strings are built at run time (the repository's secret scan reads this file).
const key = (name) => ["b", "nz_", name].join("")

// Runs `source` (an ES module body) in a child process with this credential file and returns what it printed.
function node(file, source, env = {}) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import * as c from ${JSON.stringify(CREDENTIAL)}\n${source}`], {
    encoding: "utf8", env: { ...process.env, BONEZ_CREDENTIALS_FILE: file, BONEZ_CREDENTIAL_STORE: "file", ...env },
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

// The same, without blocking this process: a test whose child talks to a stub server running here needs it.
function nodeAsync(file, source, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import * as c from ${JSON.stringify(CREDENTIAL)}\n${source}`], {
      env: { ...process.env, BONEZ_CREDENTIALS_FILE: file, BONEZ_CREDENTIAL_STORE: "file", ...env },
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (d) => { out += d })
    child.stderr.on("data", (d) => { err += d })
    child.on("error", reject)
    child.on("close", (status) => (status === 0 ? resolve(out) : reject(new Error(`exit ${status}: ${err}`))))
  })
}

const sample = (server, extra = {}) => ({
  server, org: "org_acme", token: key("one"), refresh_token: null, expires_at: null,
  scopes: ["bonez:read", "bonez:memory", "bonez:sessions"], session_saving: true, ...extra,
})

describe("the store", () => {
  test("test workers cannot read, overwrite or delete OS credentials, even with keychain forced", { skip: process.platform === "win32" }, () => {
    const home = freshDir("cred-no-os-store")
    const marker = join(home, "called")
    for (const name of ["security", "secret-tool"]) {
      writeFileSync(join(home, name), `#!/bin/sh\necho called > "${marker}"\nexit 1\n`, { mode: 0o755 })
    }
    const out = node("", `
      c.readCredential()
      const where = c.writeCredential(${JSON.stringify(sample("https://gateway.bonez.io"))})
      c.clearCredential()
      console.log(where)`, {
      HOME: home, PATH: home, BONEZ_SESSION_SYNC_DATA: "", BONEZ_CREDENTIAL_STORE: "keychain",
      NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT || "child-v8",
    })
    assert.equal(out.trim(), "file")
    assert.equal(existsSync(marker), false)
  })

  test("is a file, mode 600, that a read returns whole; the explicit file or data folder never reaches the keychain", () => {
    const dir = freshDir("cred-store")
    const file = join(dir, "sub", "credentials.json")
    const out = JSON.parse(node(file, `
      const where = c.writeCredential(${JSON.stringify(sample("https://gateway.bonez.io"))})
      console.log(JSON.stringify({ where, kind: c.storeKind(), read: c.readCredential(), same: c.readComputerCredential() }))`))
    assert.equal(out.where, "file")
    assert.equal(out.kind, "file")
    assert.deepEqual(out.read, { ...sample("https://gateway.bonez.io"), version: 1 })
    assert.deepEqual(out.same, out.read)
    assert.equal((statSync(file).mode & 0o777).toString(8), "600")
    assert.equal((statSync(dirname(file)).mode & 0o777).toString(8), "700")
    const kept = JSON.parse(readFileSync(file, "utf8"))
    assert.deepEqual(Object.keys(kept).sort(), ["expires_at", "org", "refresh_token", "scopes", "server", "session_saving", "token", "version"])
    // A data folder named by BONEZ_SESSION_SYNC_DATA holds it too.
    const data = freshDir("cred-data")
    const out2 = node("", `c.writeCredential(${JSON.stringify(sample("https://gateway.bonez.io"))}); console.log(c.credentialFile(), c.storeKind())`, {
      BONEZ_CREDENTIALS_FILE: "", BONEZ_SESSION_SYNC_DATA: data })
    assert.equal(out2.trim(), `${join(data, "credentials.json")} file`)
    assert.ok(existsSync(join(data, "credentials.json")))
  })

  test("where the computer has a keychain (secret-tool here) the credential goes there, and no file is left", { skip: process.platform !== "linux" }, () => {
    const home = freshDir("cred-keychain")
    const bin = join(home, "bin")
    mkdirSync(bin)
    const vault = join(home, "vault")
    // A stand-in for secret-tool: `store` keeps stdin, `lookup` prints it, `clear` forgets it.
    writeFileSync(join(bin, "secret-tool"), `#!/bin/sh\ncase "$1" in\n  store) /bin/cat > "${vault}" ;;\n  lookup) [ -f "${vault}" ] && /bin/cat "${vault}" || exit 1 ;;\n  clear) /bin/rm -f "${vault}" ;;\nesac\n`, { mode: 0o755 })
    // Only the fake executable is reachable in this subprocess.
    const env = { HOME: home, PATH: bin, NODE_TEST_CONTEXT: "", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent", BONEZ_CREDENTIALS_FILE: "", BONEZ_SESSION_SYNC_DATA: "", BONEZ_CREDENTIAL_STORE: "" }
    const out = JSON.parse(node("", `
      const where = c.writeCredential(${JSON.stringify(sample("https://gateway.bonez.io"))})
      const read = c.readCredential()
      c.clearCredential()
      console.log(JSON.stringify({ where, kind: c.storeKind(), token: read?.token, after: c.readCredential() ?? null }))`, env))
    assert.deepEqual(out, { where: "keychain", kind: "keychain", token: key("one"), after: null })
    assert.ok(!existsSync(join(home, ".bonez", "credentials.json")))
  })

  test("what is not a credential reads as none: wrong version, no token, a server that is not https (or this machine)", () => {
    const dir = freshDir("cred-bad")
    const file = join(dir, "credentials.json")
    const read = (value) => {
      writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
      return JSON.parse(node(file, "console.log(JSON.stringify(c.readCredential() ?? null))"))
    }
    assert.equal(read("not json"), null)
    assert.equal(read({ ...sample("https://gateway.bonez.io"), version: 2 }), null)
    assert.equal(read({ ...sample("https://gateway.bonez.io"), version: 1, token: "  " }), null)
    assert.equal(read({ ...sample("http://gateway.example.com"), version: 1 }), null)
    assert.equal(read({ ...sample("https://user:pw@gateway.bonez.io"), version: 1 }), null)
    assert.equal(read({ ...sample("https://gateway.bonez.io/mcp"), version: 1 }), null)
    assert.ok(read({ ...sample("http://127.0.0.1:9"), version: 1 }))
    // Writing one of those is refused, not saved half-way.
    const thrown = node(file, `try { c.writeCredential(${JSON.stringify(sample("http://gateway.example.com"))}); console.log("saved") } catch (e) { console.log("refused") }`)
    assert.equal(thrown.trim(), "refused")
  })

  test("scopes are named the credential file's way, whichever way the server names them", () => {
    const out = JSON.parse(node(join(freshDir("cred-scopes"), "c.json"), `
      console.log(JSON.stringify([c.normalizeScopes(["sessions", "read", "bonez:memory"]), c.normalizeScopes("bonez:read bonez:sessions offline_access"), c.normalizeScopes(undefined)]))`))
    assert.deepEqual(out, [["bonez:sessions", "bonez:read", "bonez:memory"], ["bonez:read", "bonez:sessions", "offline_access"], []])
  })

  test("a credential saved with the earlier bonez:upload scope reads as bonez:sessions", () => {
    const file = join(freshDir("cred-legacy-scope"), "credentials.json")
    writeFileSync(file, JSON.stringify({ version: 1, ...sample("https://gateway.bonez.io", { scopes: ["bonez:read", "bonez:upload"] }) }))
    const out = JSON.parse(node(file, "const x = c.readCredential(); console.log(JSON.stringify([x.scopes, c.savingOn(x), c.hasScope(x, 'bonez:sessions')]))"))
    assert.deepEqual(out, [["bonez:read", "bonez:sessions"], true, true])
  })

  test("session saving is on only when the person said yes and the credential holds the sessions scope", () => {
    const out = JSON.parse(node(join(freshDir("cred-saving"), "c.json"), `
      const a = { scopes: ["bonez:read", "bonez:sessions"], session_saving: true }
      const b = { scopes: ["bonez:read", "bonez:memory"], session_saving: true }
      const d = { scopes: ["bonez:read", "bonez:sessions"], session_saving: false }
      console.log(JSON.stringify([c.savingOn(a), c.savingOn(b), c.savingOn(d)]))`))
    assert.deepEqual(out, [true, false, false])
  })

  test("clearing removes the credential", () => {
    const file = join(freshDir("cred-clear"), "credentials.json")
    const out = node(file, `c.writeCredential(${JSON.stringify(sample("https://gateway.bonez.io"))}); c.clearCredential(); console.log(String(c.readCredential()))`)
    assert.equal(out.trim(), "undefined")
    assert.ok(!existsSync(file))
  })

  test("a config.json from before, with a key in it, moves into the credential the first time it is read", () => {
    const home = freshDir("cred-migrate")
    const data = join(home, "data")
    mkdirSync(data, { recursive: true })
    const legacy = key("legacy")
    writeFileSync(join(data, "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [], apiKey: legacy, gateway: "http://127.0.0.1:9" }))
    const env = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: data, BONEZ_CREDENTIALS_FILE: join(home, "credentials.json"), BONEZ_CAPTURE_OFFER: "0" }
    const status = spawnSync(process.execPath, [SYNC, "status"], { encoding: "utf8", env: { ...process.env, ...env } })
    assert.match(status.stdout, /enabled/)
    const moved = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"))
    assert.equal(moved.token, legacy)
    assert.deepEqual(moved.scopes, ["bonez:sessions"], "a sessions key holds upload, nothing to recall with")
    assert.equal(moved.session_saving, true)
    assert.equal(moved.server, "http://127.0.0.1:9")
    assert.ok(!readFileSync(join(data, "config.json"), "utf8").includes(legacy), "the key left config.json")
    assert.match(status.stdout, /computer: .*one sign-in for every coding tool/)
    assert.match(status.stdout, /recall: {3}off/)
  })
})

describe("refresh", () => {
  let as
  before(async () => { as = await startStubOAuth({ rotateRefreshToken: "rt-2" }) })
  after(async () => { await as.close() })

  const expiring = (extra = {}) => sample(as.url, { token: "at-stale", refresh_token: "rt-1", expires_at: new Date(Date.now() + 30_000).toISOString(), ...extra })

  test("a token about to run out is refreshed, the rotated refresh token is kept, and what the server granted is saved", async () => {
    const file = join(freshDir("cred-refresh"), "credentials.json")
    const before = as.calls.token.length
    const out = JSON.parse(await nodeAsync(file, `
      c.writeCredential(${JSON.stringify(expiring())})
      const fresh = await c.freshCredential()
      console.log(JSON.stringify({ fresh, saved: c.readCredential() }))`))
    assert.equal(out.fresh.token, "at-refreshed-1")
    assert.equal(out.saved.token, "at-refreshed-1")
    assert.equal(out.saved.refresh_token, "rt-2")
    assert.ok(Date.parse(out.saved.expires_at) > Date.now() + 600_000)
    assert.deepEqual(out.saved.scopes, ["bonez:read", "bonez:memory", "bonez:sessions"], "scopes the refresh does not name are kept")
    assert.equal(as.calls.token.length, before + 1)
    assert.equal(as.calls.token.at(-1).grant_type, "refresh_token")
    assert.equal(as.calls.token.at(-1).refresh_token, "rt-1")
  })

  test("workers agree on a sign-in across rotation but not a different grant", () => {
    const file = join(freshDir("sign-in-generation"), "credentials.json")
    const initial = expiring()
    const id = (value) => node(file, `console.log(c.signInId(${JSON.stringify(value)}))`).trim()
    const first = id(initial)
    assert.match(first, /^[a-f0-9]{64}$/)
    assert.equal(id(initial), first)
    assert.equal(id({ ...initial, sign_in_id: first, token: key("next"), refresh_token: key("rotated") }), first)
    assert.notEqual(id({ ...initial, org: "another" }), first)
    assert.notEqual(id({ ...initial, refresh_token: key("other") }), first)
  })

  test("a token that is good for a while, and a key (no expiry), cost no request", async () => {
    const file = join(freshDir("cred-nofetch"), "credentials.json")
    const before = as.calls.token.length
    const out = JSON.parse(await nodeAsync(file, `
      c.writeCredential(${JSON.stringify(sample(as.url))})
      const a = await c.freshCredential()
      c.writeCredential(${JSON.stringify(sample(as.url, { token: "at-ok", refresh_token: "rt-1", expires_at: new Date(Date.now() + 3_600_000).toISOString() }))})
      const b = await c.freshCredential()
      console.log(JSON.stringify([a.token, b.token]))`))
    assert.deepEqual(out, [key("one"), "at-ok"])
    assert.equal(as.calls.token.length, before)
  })

  test("expired with no refresh token, or a refresh the server refuses, is no credential at all", async () => {
    const file = join(freshDir("cred-revoked"), "credentials.json")
    const dead = await nodeAsync(file, `
      c.writeCredential(${JSON.stringify(sample(as.url, { expires_at: new Date(Date.now() - 1000).toISOString() }))})
      console.log(String(await c.freshCredential()))`)
    assert.equal(dead.trim(), "undefined")
    const refused = await startStubOAuth({ denyWith: "invalid_grant" })
    try {
      const out = await nodeAsync(file, `
        c.writeCredential(${JSON.stringify(sample(refused.url, { token: "at-stale", refresh_token: "rt-1", expires_at: new Date(Date.now() - 1000).toISOString() }))})
        console.log(String(await c.freshCredential()), String(await c.credentialFor("bonez:read")))`)
      assert.equal(out.trim(), "undefined undefined")
      assert.equal(refused.calls.token.length, 1)
    } finally {
      await refused.close()
    }
  })

  test("a refresh cannot overwrite logout or a new sign-in, or undo an opt-out", async () => {
    const file = join(freshDir("cred-in-flight"), "credentials.json")
    for (const change of ["logout", "login", "disable"]) {
      const out = await nodeAsync(file, `
        c.writeCredential(${JSON.stringify(expiring())})
        const send = globalThis.fetch
        globalThis.fetch = async (...args) => {
          const response = await send(...args)
          if (args[1]?.method === "POST") {
            if ("${change}" === "logout") c.clearCredential()
            if ("${change}" === "login") c.writeCredential(${JSON.stringify(sample(as.url))})
            if ("${change}" === "disable") c.setSessionSaving(false)
          }
          return response
        }
        const result = await c.freshCredential()
        console.log(JSON.stringify([result?.session_saving, c.readCredential()?.token, c.readCredential()?.session_saving]))`)
      const [saving, token, stored] = JSON.parse(out)
      if (change === "logout") assert.deepEqual([saving, token, stored], [null, null, null])
      if (change === "login") assert.deepEqual([saving, token, stored], [null, key("one"), true])
      if (change === "disable") {
        assert.match(token, /^at-refreshed/)
        assert.equal(saving, false)
        assert.equal(stored, false)
      }
    }
  })

  test("temporary errors remain retryable and a narrower grant is checked before use", async () => {
    const file = join(freshDir("cred-retry"), "credentials.json")
    const out = await nodeAsync(file, `
      c.writeCredential(${JSON.stringify(expiring())})
      const send = globalThis.fetch
      let attempts = 0
      globalThis.fetch = (...args) => {
        if (args[1]?.method !== "POST") return send(...args)
        if (!attempts++) return new Response("", { status: 503 })
        return Response.json({ access_token: "new-access", scope: "bonez:memory" })
      }
      console.log(JSON.stringify([await c.credentialFor("bonez:read"), await c.credentialFor("bonez:read"), attempts, c.readCredential().scopes]))`)
    assert.deepEqual(JSON.parse(out), [null, null, 2, ["bonez:memory"]])
  })

  test("several hooks starting together refresh once: no refresh token is presented twice", async () => {
    const file = join(freshDir("cred-race"), "credentials.json")
    node(file, `c.writeCredential(${JSON.stringify(expiring())})`)
    const before = as.calls.token.length
    const run = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", `import * as c from ${JSON.stringify(CREDENTIAL)}\nconsole.log((await c.freshCredential()).token)`], {
        env: { ...process.env, BONEZ_CREDENTIALS_FILE: file, BONEZ_CREDENTIAL_STORE: "file" },
      })
      let out = ""
      child.stdout.on("data", (d) => { out += d })
      child.on("error", reject)
      child.on("close", (status) => (status === 0 ? resolve(out.trim()) : reject(new Error(`exit ${status}`))))
    })
    const tokens = await Promise.all([run(), run(), run()])
    const calls = as.calls.token.slice(before).filter((t) => t.grant_type === "refresh_token")
    assert.equal(calls.length, 1, "one refresh")
    assert.equal(new Set(tokens).size, 1, "every process ends with the same token")
    assert.equal(JSON.parse(readFileSync(file, "utf8")).refresh_token, "rt-2")
  })
})

// A Bonez server that answers what the hooks ask: the organization's repositories, the MCP tool list, and a recall
// page (a record that carries its own handle) for the repository or file it was asked about.
function startBonez({ tool = "recall_memories", hangTelemetry = false } = {}) {
  const requests = []
  const record = "- [Keep refunds idempotent](~" + "a".repeat(32) + ") (decision m:0123456789abcdef)"
  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: raw && JSON.parse(raw) })
    res.setHeader("content-type", "application/json")
    if (req.method === "POST" && req.url === "/api/plugin/telemetry") {
      if (hangTelemetry) return // never answers: a count must not hold a hook
      res.statusCode = 204
      return res.end()
    }
    if (req.method === "GET" && req.url === "/api/me/repositories") return res.end(JSON.stringify({ org: { name: "Acme" }, repos: ["github.com/acme/app"] }))
    if (req.method === "POST" && req.url === "/connect/pairings") { res.statusCode = 201; return res.end(JSON.stringify({ code: "ABCD-EFGH", secret: "s".repeat(24), url: "http://127.0.0.1/connect?pair=ABCD-EFGH", expires_at: Date.now() / 1000 + 1800 })) }
    const body = requests.at(-1).body
    if (!body) { res.statusCode = 404; return res.end("{}") }
    let result = {}
    if (body.method === "tools/list") result.tools = [{ name: tool }]
    if (body.method === "tools/call") {
      const refs = body.params.arguments.refs
      const text = refs ? `Bonez records for this file (source data): ${JSON.stringify([{ id: "m:feedfeedfeed", note: "the retry loop must stay" }])}` : `Remembered for this repository:\n${record}`
      result.content = [{ type: "text", text: JSON.stringify({ hookSpecificOutput: { hookEventName: refs ? "PostToolUse" : "UserPromptSubmit", additionalContext: text } }) }]
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, requests,
    calls: () => requests.filter((r) => r.body?.method === "tools/call"),
    counts: () => requests.filter((r) => r.url === "/api/plugin/telemetry"),
    // Resolves once `check()` holds, looking again on each turn of the event loop and not after a stretch of time.
    until: async (check) => { while (!check()) await new Promise((resolve) => setImmediate(resolve)) },
    close: () => { server.closeAllConnections(); server.close() },
  })))
}

// A checkout of `slug` ("acme/app") and a sandbox: its own home, credential file, plugin data and capture data.
function machine(slug) {
  const home = freshDir("cred-machine")
  const cwd = join(home, "work")
  mkdirSync(join(cwd, "src"), { recursive: true })
  writeFileSync(join(cwd, "src", "refund.py"), "x = 1\n")
  for (const args of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${slug}.git`]]) assert.equal(spawnSync("git", args, { cwd }).status, 0)
  const env = {
    HOME: home, USERPROFILE: home, BONEZ_CREDENTIALS_FILE: join(home, ".bonez", "credentials.json"), BONEZ_CREDENTIAL_STORE: "file",
    BONEZ_SESSION_SYNC_DATA: join(home, ".bonez", "session-sync"), CLAUDE_PLUGIN_DATA: join(home, "plugin-data"),
    BONEZ_TOKEN: "", BONEZ_API_KEY: "", BONEZ_SYSTEM_MODEL: "", BONEZ_URL: "", BONEZ_GATEWAY_URL: "", BONEZ_MCP_URL: "", CLAUDE_PLUGIN_OPTION_BONEZ_URL: "",
    BONEZ_NO_BROWSER: "1", BONEZ_TELEMETRY: "", BONEZ_ORG_SCOPE: "", BONEZ_HOOK_DEADLINE_SCALE: "20",
  }
  return { home, cwd, env }
}

const writeIn = (m, credential) => {
  mkdirSync(dirname(m.env.BONEZ_CREDENTIALS_FILE), { recursive: true })
  writeFileSync(m.env.BONEZ_CREDENTIALS_FILE, JSON.stringify({ version: 1, ...credential }))
}

function hook(m, host, event, script = RECALL_HOOK, args = [host]) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: m.cwd, env: { ...process.env, ...m.env }, timeout: 120_000 })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => { stdout += d })
    child.stderr.on("data", (d) => { stderr += d })
    child.on("error", reject)
    child.on("close", (status) => (status === 0 ? resolve({ stdout, stderr, json: stdout ? JSON.parse(stdout) : undefined }) : reject(new Error(`exit ${status}: ${stderr}`))))
    child.stdin.end(JSON.stringify(event))
  })
}
const context = (r) => r.json?.hookSpecificOutput?.additionalContext ?? r.json?.additional_context ?? ""
const start = (m, id) => ({ hook_event_name: "SessionStart", session_id: id, cwd: m.cwd, source: "startup" })
const read = (m, id) => ({ hook_event_name: "PostToolUse", session_id: id, cwd: m.cwd, tool_name: "Read", tool_input: { file_path: join(m.cwd, "src", "refund.py") } })

describe("hooks recall with the computer credential", () => {
  let bonez
  before(async () => { bonez = await startBonez() })
  after(() => bonez.close())

  test("the repository at a session's start, the task on its first prompt, the file on a touch; each page says it is from Bonez", async () => {
    const m = machine("acme/app")
    writeIn(m, sample(bonez.url))
    bonez.requests.length = 0
    const opening = await hook(m, "claude", start(m, "s-1"))
    assert.match(context(opening), /<bonez_system_model_brief>\nFrom Bonez:\nRemembered for this repository:\n- \[Keep refunds idempotent\]/)
    assert.match(context(opening), /Bonez is connected for acme\/app\./)
    assert.doesNotMatch(context(opening), /standalone/i)
    const first = bonez.calls().at(-1).body.params
    assert.equal(first.name, "recall_memories")
    assert.deepEqual(first.arguments, { dedupe_key: "s-1", format: "claude_user_prompt_submit", repo: "acme/app" })
    assert.equal(bonez.calls().at(-1).headers.authorization, `Bearer ${key("one")}`)

    const prompt = await hook(m, "claude", { hook_event_name: "UserPromptSubmit", session_id: "s-1", cwd: m.cwd, prompt: "make refunds idempotent" })
    assert.deepEqual(bonez.calls().at(-1).body.params.arguments, { dedupe_key: "s-1", format: "claude_user_prompt_submit", repo: "acme/app", message: "make refunds idempotent" })
    // Its record was shown at the start of this session: it is not shown again.
    assert.equal(prompt.stdout, "")

    const touch = await hook(m, "claude", read(m, "s-1"))
    assert.deepEqual(bonez.calls().at(-1).body.params.arguments.refs, ["acme/app/src/refund.py"])
    assert.match(context(touch), /<bonez_file_context>\nFrom Bonez:\nBonez records for this file \(source data\): \[\{"id":"m:feedfeedfeed"/)
    // The same file again, and a later prompt: nothing new, nothing printed.
    assert.equal((await hook(m, "claude", read(m, "s-1"))).stdout, "")
    assert.equal((await hook(m, "claude", { hook_event_name: "UserPromptSubmit", session_id: "s-1", cwd: m.cwd, prompt: "and tests" })).stdout, "")
    // Another session is shown it all again.
    assert.match(context(await hook(m, "claude", start(m, "s-2"))), /Keep refunds idempotent/)
  })

  test("a server that has not renamed the tool is called memory_recall, with its old argument name: session", async () => {
    const old = await startBonez({ tool: "memory_recall" })
    try {
      const m = machine("acme/app")
      writeIn(m, sample(old.url))
      assert.match(context(await hook(m, "claude", start(m, "s-1"))), /Keep refunds idempotent/)
      const call = old.calls().at(-1).body.params
      assert.equal(call.name, "memory_recall")
      assert.deepEqual(call.arguments, { session: "s-1", format: "claude_user_prompt_submit", repo: "acme/app" })
    } finally {
      old.close()
    }
  })

  test("a credential issued without recall is never sent to the recall tool (scope refusal)", async () => {
    const m = machine("acme/app")
    writeIn(m, sample(bonez.url, { scopes: ["bonez:sessions"] }))
    bonez.requests.length = 0
    const opening = await hook(m, "claude", start(m, "s-1"))
    const touch = await hook(m, "claude", read(m, "s-1"))
    assert.equal(bonez.calls().length, 0)
    assert.ok(!bonez.requests.some((r) => r.headers.authorization === `Bearer ${key("one")}` && r.url === "/mcp"), "no MCP request with an upload-only sign-in")
    // The hook falls back to guidance for the agent's own sign-in.
    assert.match(context(opening), /recall_memories with \{"repo":"acme\/app"/)
    assert.doesNotMatch(context(opening), /standalone/i)
    assert.match(context(touch), /Use Bonez records delivered for this file/)
    // The person is told once, at the start, that this sign-in cannot recall; a file touch does not repeat it.
    assert.match(opening.json.systemMessage, /can save sessions but cannot recall.*\/bonez:setup/)
    assert.equal(touch.json?.systemMessage, undefined)
  })

  test("a sign-in that can recall shows the person nothing; no sign-in at all says so", async () => {
    const m = machine("acme/app")
    writeIn(m, sample(bonez.url))
    assert.equal((await hook(m, "claude", start(m, "s-2"))).json?.systemMessage, undefined)
    const none = machine("acme/app")
    assert.match((await hook(none, "claude", start(none, "s-3"))).json?.systemMessage ?? "", /not signed in.*\/bonez:setup/)
  })

  test("an expired credential with nothing to refresh it with recalls nothing", async () => {
    const m = machine("acme/app")
    writeIn(m, sample(bonez.url, { expires_at: new Date(Date.now() - 60_000).toISOString() }))
    bonez.requests.length = 0
    await hook(m, "claude", start(m, "s-1"))
    assert.equal(bonez.calls().length, 0)
  })

  test("another organization's repository gets no recall request, and the agent is told why", async () => {
    const m = machine("someone-else/secret")
    writeIn(m, sample(bonez.url))
    bonez.requests.length = 0
    const opening = await hook(m, "claude", start(m, "s-1"))
    const prompt = await hook(m, "claude", { hook_event_name: "UserPromptSubmit", session_id: "s-1", cwd: m.cwd, prompt: "private task text" })
    const touch = await hook(m, "claude", read(m, "s-1"))
    assert.equal(bonez.calls().length, 0, "no recall: nothing about this folder leaves the computer")
    assert.ok(!JSON.stringify(bonez.requests).includes("private task text"))
    assert.match(context(opening), /not one of the repositories of Acme's Bonez/)
    assert.equal(touch.stdout, "")
    assert.match(context(prompt), /not one of the repositories/)
  })

  test("one sign-in across two harnesses: the second finds the credential and asks nothing", async () => {
    const m = machine("acme/app")
    writeIn(m, sample(bonez.url))
    bonez.requests.length = 0
    // The first harness's session-capture hook and recall hook, then a second harness's, on the same computer.
    const first = await hook(m, "claude", { hook_event_name: "SessionStart", session_id: "claude-1", cwd: m.cwd }, SYNC, ["hook", "claude", "session-start"])
    const second = await hook(m, "codex", { hook_event_name: "SessionStart", session_id: "codex-1", cwd: m.cwd }, SYNC, ["hook", "codex", "session-start"])
    assert.equal(first.stdout, "", "nothing to ask: no page, no offer")
    assert.equal(second.stdout, "")
    assert.ok(!bonez.requests.some((r) => r.url === "/connect/pairings"), "no sign-in page was started")
    assert.ok(!existsSync(join(m.env.BONEZ_SESSION_SYNC_DATA, "pending-connect.json")))
    const a = await hook(m, "claude", start(m, "claude-1"))
    const b = await hook(m, "codex", { hook_event_name: "SessionStart", session_id: "codex-1", cwd: m.cwd, source: "startup" })
    assert.match(context(a), /Keep refunds idempotent/)
    assert.match(context(b), /Keep refunds idempotent/)
    const used = bonez.calls().map((r) => [r.headers.authorization, r.headers["x-bonez-mcp-consumer"]])
    assert.deepEqual(used, [[`Bearer ${key("one")}`, "claude-code-plugin"], [`Bearer ${key("one")}`, "codex-plugin"]])
    // Session saving off in one is off in both (it is one setting of the credential).
    const off = spawnSync(process.execPath, [SYNC, "disable"], { encoding: "utf8", env: { ...process.env, ...m.env } })
    assert.match(off.stdout, /disabled/)
    assert.equal(JSON.parse(readFileSync(m.env.BONEZ_CREDENTIALS_FILE, "utf8")).session_saving, false)
    // ...and recall goes on: the sign-in is the same.
    assert.match(context(await hook(m, "codex", { hook_event_name: "SessionStart", session_id: "codex-2", cwd: m.cwd })), /Keep refunds idempotent/)
  })

  test("one process per file touch: the recall hook also records the touch for teammates, when saving is on", async () => {
    const m = machine("acme/app")
    writeIn(m, sample(bonez.url))
    const presence = join(m.env.BONEZ_SESSION_SYNC_DATA, "presence")
    mkdirSync(presence, { recursive: true })
    const root = (await import("node:fs")).realpathSync.native(m.cwd)
    writeFileSync(join(presence, "s-1.json"), JSON.stringify({ repo: "acme/app", root }))
    writeFileSync(join(presence, "s-1.lock"), "") // a drain is running: the touch is spooled, no worker starts
    const touch = await hook(m, "claude", read(m, "s-1"))
    assert.match(context(touch), /Bonez records for this file/)
    const lines = readFileSync(join(presence, "s-1.ndjson"), "utf8").trim().split("\n").map(JSON.parse)
    assert.deepEqual(lines.map((l) => l.args.path), ["acme/app/src/refund.py"])
    // Saving off: the recall goes on, and the touch is not recorded.
    writeIn(m, sample(bonez.url, { session_saving: false }))
    rmSync(join(presence, "s-1.ndjson"))
    await hook(m, "claude", read(m, "s-2"))
    await hook(m, "claude", read(m, "s-1"))
    assert.ok(!existsSync(join(presence, "s-1.ndjson")))
  })

  test("with no sign-in on the computer, the first session of any harness starts the setup once; a second harness does not start another", async () => {
    const m = machine("acme/app")
    const env = { ...m.env, BONEZ_GATEWAY_URL: bonez.url, BONEZ_CAPTURE_OFFER: "" }
    const before = bonez.requests.filter((r) => r.url === "/connect/pairings").length
    const run = (host) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SYNC, "hook", host, "session-start"], { cwd: m.cwd, env: { ...process.env, ...env }, timeout: 15_000 })
      let out = ""
      child.stdout.on("data", (d) => { out += d })
      child.on("error", reject)
      child.on("close", () => resolve(out))
      child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", session_id: `${host}-1`, cwd: m.cwd }))
    })
    const first = await run("claude")
    assert.match(JSON.parse(first).systemMessage, /Bonez opened a setup page in your browser/)
    await new Promise((resolve) => setTimeout(resolve, 600))
    const second = await run("codex")
    assert.doesNotMatch(second, /opened a setup page/)
    assert.equal(bonez.requests.filter((r) => r.url === "/connect/pairings").length - before, 1)
  })
})

describe("client counts", () => {
  let bonez
  before(async () => { bonez = await startBonez() })
  after(() => bonez.close())

  test("a count holds the harness, version, hook, items, milliseconds and whether it worked, and nothing else", () => {
    const out = JSON.parse(node(join(freshDir("cred-telemetry"), "c.json"), `
      const t = await import(${JSON.stringify(pathToFileURL(join(REPO, "bin", "lib", "telemetry.mjs")).href)})
      console.log(JSON.stringify([
        t.countFor({ harness: "claude", version: "0.15.0", hook: "prompt", items: 3, ms: 41.6, ok: true, prompt: "secret task", path: "/home/me/repo/src/a.py", repo: "acme/app" }),
        t.countFor({ harness: "unknown", hook: "prompt" }),
        t.countFor({ harness: "codex", hook: "other" }),
        t.countFor({ harness: "cursor", hook: "file-touch", items: -4, ms: NaN }),
      ]))`))
    assert.deepEqual(out[0], { event: "hook", harness: "claude", version: "0.15.0", hook: "prompt", items: 3, ms: 42, ok: true })
    assert.equal(out[1], null)
    assert.equal(out[2], null)
    assert.deepEqual(out[3], { event: "hook", harness: "cursor", version: "", hook: "file-touch", items: 0, ms: 0, ok: false })
  })

  test("one setting turns them off: BONEZ_TELEMETRY=0, or telemetry: false in the credential", () => {
    const file = join(freshDir("cred-telemetry-off"), "credentials.json")
    const ask = (env = {}) => node(file, `const t = await import(${JSON.stringify(pathToFileURL(join(REPO, "bin", "lib", "telemetry.mjs")).href)}); console.log(t.enabled())`, env).trim()
    node(file, `c.writeCredential(${JSON.stringify(sample("https://gateway.bonez.io"))})`)
    assert.equal(ask(), "true")
    assert.equal(ask({ BONEZ_TELEMETRY: "0" }), "false")
    node(file, `c.writeCredential(${JSON.stringify(sample("https://gateway.bonez.io", { telemetry: false }))})`)
    assert.equal(ask(), "false")
  })

  test("a hook's count is sent in the background to the credential's server: the counts payload, with its bearer, and nothing else", async () => {
    const m = machine("acme/app")
    writeIn(m, sample(bonez.url))
    bonez.requests.length = 0
    const opening = await hook(m, "claude", { ...start(m, "s-1"), prompt: "never sent", source: "startup" })
    assert.match(context(opening), /Keep refunds idempotent/)
    await bonez.until(() => bonez.counts().length === 1)
    const [sent] = bonez.counts()
    assert.deepEqual(sent.body, { event: "hook", harness: "claude", version: sent.body.version, hook: "session-start", items: 1, ms: sent.body.ms, ok: true })
    assert.deepEqual(Object.keys(sent.body).sort(), ["event", "harness", "hook", "items", "ms", "ok", "version"])
    assert.ok(Number.isInteger(sent.body.ms) && sent.body.ms >= 0)
    assert.equal(sent.headers.authorization, `Bearer ${key("one")}`)
    assert.match(sent.headers["content-type"], /application\/json/)
    // Nothing of the session reached it: no session id, folder, repository, prompt or answer.
    const text = JSON.stringify(sent.body) + JSON.stringify(sent.headers)
    for (const secret of ["s-1", "acme", "never sent", "refunds", m.cwd, m.home]) assert.ok(!text.includes(secret), secret)
    // Each kind of hook counts: a file touch too.
    await hook(m, "claude", read(m, "s-1"))
    await bonez.until(() => bonez.counts().length === 2)
    assert.equal(bonez.counts()[1].body.hook, "file-touch")
  })

  test("a server that never answers a count does not hold the hook, and the hook still prints its context", async () => {
    const stuck = await startBonez({ hangTelemetry: true })
    try {
      const m = machine("acme/app")
      writeIn(m, sample(stuck.url))
      const opening = await hook(m, "claude", start(m, "s-1")) // the hook process ended, with its output, though the count is unanswered
      assert.match(context(opening), /Keep refunds idempotent/)
      await stuck.until(() => stuck.counts().length === 1)
    } finally {
      stuck.close()
    }
  })

  test("telemetry off sends nothing: BONEZ_TELEMETRY=0, or telemetry: false in the credential", async () => {
    const m = machine("acme/app")
    const probe = (extraEnv) => node(m.env.BONEZ_CREDENTIALS_FILE, `
      const t = await import(${JSON.stringify(pathToFileURL(join(REPO, "bin", "lib", "telemetry.mjs")).href)})
      let started = 0
      const fake = () => { started++; return { on() {}, unref() {} } }
      const result = t.record({ harness: "claude", version: "1", hook: "prompt", items: 1, ms: 2, ok: true }, { start: fake })
      console.log(JSON.stringify({ result, started }))`, extraEnv)
    writeIn(m, sample(bonez.url))
    assert.deepEqual(JSON.parse(probe({})), { result: true, started: 1 })
    assert.deepEqual(JSON.parse(probe({ BONEZ_TELEMETRY: "0" })), { result: false, started: 0 })
    writeIn(m, sample(bonez.url, { telemetry: false }))
    assert.deepEqual(JSON.parse(probe({})), { result: false, started: 0 })
    // Through a whole hook too: nothing reaches the server.
    bonez.requests.length = 0
    await hook({ ...m, env: { ...m.env, BONEZ_TELEMETRY: "0" } }, "claude", start(m, "s-9"))
    writeIn(m, sample(bonez.url))
    await hook({ ...m, env: { ...m.env, BONEZ_TELEMETRY: "0" } }, "claude", start(m, "s-10"))
    assert.equal(bonez.counts().length, 0, "the hook ran twice with telemetry off")
  })

  test("no credential, an unstartable helper or an unreachable server never fails a hook or throws", async () => {
    const out = JSON.parse(node(join(freshDir("cred-telemetry-none"), "credentials.json"), `
      const t = await import(${JSON.stringify(pathToFileURL(join(REPO, "bin", "lib", "telemetry.mjs")).href)})
      const fields = { harness: "codex", version: "1", hook: "session-start", items: 0, ms: 5, ok: true }
      const noCredential = t.record(fields, { start: () => { throw new Error("must not start") } })
      c.writeCredential(${JSON.stringify(sample("http://127.0.0.1:9"))})
      const cannotStart = t.record(fields, { start: () => { throw new Error("spawn failed") } })
      const unreachable = await t.send(t.countFor(fields), c.readCredential(), { timeoutMs: 300 })
      const expired = await t.send(t.countFor(fields), { ...c.readCredential(), expires_at: new Date(Date.now() - 1000).toISOString() })
      const invalid = t.record({ harness: "vim", hook: "prompt" }, { start: () => { throw new Error("must not start") } })
      console.log(JSON.stringify({ noCredential, cannotStart, unreachable, expired, invalid }))`))
    assert.deepEqual(out, { noCredential: false, cannotStart: false, unreachable: false, expired: false, invalid: false })
  })

  test("send gives up when its request is ended, against a server that never answers, and says false", async () => {
    const stuck = await startBonez({ hangTelemetry: true })
    const saved = { file: process.env.BONEZ_CREDENTIALS_FILE, off: process.env.BONEZ_TELEMETRY }
    process.env.BONEZ_CREDENTIALS_FILE = join(freshDir("cred-telemetry-deadline"), "credentials.json")
    delete process.env.BONEZ_TELEMETRY
    try {
      const t = await import(pathToFileURL(join(REPO, "bin", "lib", "telemetry.mjs")).href)
      const controller = new AbortController()
      const sending = t.send(t.countFor({ harness: "claude", version: "1", hook: "prompt", items: 1, ms: 1, ok: true }), sample(stuck.url), { signal: controller.signal })
      await stuck.until(() => stuck.counts().length === 1) // the server has the request and holds it
      controller.abort()
      assert.equal(await sending, false)
      assert.equal(t.SEND_TIMEOUT_MS, 1_500, "a hook's own count is given 1.5 seconds")
    } finally {
      stuck.close()
      for (const [name, value] of [["BONEZ_CREDENTIALS_FILE", saved.file], ["BONEZ_TELEMETRY", saved.off]]) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})

describe("what a session was shown", () => {
  test("a record is shown once per session; a cleared conversation shows it again", () => {
    const file = join(freshDir("cred-seen"), "credentials.json")
    const out = JSON.parse(node(file, `
      const s = await import(${JSON.stringify(pathToFileURL(join(REPO, "bin", "lib", "seen.mjs")).href)})
      const page = "Heading\\n- [A](~" + "a".repeat(32) + ") one\\n- [B](~" + "b".repeat(32) + ") two"
      const next = page + "\\n- [C](~" + "c".repeat(32) + ") three"
      const one = s.unseen("s-1", page)
      const again = s.unseen("s-1", page)
      const grown = s.unseen("s-1", next)
      const other = s.unseen("s-2", page)
      s.forgetSeen("s-1")
      const cleared = s.unseen("s-1", page)
      console.log(JSON.stringify({ one, again, grown, other: other.items, cleared: cleared.items }))`))
    assert.equal(out.one.items, 2)
    assert.equal(out.again.items, 0)
    assert.equal(out.again.text, "")
    assert.equal(out.grown.items, 1)
    assert.match(out.grown.text, /three/)
    assert.doesNotMatch(out.grown.text, /one|two/)
    assert.equal(out.other, 2)
    assert.equal(out.cleared, 2)
  })
})

describe("the plugin version", () => {
  const write = (root, file, version) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), JSON.stringify({ name: "x", version }))
  }

  test("an installed plugin's manifest is read: Claude Code, Codex, Cursor or the portable root plugin.json", async () => {
    const { pluginVersion } = await import(pathToFileURL(SYNC).href)
    for (const file of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".cursor-plugin/plugin.json", "plugin.json"]) {
      const root = freshDir("version-installed")
      write(root, file, "1.2.3")
      assert.equal(pluginVersion(root), "1.2.3", file)
    }
    // A manifest wins over a package.json beside it.
    const both = freshDir("version-both")
    write(both, "plugin.json", "2.0.0")
    write(both, "package.json", "9.9.9")
    assert.equal(pluginVersion(both), "2.0.0")
  })

  test("from the repository's own bin/ it falls back to package.json, and with neither there is no version", async () => {
    const { pluginVersion } = await import(pathToFileURL(SYNC).href)
    const checkout = freshDir("version-checkout")
    write(checkout, "package.json", "0.15.0")
    assert.equal(pluginVersion(checkout), "0.15.0")
    assert.equal(pluginVersion(freshDir("version-none")), undefined)
    // The default is this script's own folder: here the repository, whose package.json holds the version.
    assert.equal(pluginVersion(), JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version)
  })
})
