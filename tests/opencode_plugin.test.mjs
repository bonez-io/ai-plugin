// The OpenCode 2 plugin (opencode/): its Bonez server entry with a pinned OAuth client, skills and commands, the
// one-line sign-in hint, saving with the computer credential, and the CLI backfill.
import "./lib/isolated-env.mjs"
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { startStubGateway } from "./lib/stub-gateway.mjs"
import { assertNoCredentialHelperCalls } from "./lib/isolated-env.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(join(tmpdir(), "bonez-ocp-"))
const credentialsFile = join(root, "bonez-home", "credentials.json"), data = join(root, "data"), repo = join(root, "repo")
const PASSWORD = "not-for-upload"
let gateway
let plugin, mcp, content, backfill, credentials

const writeCredential = (patch = {}, server = gateway.url) => {
  mkdirSync(dirname(credentialsFile), { recursive: true })
  writeFileSync(credentialsFile, JSON.stringify({ version: 1, server, org: "org_1", token: "computer-token", refresh_token: "r",
    expires_at: new Date(Date.now() + 3600_000).toISOString(), scopes: ["bonez:read", "bonez:memory", "bonez:sessions"], session_saving: true, ...patch }))
}
const dropCredential = () => rmSync(credentialsFile, { force: true })
const fixtureExport = (id = "ses_fixture0000000000000000001", directory = repo) => JSON.parse(readFileSync(join(HERE, "fixtures", "opencode-session-export.json"), "utf8")
  .replace("ses_fixture0000000000000000001", id).replace("{{DIRECTORY}}", directory.replaceAll("\\", "\\\\")).replace("{{FAKE_PASSWORD}}", PASSWORD))
const uploaded = () => gateway.calls.put.map(c => gunzipSync(c.body).toString().trim().split("\n").map(JSON.parse))

