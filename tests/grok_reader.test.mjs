// Grok Build session reader (bin/lib/grok.mjs and its registration in bin/bonez-session-sync.mjs).
// The on-disk format of ~/.grok/sessions/ is not documented: tests/fixtures/grok-session.jsonl is a
// documented-schema stand-in, not a captured session. See the header of bin/lib/grok.mjs.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { startStubGateway } from "./lib/stub-gateway.mjs"
import { grokPayload, grokIdFromPath, grokSessionFiles, findGrokSession, parseGrokSession, parseGrokMarkdown } from "../bin/lib/grok.mjs"
import { Scrubber, repoFor } from "../bin/vendor/agent-import.bundle.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, "..", "bin", "bonez-session-sync.mjs")
const ID = "0b7e5f10-3c1d-4a8e-9a55-7d2f6c0e1a42"
const WORKSPACE = "/tmp/bonez-grok-fixture-repo"
const FAKE_TOKEN = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("_")

const fixture = () => readFileSync(join(HERE, "fixtures", "grok-session.jsonl"), "utf8").replaceAll("{{FAKE_GITHUB_TOKEN}}", FAKE_TOKEN)
const tmp = prefix => mkdtempSync(join(tmpdir(), `bonez-grok-${prefix}-`))

// A ~/.grok/sessions/<workspace>/<id>/messages.jsonl tree under `home`.
function plant(home, { id = ID, key = "tmp-bonez-grok-fixture-repo", name = "messages.jsonl", text = fixture(), age = 3_600_000 } = {}) {
  const dir = join(home, ".grok", "sessions", key, id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, text)
  const when = new Date(Date.now() - age)
  utimesSync(file, when, when)
  return file
}

function run(args, { env = {}, input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: HERE, env: { ...process.env, CODEX_HOME: "", BONEZ_SESSION_SYNC_QUIET_MS: "0",
      BONEZ_CAPTURE_OFFER: "0", BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0", GROK_HOOK_EVENT: "", GROK_SESSION_ID: "", GROK_WORKSPACE_ROOT: "", ...env } })
    let stdout = "", stderr = ""
    child.stdout.on("data", d => stdout += d)
    child.stderr.on("data", d => stderr += d)
    child.on("error", reject)
    child.on("close", status => resolve({ status, stdout, stderr }))
    child.stdin.end(input)
  })
}

async function setup(t, { scope = "global" } = {}) {
  const home = tmp("home"), data = tmp("data"), gateway = await startStubGateway()
  writeFileSync(join(data, "config.json"), JSON.stringify({ enabled: true, gateway: gateway.url, apiKey: "test-key", scope, repos: scope === "repo" ? [WORKSPACE] : [] }))
  t.after(async () => { await gateway.close(); rmSync(home, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) })
  const env = { HOME: home, USERPROFILE: home, BONEZ_SESSION_SYNC_DATA: data, BONEZ_GATEWAY_URL: gateway.url, CLAUDE_PLUGIN_OPTION_BONEZ_URL: "", BONEZ_MCP_URL: "" }
  const conversations = () => gateway.calls.put.map(c => gunzipSync(c.body).toString().trim().split("\n").map(JSON.parse))
  return { home, data, gateway, env, conversations }
}

test("a session id comes from the UUID in the path; one transcript per session; meta files are left out", t => {
  const home = tmp("files")
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, ".grok", "sessions")
  const file = plant(home)
  plant(home, { name: "meta.json", text: JSON.stringify({ cwd: WORKSPACE }) })
  plant(home, { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "transcript.jsonl", text: fixture() })
  assert.equal(grokIdFromPath(file, root), ID)
  const found = grokSessionFiles(root)
  assert.deepEqual(found.map(s => s.id).sort(), [ID, "aaaaaaaa-0000-4000-8000-000000000001"])
  assert.equal(found.find(s => s.id === ID).path, file)
  assert.equal(findGrokSession(ID.toUpperCase(), root), file)
  assert.equal(findGrokSession("ffffffff-0000-4000-8000-000000000000", root), undefined)
})

test("the conversation is the visible exchange plus tool calls, secrets redacted, cwd from the records", t => {
  const home = tmp("parse")
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = plant(home)
  const scrubber = new Scrubber()
  const conv = parseGrokSession({ path: file, scrubber, repos: [], scope: "global", repoFor, root: join(home, ".grok", "sessions") })
  assert.equal(conv.agent, "grok-build")
  assert.equal(conv.sessionId, ID)
  assert.equal(conv.workspacePath, WORKSPACE)
  assert.equal(conv.createdAt, "2026-12-01T10:00:00.000Z")
  assert.deepEqual(conv.messages.map(m => m.role), ["user", "assistant", "tool", "tool", "assistant"])
  assert.equal(conv.messages[2].tool, "Shell")
  assert.deepEqual(conv.messages[2].toolInput, { command: "npm run build" })
  assert.equal(conv.messages[3].toolResultFor, "call_1")
  assert.match(conv.title, /^Why does the build fail/)
  assert.doesNotMatch(JSON.stringify(conv), new RegExp(FAKE_TOKEN))
  assert.ok(scrubber.report().total >= 1)
})

test("other plausible shapes read the same: nested message.role, OpenAI tool calls, one JSON document", () => {
  const scrubber = new Scrubber()
  const dir = tmp("shapes")
  try {
    const nested = join(dir, "a.jsonl")
    writeFileSync(nested, [
      JSON.stringify({ message: { role: "user", content: [{ type: "text", text: "hello" }] }, cwd: WORKSPACE }),
      JSON.stringify({ message: { role: "assistant", content: "hi", tool_calls: [{ id: "c1", function: { name: "Read", arguments: "{\"path\":\"a\"}" } }] } }),
    ].join("\n"))
    const a = parseGrokSession({ path: nested, scrubber, repos: [], scope: "global", repoFor })
    assert.deepEqual(a.messages.map(m => [m.role, m.tool]), [["user", undefined], ["assistant", undefined], ["tool", "Read"]])
    assert.deepEqual(a.messages[2].toolInput, { path: "a" })
    const doc = join(dir, "b.json")
    writeFileSync(doc, JSON.stringify({ messages: [{ role: "user", content: "x" }, { role: "model", content: "y" }] }))
    assert.deepEqual(parseGrokSession({ path: doc, scrubber, repos: [], scope: "global", repoFor }).messages.map(m => m.role), ["user", "assistant"])
    const empty = join(dir, "c.jsonl")
    writeFileSync(empty, JSON.stringify({ type: "usage" }) + "\n")
    assert.equal(parseGrokSession({ path: empty, scrubber, repos: [], scope: "global", repoFor }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("repo scope: a session outside the listed repositories is not read into a conversation", t => {
  const home = tmp("scope")
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = plant(home)
  const base = { path: file, scrubber: new Scrubber(), scope: "repo", repoFor }
  assert.equal(parseGrokSession({ ...base, repos: ["/somewhere/else"] }), null)
  assert.ok(parseGrokSession({ ...base, repos: [WORKSPACE] }))
})

test("grok export (Markdown) is read by who spoke", () => {
  const messages = parseGrokMarkdown("# Session\n\n## User\nfix the build\n\n## Assistant\nDone.\nTwo lines.\n", new Scrubber())
  assert.deepEqual(messages.map(m => [m.role, m.text]), [["user", "fix the build"], ["assistant", "Done.\nTwo lines."]])
})

test("Grok's camelCase hook payload and GROK_* variables become the fields the other legs read", () => {
  const env = { GROK_SESSION_ID: "from-env", GROK_WORKSPACE_ROOT: "/env/root", GROK_HOOK_EVENT: "SessionEnd" }
  assert.deepEqual(
    (({ session_id, cwd, workspace_roots, hook_event_name }) => ({ session_id, cwd, workspace_roots, hook_event_name }))(grokPayload({ hookEventName: "Stop", sessionId: "abc", cwd: "/work", workspaceRoot: "/work" }, env)),
    { session_id: "abc", cwd: "/work", workspace_roots: ["/work"], hook_event_name: "Stop" })
  const bare = grokPayload({}, env)
  assert.equal(bare.session_id, "from-env")
  assert.equal(bare.cwd, "/env/root")
  assert.equal(grokPayload({ session_id: "claude-style", cwd: "/c" }, {}).session_id, "claude-style")
})

test("SessionEnd through the Claude Code hook command uploads the Grok session as grok-build", async t => {
  const { home, env, gateway, conversations } = await setup(t)
  plant(home)
  const payload = JSON.stringify({ hookEventName: "SessionEnd", sessionId: ID, cwd: WORKSPACE, workspaceRoot: WORKSPACE })
  const res = await run(["hook", "claude", "session-end"], { env: { ...env, GROK_HOOK_EVENT: "SessionEnd", GROK_SESSION_ID: ID }, input: payload })
  assert.equal(res.status, 0, res.stderr)
  const deadline = Date.now() + 8000
  while (!gateway.calls.complete.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
  assert.equal(gateway.calls.complete.length, 1)
  assert.deepEqual(gateway.calls.presign[0].body, { agent: "grok-build", scope: "global" })
  const [manifest, conv] = conversations()[0]
  assert.deepEqual(manifest.agents, ["grok-build"])
  assert.equal(conv.sessionId, ID)
  assert.equal(conv.agent, "grok-build")
  assert.equal(conv.workspacePath, WORKSPACE)
  assert.doesNotMatch(JSON.stringify(conv), new RegExp(FAKE_TOKEN))
  const statePath = join(env.BONEZ_SESSION_SYNC_DATA, "sync-state.json")
  while (!existsSync(statePath) && Date.now() < deadline + 4000) await new Promise(r => setTimeout(r, 50))
  assert.equal(JSON.parse(readFileSync(statePath, "utf8"))[ID].agent, "grok")
})

test("the same hook command without Grok's environment still means Claude Code", async t => {
  const { home, env, gateway } = await setup(t)
  plant(home)
  const res = await run(["_upload", "claude", "session-end", (() => { const f = join(tmp("p"), "p.json"); writeFileSync(f, JSON.stringify({ session_id: ID })); return f })()], { env })
  assert.equal(res.status, 0)
  assert.equal(gateway.calls.presign.length, 0, "no Claude transcript exists, and the Grok one is not read as one")
})

test("backfill lists Grok Build sessions, uploads them, and does not send one twice", async t => {
  const { home, env, gateway } = await setup(t)
  plant(home)
  plant(home, { id: "aaaaaaaa-0000-4000-8000-000000000002", key: "other-workspace" })
  const dry = await run(["backfill", "--agent=grok", "--dry-run"], { env })
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /Grok Build: 2/)
  assert.equal(gateway.calls.presign.length, 0)
  const real = await run(["backfill", "--agent=grok"], { env })
  assert.match(real.stdout, /Done: 2\/2 uploaded/)
  assert.deepEqual(gateway.calls.presign.map(c => c.body.agent), ["grok-build", "grok-build"])
  const again = await run(["backfill", "--agent=grok", "--dry-run"], { env })
  assert.match(again.stdout, /Nothing to backfill/)
})

test("a session whose files cannot be read is read through `grok export`", async t => {
  const { env, gateway, conversations } = await setup(t)
  const bin = join(tmp("bin"), "grok")
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = export ] && printf '## User\\nexported question\\n\\n## Assistant\\nexported answer\\n' > "$3"\n`)
  chmodSync(bin, 0o755)
  const payload = JSON.stringify({ hookEventName: "SessionEnd", sessionId: ID, cwd: WORKSPACE })
  await run(["hook", "claude", "session-end"], { env: { ...env, GROK_HOOK_EVENT: "SessionEnd", BONEZ_GROK_BIN: bin }, input: payload })
  const deadline = Date.now() + 8000
  while (!gateway.calls.complete.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
  const [, conv] = conversations()[0]
  assert.deepEqual(conv.messages.map(m => m.text), ["exported question", "exported answer"])
  assert.equal(conv.agent, "grok-build")
})

test("nothing is uploaded when session saving is off", async t => {
  const { home, env, data, gateway } = await setup(t)
  writeFileSync(join(data, "config.json"), JSON.stringify({ enabled: false, gateway: gateway.url, apiKey: "test-key", scope: "global", repos: [] }))
  plant(home)
  await run(["hook", "claude", "session-end"], { env: { ...env, GROK_HOOK_EVENT: "SessionEnd" }, input: JSON.stringify({ sessionId: ID, cwd: WORKSPACE }) })
  await new Promise(r => setTimeout(r, 500))
  assert.equal(gateway.calls.presign.length, 0)
})