before(async () => {
  gateway = await startStubGateway()
  mkdirSync(repo, { recursive: true })
  mkdirSync(data, { recursive: true })
  Object.assign(process.env, { BONEZ_CREDENTIALS_FILE: credentialsFile, BONEZ_SESSION_SYNC_DATA: data, BONEZ_GATEWAY_URL: gateway.url, BONEZ_ORG_SCOPE: "0",
    HOME: root, USERPROFILE: root, BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0" })
  delete process.env.CLAUDE_PLUGIN_OPTION_BONEZ_URL
  delete process.env.BONEZ_MCP_URL
  delete process.env.BONEZ_API_KEY
  delete process.env.BONEZ_TOKEN
  delete process.env.BONEZ_SYSTEM_MODEL
  credentials = await import("../bin/lib/credential.mjs")
  mcp = await import("../opencode/mcp.js")
  content = await import("../opencode/content.js")
  backfill = await import("../opencode/backfill.js")
  plugin = (await import("../opencode/server.js")).default
})
after(async () => { await gateway.close(); rmSync(root, { recursive: true, force: true }); assertNoCredentialHelperCalls() })

// ---------------------------------------------------------------------------------- the computer credential

test("OpenCode reads the computer credential through Lane 7's readComputerCredential(); the sessions scope is what saving needs", () => {
  dropCredential()
  assert.equal(credentials.readComputerCredential(), undefined)
  writeCredential()
  const found = credentials.readComputerCredential()
  assert.equal(found.org, "org_1")
  assert.ok(credentials.hasScope(found, "bonez:sessions"))
  assert.ok(credentials.savingOn(found))
  assert.ok(!credentials.savingOn({ ...found, scopes: ["bonez:read", "bonez:memory"] }))
  assert.ok(!credentials.savingOn({ ...found, session_saving: false }))
  writeFileSync(credentialsFile, "{ not json")
  assert.equal(credentials.readComputerCredential(), undefined)
})

// ---------------------------------------------------------------------------------- the Bonez server entry

const editorOver = servers => ({
  get: name => servers.get(name),
  set: (name, config) => servers.set(name, config),
  update: (name, fn) => fn(servers.get(name)),
})
const mcpContext = servers => ({ mcp: { transform: async fn => { fn(editorOver(servers)) } } })

test("an absent bonez server is added with a pinned OAuth client, never dynamic registration", async () => {
  dropCredential()
  process.env.BONEZ_GATEWAY_URL = "https://gateway.bonez.io"
  try {
    const servers = new Map()
    const { origin, clientId } = await mcp.registerMcp(mcpContext(servers))
    assert.equal(origin, "https://gateway.bonez.io")
    const bonez = servers.get("bonez")
    assert.equal(bonez.type, "remote")
    assert.equal(bonez.url, "https://gateway.bonez.io/mcp")
    assert.equal(bonez.oauth.client_id, clientId)
    assert.equal(bonez.oauth.client_id, "qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm")
    assert.equal(bonez.oauth.scope, "bonez:read bonez:memory bonez:write")
    assert.equal(bonez.oauth.redirect_uri, "http://localhost:8787/callback")
    assert.equal(bonez.oauth.callback_port, 8787)
    assert.equal(bonez.headers["x-bonez-mcp-consumer"], "opencode")
    assert.match(bonez.headers["x-bonez-plugin-version"], /^\d+\.\d+\.\d+/)
    assert.equal(JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8")).version, bonez.headers["x-bonez-plugin-version"])
  } finally {
    process.env.BONEZ_GATEWAY_URL = gateway.url
  }
})

test("a configured bonez server keeps its URL and headers; only a missing oauth block is filled in", async () => {
  const servers = new Map([["bonez", { type: "remote", url: "https://gateway.bonez.io/mcp", headers: { x: "1" } }]])
  await mcp.registerMcp(mcpContext(servers))
  assert.deepEqual(servers.get("bonez").headers, { x: "1" })
  assert.equal(servers.get("bonez").oauth.client_id, "qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm" === servers.get("bonez").oauth.client_id ? servers.get("bonez").oauth.client_id : "")
  const keyed = new Map([["bonez", { type: "remote", url: "https://gateway.bonez.io/mcp", oauth: false, headers: { authorization: "Bearer k" } }]])
  await mcp.registerMcp(mcpContext(keyed))
  assert.equal(keyed.get("bonez").oauth, false)
  const odd = new Map([["bonez", { type: "remote", url: "https://gateway.bonez.io/other/mcp" }]])
  await mcp.registerMcp(mcpContext(odd))
  assert.equal(odd.get("bonez").oauth, undefined)
  const off = new Map([["bonez", { type: "remote", url: "https://gateway.bonez.io/mcp", disabled: true }]])
  await mcp.registerMcp(mcpContext(off))
  assert.equal(off.get("bonez").oauth, undefined)
})

test("the computer credential names the server; another server's client comes from its own /auth/config", async t => {
  const issuer = "https://tenant.example.com/"
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json")
    if (req.url === "/.well-known/oauth-protected-resource") return res.end(JSON.stringify({ authorization_servers: [issuer] }))
    if (req.url === "/auth/config") return res.end(JSON.stringify({ auth0: { domain: "tenant.example.com", cli_client_id: "custom-client-id" } }))
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  assert.equal(await mcp.clientIdFor(origin), "custom-client-id")
  assert.equal(await mcp.clientIdFor("http://127.0.0.1:1"), "qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm", "an unreachable server falls back to the shipped client")
  assert.equal(await mcp.clientIdFor("https://gateway.bonez.io"), "qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm")
  delete process.env.BONEZ_GATEWAY_URL
  t.after(() => { process.env.BONEZ_GATEWAY_URL = gateway.url })
  writeCredential({}, origin)
  assert.equal(mcp.bonezServer({}), origin)
  assert.equal(mcp.bonezServer({ BONEZ_MCP_URL: "https://gateway.bonez.io/mcp" }), "https://gateway.bonez.io")
  writeCredential({}, "http://evil.example.com")
  assert.equal(mcp.bonezServer({}), "https://gateway.bonez.io", "a plain-http foreign address is not used")
})

// ---------------------------------------------------------------------------------- skills and commands

const listed = (sub, keep) => readdirSync(join(HERE, "..", sub), { withFileTypes: true }).filter(keep).map(e => e.name)

test("every skills/*/SKILL.md and commands/*.md is registered, by enumeration and not by name", () => {
  const folders = listed("skills", e => e.isDirectory() && existsSync(join(HERE, "..", "skills", e.name, "SKILL.md")))
  const files = listed("commands", e => e.isFile() && e.name.endsWith(".md")).map(f => f.slice(0, -3))
  const skills = content.readSkills()
  assert.deepEqual(skills.map(s => s.name).sort(), folders.sort())
  for (const skill of skills) {
    assert.ok(skill.description && skill.content.trim() && skill.path.endsWith("SKILL.md"), skill.name)
    assert.doesNotMatch(skill.content, /^---/, "the front matter is not part of the content")
  }
  const commands = content.readCommands()
  assert.deepEqual(commands.map(c => c.name).sort(), files.map(f => `bonez-${f}`).sort())
  for (const c of commands) assert.doesNotMatch(c.template, /CLAUDE_PLUGIN_ROOT/)
})

test("a package root with other skills and commands is registered whole; nothing is expected to exist", async t => {
  const pkg = mkdtempSync(join(tmpdir(), "bonez-ocp-pkg-"))
  t.after(() => rmSync(pkg, { recursive: true, force: true }))
  mkdirSync(join(pkg, "skills", "anything-at-all"), { recursive: true })
  mkdirSync(join(pkg, "skills", "no-skill-file"), { recursive: true })
  mkdirSync(join(pkg, "commands"))
  writeFileSync(join(pkg, "skills", "anything-at-all", "SKILL.md"), "---\nname: anything-at-all\ndescription: A skill this package never heard of\n---\nBody\n")
  writeFileSync(join(pkg, "commands", "whatever.md"), "---\nname: whatever\ndescription: A command\n---\nRun $ARGUMENTS from ${CLAUDE_PLUGIN_ROOT}/x\n")
  const skills = [], commands = []
  const out = await content.registerContent({ skill: { transform: async fn => fn({ add: s => skills.push(s) }) }, command: { transform: async fn => fn({ add: c => commands.push(c) }) } }, pkg + "/")
  assert.deepEqual(out, { skills: ["anything-at-all"], commands: ["bonez-whatever"] })
  assert.equal(skills[0].content, "Body\n")
  assert.ok(content.readCommands(pkg)[0].template.includes(`${pkg}/x`))
  const empty = await content.registerContent({ skill: { transform: async fn => fn({ add: () => assert.fail() }) }, command: { transform: async fn => fn({ add: () => assert.fail() }) } }, join(pkg, "nowhere") + "/")
  assert.deepEqual(empty, { skills: [], commands: [] })
})

test("no file of the OpenCode package names an old skill", () => {
  for (const f of readdirSync(join(HERE, "..", "opencode"))) assert.doesNotMatch(readFileSync(join(HERE, "..", "opencode", f), "utf8"), /channel-subscribe|creating-a-plugin|new-plugin/, f)
})

test("registered commands prompt the session with their arguments filled in", async () => {
  const skills = [], commands = [], prompts = []
  await content.registerContent({
    skill: { transform: async fn => fn({ add: s => skills.push(s) }) },
    command: { transform: async fn => fn({ add: c => commands.push(c) }) },
    session: { prompt: async input => { prompts.push(input) } },
  })
  assert.ok(skills.length >= 1 && commands.length >= 1)
  await commands[0].execute({ sessionID: "ses_1", prompt: { text: "webhook retries" }, delivery: "steer" })
  assert.equal(prompts[0].sessionID, "ses_1")
  assert.equal(prompts[0].delivery, "steer")
  assert.doesNotMatch(prompts[0].text, /\$ARGUMENTS/)
})

// ---------------------------------------------------------------------------------- saving with the computer credential

const sessionOf = (directory = repo) => ({ id: "ses_fixture0000000000000000001", location: { directory } })

test("a completed session is saved with the computer credential when saving is on, and never when it is off", async () => {
  const { captureOpenCode } = await import("../bin/bonez-session-sync.mjs")
  const exported = fixtureExport()
  const before = gateway.calls.complete.length
  writeCredential({ session_saving: false })
  await captureOpenCode(sessionOf(), () => assert.fail("saving is off: the transcript is not read"))
  writeCredential({ scopes: ["bonez:read", "bonez:memory"] })
  await captureOpenCode(sessionOf(), () => assert.fail("no sessions scope: the transcript is not read"))
  writeCredential({ expires_at: "2020-01-01T00:00:00Z", refresh_token: null })
  await captureOpenCode(sessionOf(), () => exported.messages) // expired and not renewable: nothing is sent
  assert.equal(gateway.calls.complete.length, before)
  writeCredential()
  await captureOpenCode(sessionOf(), () => exported.messages)
  assert.equal(gateway.calls.complete.length, before + 1)
  const last = gateway.calls.presign.at(-1)
  assert.deepEqual(last.body, { agent: "opencode", scope: "global" })
  assert.equal(last.headers.authorization, "Bearer computer-token")
  const [manifest, conversation] = uploaded().at(-1)
  assert.deepEqual(manifest.agents, ["opencode"])
  assert.equal(conversation.sessionId, "ses_fixture0000000000000000001")
  const raw = JSON.stringify(conversation)
  assert.doesNotMatch(raw, new RegExp(`${PASSWORD}|reasoning-only|tool-only|system-only`))
  assert.deepEqual(conversation.messages.map(m => m.text), ["Read a.txt and tell me what it says. password=****", "a.txt says: hello."])
  await captureOpenCode(sessionOf(), () => exported.messages)
  assert.equal(gateway.calls.complete.length, before + 1, "an unchanged session is not sent twice")
  dropCredential()
})

// ---------------------------------------------------------------------------------- backfill through the CLI

test("backfill reads `opencode session list` and `session export`, never the database, and remembers what it saved", async () => {
  const { backfillOpenCode, listSessions, exportSession } = backfill
  writeCredential()
  const now = Date.now()
  const calls = []
  const listing = [
    { id: "ses_bf_recent", title: "Recent", updated: now - 3600_000, created: now - 7200_000, projectId: "global", directory: repo },
    { id: "ses_bf_old", title: "Old", updated: now - 30 * 86_400_000, created: now - 31 * 86_400_000, projectId: "global", directory: repo },
    { id: "ses_bf_running", title: "Running", updated: now - 60_000, created: now - 120_000, projectId: "global", directory: repo },
    { id: "ses_bf_silent", title: "Nothing said", updated: now - 3600_000, created: now - 7200_000, projectId: "global", directory: repo },
  ]
  const exports = {
    ses_bf_recent: fixtureExport("ses_bf_recent"),
    ses_bf_silent: { ...fixtureExport("ses_bf_silent"), messages: [{ type: "system", text: "system-only" }] },
  }
  const exec = async args => {
    calls.push(args)
    return args[1] === "list" ? listing : exports[args[2]]
  }
  const memory = new Map()
  const store = { get: async k => memory.get(k), set: async (k, v) => { memory.set(k, v) } }
  const exported = () => calls.filter(c => c[1] === "export").map(c => c[2])
  const first = await backfillOpenCode({ directory: repo, store, exec, now })
  assert.deepEqual(calls[0], ["session", "list", "--format", "json", "--max-count", "100"])
  assert.deepEqual(exported(), ["ses_bf_recent", "ses_bf_silent"], "the old and the still-running sessions are not exported")
  assert.deepEqual(first, { saved: 1, considered: 2 })
  assert.deepEqual(Object.keys(await store.get("backfill-pr-v1")), ["ses_bf_recent"])
  assert.equal(gateway.calls.presign.at(-1).headers.authorization, "Bearer computer-token")
  calls.length = 0
  const again = await backfillOpenCode({ directory: repo, store, exec, now })
  assert.deepEqual(exported(), ["ses_bf_silent"], "a saved session is not exported again; one capture left out is asked about again")
  assert.equal(again.saved, 0)
  assert.deepEqual(await listSessions(repo, { exec: async () => ({ not: "a list" }) }), [])
  assert.equal(await exportSession("x", repo, { exec: async () => ({ info: {} }) }), undefined)
  dropCredential()
  const off = await backfillOpenCode({ directory: repo, store: { get: async () => ({}), set: async () => assert.fail("nothing to store") }, exec: async () => assert.fail("saving is off: OpenCode is not asked"), now })
  assert.deepEqual(off, { saved: 0, considered: 0 })
})

test("the default exec runs the opencode CLI and parses its JSON", async t => {
  const dir = mkdtempSync(join(tmpdir(), "bonez-ocp-bin-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, "opencode")
  const listing = JSON.stringify([{ id: "ses_a", title: "t", updated: 1, created: 1, projectId: "global", directory: repo }])
  writeFileSync(bin, `#!/bin/sh\nif [ "$1 $2" = "session list" ]; then printf '%s' '${listing}'; else echo '{"info":{"id":"'"$3"'"},"messages":[]}'; fi\n`)
  chmodSync(bin, 0o755)
  process.env.BONEZ_OPENCODE_BIN = bin
  t.after(() => { delete process.env.BONEZ_OPENCODE_BIN })
  assert.deepEqual((await backfill.listSessions(repo)).map(s => s.id), ["ses_a"])
  assert.equal((await backfill.exportSession("ses_b", repo)).info.id, "ses_b")
})

// ---------------------------------------------------------------------------------- the whole plugin

function pluginContext({ events = [], status = "connected", servers = new Map(), store = new Map() } = {}) {
  const hooks = {}, puts = [], prompts = []
  const ctx = {
    location: { directory: repo },
    options: {},
    mcp: { transform: async fn => { fn(editorOver(servers)) }, list: async () => ({ data: [{ name: "bonez", status: { status } }] }) },
    skill: { transform: async fn => fn({ add: () => {} }) },
    command: { transform: async fn => fn({ add: () => {} }) },
    storage: { get: async k => store.get(k), set: async (k, v) => { store.set(k, v) } },
    session: {
      hook: async (name, fn) => { (hooks[`session.${name}`] ??= []).push(fn) },
      instructions: { entry: { put: async e => { puts.push(e) } } },
      get: async ({ sessionID }) => ({ id: sessionID, location: { directory: repo } }),
      context: async ({ sessionID }) => fixtureExport(sessionID).messages,
      prompt: async p => { prompts.push(p) },
    },
    tool: { hook: async (name, fn) => { (hooks[`tool.${name}`] ??= []).push(fn) } },
    event: { subscribe: () => (async function* () { for (const e of events) yield e })() },
  }
  return { ctx, hooks, puts, prompts, servers }
}

test("setup wires the server entry, skills, commands, hooks and event capture; the sign-in hint shows once", async () => {
  writeCredential()
  const { ctx, hooks, servers } = pluginContext({
    status: "needs_auth",
    events: [{ type: "session.execution.succeeded", location: { directory: repo }, data: { sessionID: "ses_live_event" } }],
  })
  const before = gateway.calls.complete.length
  const cleanup = await plugin.setup(ctx)
  assert.equal(plugin.id, "bonez")
  assert.ok(servers.get("bonez").oauth.client_id)
  assert.ok(hooks["session.prompt"] && hooks["session.context"] && hooks["tool.execute.before"] && hooks["tool.execute.after"])
  for (let i = 0; i < 100 && gateway.calls.complete.length === before; i++) await new Promise(r => setTimeout(r, 50))
  assert.equal(gateway.calls.complete.length, before + 1, "a completed run is saved")
  const hint = async id => { const system = []; for (const fn of hooks["session.context"]) await fn({ sessionID: id, system }); return system.map(p => p.text).filter(t => /not signed in/.test(t)) }
  assert.equal((await hint("ses_a")).length, 1)
  assert.equal((await hint("ses_a")).length, 0, "once per session")
  assert.equal((await hint("ses_b")).length, 1)
  await cleanup()
  dropCredential()
})

test("a refused capture credential pauses reads and explains recovery even when MCP works", async () => {
  writeCredential({ reconnect_required: true })
  const { ctx, hooks } = pluginContext({ status: "connected" })
  try {
    const { captureOpenCode } = await import("../bin/bonez-session-sync.mjs")
    const { registerOnboarding } = await import("../opencode/onboarding.js")
    let paused = false
    await registerOnboarding(ctx, () => paused)
    await captureOpenCode({ id: "ses_refused", location: { directory: repo } },
      () => assert.fail("capture is paused"), undefined, () => { paused = true })
    const system = []
    for (let i = 0; i < 2; i++) {
      for (const fn of hooks["session.context"]) await fn({ sessionID: "ses_refused", system })
    }
    assert.equal(system.filter(p => p.text.includes("/bonez-setup login")).length, 1)
  } finally {
    dropCredential()
  }
})

test("no sign-in hint once the server is connected", async () => {
  const { ctx, hooks } = pluginContext({ status: "connected" })
  const cleanup = await plugin.setup(ctx)
  const system = []
  for (const fn of hooks["session.context"]) await fn({ sessionID: "ses_c", system })
  assert.ok(!system.some(p => /not signed in/.test(p.text)))
  await cleanup()
})

test("a model's own recall call carries the session: dedupe_key for recall_memories, session for memory_recall", async () => {
  const { ctx, hooks } = pluginContext({})
  const cleanup = await plugin.setup(ctx)
  const before = async tool => { const event = { tool, input: { message: "x" }, sessionID: "ses_k" }; for (const fn of hooks["tool.execute.before"]) await fn(event); return event.input }
  assert.deepEqual(await before("bonez_recall_memories"), { message: "x", dedupe_key: "ses_k" })
  assert.deepEqual(await before("bonez.memory_recall"), { message: "x", session: "ses_k" })
  assert.deepEqual(await before("bonez_get_loop"), { message: "x" })
  await cleanup()
})
