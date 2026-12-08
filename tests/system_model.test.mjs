import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { after, before, test } from "node:test"
import { callTool } from "../bin/lib/mcp.mjs"
import { blocks, joined } from "../bin/lib/system-model.mjs"
import { registerSystemModel } from "../opencode/system-model.js"

const root = fileURLToPath(new URL("../", import.meta.url)), dir = mkdtempSync(join(tmpdir(), "bonez-sm-"))
const token = "test-read", id = "ab".repeat(16), session = "session-1"
const delta = "<bonez_entity_update>\nmemory_added ×1 repo:acme/app\n</bonez_entity_update>"
let server, origin, requests, context, enabled, listener, refusal, tools = ["recall_memories"]
before(async () => {
  execFileSync("git", ["init", "-q", dir])
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://example.org/acme/app.git"])
  server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = raw && JSON.parse(raw)
    requests.push({ body, url: req.url, headers: req.headers, method: req.method })
    if (refusal) { res.writeHead(refusal, { location: "/unexpected" }); return res.end("must not print") }
    res.setHeader("content-type", "application/json")
    if (!body) {
      if (listener === "stall") return // client deadline must abort even when the gateway never answers
      return res.end(JSON.stringify(listener))
    }
    let result = {}
    if (body.method === "tools/list") result.tools = enabled ? tools.map(name => ({ name })) : []
    if (body.method === "tools/call") {
      const hookEventName = body.params.arguments.refs ? "PostToolUse" : "UserPromptSubmit"
      result.content = [{ type: "text", text: JSON.stringify(context ? { hookSpecificOutput: { hookEventName, additionalContext: context }, decision: "block" } : {}) }]
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  origin = `http://127.0.0.1:${server.address().port}`
})
after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }) })

const env = () => ({ ...process.env, HOME: dir, USERPROFILE: dir, BONEZ_SESSION_SYNC_DATA: dir, CLAUDE_PLUGIN_DATA: dir,
  BONEZ_TOKEN: "", BONEZ_API_KEY: token, BONEZ_SYSTEM_MODEL: "", BONEZ_URL: origin, BONEZ_GATEWAY_URL: "", BONEZ_MCP_URL: "", CLAUDE_PLUGIN_OPTION_BONEZ_URL: origin })
function run(bin, args, event, overrides) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, bin), ...args], { cwd: dir, timeout: 10000, env: { ...env(), ...overrides } })
    let stdout = "", stderr = ""
    child.stdout.on("data", chunk => stdout += chunk)
    child.stderr.on("data", chunk => stderr += chunk)
    child.on("error", reject)
    child.on("close", code => code !== 0 || stderr ? reject(new Error(`exit ${code}: ${stderr}`)) : resolve(stdout))
    child.stdin.end(JSON.stringify(event || {}))
  })
}

test("UTF-8 budget includes markup and a complete delta; no half word or drift metadata", () => {
  const text = `${"🦊word ".repeat(1500)}\nchanged_since_written: X\nre-check code\n${delta}`
  const page = blocks(text)
  assert.equal(page.update, delta)
  assert.match(page.brief, /^<bonez_system_model_brief>\nFrom Bonez:\n(?:🦊word )*🦊word\n<\/bonez_system_model_brief>$/u)
  assert.ok(Buffer.byteLength(joined(page)) <= 8500)
  assert.equal(blocks("x".repeat(8501)).brief, "")
  assert.match(blocks('Bonez records for this file (source data): [{"note":"keep","changed_since_written":true}]', true).brief, /\[{"note":"keep"}\]/)
})

for (const host of ["claude", "codex", "cursor"]) test(`${host}: prompt/start and file hooks deliver scoped, bounded native output`, async () => {
  requests = []; enabled = true; context = `Keep the boundary.\n${delta}`
  const cursor = host === "cursor", bin = `${host === "claude" ? "" : host + "/"}bin/bonez-recall-hook.mjs`
  const base = cursor ? { conversation_id: session, workspace_roots: [dir] } : { session_id: session, cwd: dir }
  for (const touch of [false, true]) {
    const name = cursor ? (touch ? "postToolUse" : "sessionStart") : (touch ? "PostToolUse" : "UserPromptSubmit")
    const event = { ...base, hook_event_name: name, ...(touch ? host === "codex" ? { tool_name: "apply_patch", tool_input: { command: "*** Add File: Makefile\n*** Update File: README" } }
      : { tool_name: "Read", tool_input: { path: "Makefile" } } : cursor ? {} : { prompt: "Design the change" }) }
    const reply = JSON.parse(await run(bin, [host], event))
    const args = requests.at(-1).body.params.arguments
    assert.equal(requests.at(-1).body.params.name, "recall_memories")
    assert.deepEqual(args, { dedupe_key: session, format: touch ? "claude_post_tool_use" : "claude_user_prompt_submit", ...(touch ?
      { refs: host === "codex" ? ["acme/app/Makefile", "acme/app/README"] : ["acme/app/Makefile"] } : { repo: "acme/app", ...(!cursor && { message: event.prompt }) }) })
    assert.equal(requests.at(-1).headers["x-bonez-session"], session)
    assert.equal(requests.at(-1).headers["x-bonez-mcp-consumer"], host === "claude" ? "claude-code-plugin" : host + "-plugin")
    assert.equal(requests.at(-1).headers.authorization, `Bearer ${token}`)
    // A session's start also says, as fact, that Bonez is connected for the repository and what it holds.
    const expected = joined(blocks(context, touch)) + (touch || !cursor ? "" : "\nBonez is connected for acme/app. The records above are what it holds for this repository. Records for files opened in this session and for each prompt's task are added as they are found; search and recall tools can fetch more.")
    assert.deepEqual(reply, cursor ? { additional_context: expected } : { hookSpecificOutput: { hookEventName: name, additionalContext: expected } })
  }
})

test("OpenCode retains the last nonempty instruction entry; delivers deltas only once in the owning session", async t => {
  for (const [k,v] of Object.entries(env()).filter(([k]) => k.startsWith("BONEZ_") || k === "CLAUDE_PLUGIN_OPTION_BONEZ_URL")) {
    const old = process.env[k]; process.env[k] = v; t.after(() => old === undefined ? delete process.env[k] : process.env[k] = old)
  }
  requests = []; enabled = true; context = `Prior decision.\n${delta}`
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const deadlines = t.mock.method(AbortSignal, "timeout")
  const hooks = {}, puts = [], hook = (key, fn) => { hooks[key] = fn }
  await registerSystemModel({ location: { directory: dir }, mcp: { transform: fn => fn({ get: () => ({ type: "remote", url: origin + "/mcp" }) }) }, session: { hook, instructions: { entry: { put: async e => { puts.push(e) } } } },
    tool: { hook }, skill: { transform: fn => fn({ add: skill => assert.equal(skill.name, "channel-subscribe") }) } })
  const prompt = () => hooks.prompt({ sessionID: session, prompt: { text: "Which decision applies?" } })
  const drain = (sessionID = session) => {
    const system = puts.filter(p => p.sessionID === sessionID).map(p => ({ type: "text", text: p.value }))
    const count = system.length
    hooks.context({ sessionID, system }); return system.slice(count).map(s => s.text)
  }
  await prompt()
  assert.ok(deadlines.mock.calls.some(call => call.arguments[0] === 4200))
  assert.equal(puts.length, 1); assert.equal(puts[0].value, blocks(context).brief)
  assert.deepEqual(drain("other"), []); assert.deepEqual(drain(), [delta]); assert.deepEqual(drain(), [])
  context = ""; await prompt(); context = delta; await prompt()
  assert.equal(puts.length, 1); assert.deepEqual(drain(), [delta]); assert.deepEqual(drain(), [])
  const system = []; hooks.context({ sessionID: session, system }); assert.deepEqual(system.map(p => p.text), [puts[0].value])
  context = `File constraint.\n${delta}`
  const read = { status: "completed", tool: "read", input: { path: "README" }, sessionID: session, result: { content: "original" } }
  await hooks["execute.after"](read); assert.equal(read.result.content, `original\n\n${joined(blocks(context, true))}`)
  await hooks["execute.after"]({ ...read, codemode: true }); assert.deepEqual(drain(), [joined(blocks(context, true))]); assert.deepEqual(drain(), [])
  assert.ok(deadlines.mock.calls.some(call => call.arguments[0] === 2800))
  const methods = () => requests.map(r => r.body.method)
  assert.equal(methods().filter(m => m === "tools/list").length, 1, "prompts and file touches share discovery")
  enabled = false; requests = []; now += 300_000; await prompt()
  assert.ok(methods().includes("tools/list")); assert.ok(!methods().includes("tools/call")); assert.equal(puts.length, 1)
  enabled = true; requests = []; now += 59_999; await prompt()
  assert.deepEqual(requests, [], "a negative hit sends neither the task nor a discovery request")
  now++; await prompt(); assert.deepEqual(methods().slice(-2), ["tools/list", "tools/call"]); assert.equal(puts.length, 2)
  process.env.BONEZ_API_KEY = "different-account"; enabled = false; requests = []; await prompt()
  assert.ok(methods().includes("tools/list")); assert.ok(!methods().includes("tools/call"), "account changes cannot inherit a positive hit")
})

test("another origin or required tool cannot reuse a warm capability", async t => {
  const second = createServer(server.listeners("request")[0])
  await new Promise(resolve => second.listen(0, "127.0.0.1", resolve))
  t.after(() => { second.closeAllConnections(); second.close() })
  tools = ["recall_memories", "list_loops"]
  t.after(() => { tools = ["recall_memories"] })
  const probe = (base, requiresTool) => callTool(`${base}/mcp`, "same-caller", "recall_memories", { message: "task" }, "opencode", { requiresTool })
  enabled = true; requests = []
  await probe(origin, "list_loops")
  assert.deepEqual(requests.slice(-2).map(r => r.body.method), ["tools/list", "tools/call"])
  enabled = false
  for (const [base, required] of [[origin, "another_tool"], [`http://127.0.0.1:${second.address().port}`, "list_loops"]]) {
    requests = []; assert.equal(await probe(base, required), undefined)
    assert.equal(requests.at(-1).body.method, "tools/list"); assert.ok(!requests.some(r => r.body.method === "tools/call"))
  }
})

test("listener uses the owned route, bounded wait and caller cursor; only returns validated deliveries", async () => {
  requests = []
  const listen = (args, opts) => run("bin/bonez-channel-listen.mjs", args, {}, opts)
  const args = [id, "--timeout", "1", "--since-seq", "5"]
  listener = { status: "updates", block: delta, next_since_seq: 6, updates: [] }
  assert.equal(await listen(args), `${delta}\nnext_since_seq: 6\n`)
  assert.deepEqual([requests[0].method, requests[0].url, requests[0].headers.authorization], ["GET", `/memory/channels/${id}/listen?timeout=1&since_seq=5`, `Bearer ${token}`])
  for (const status of ["timeout", "closed"]) {
    listener = { status, next_since_seq: 5, updates: [], block: "" }
    assert.deepEqual(JSON.parse(await listen(args)), { status, next_since_seq: 5 })
  }
  listener = { status: "updates", next_since_seq: 5, block: "not a delta" }; assert.equal(await listen(args), "")
  for (refusal of [301, 401, 403, 404, 503]) assert.equal(await listen(args), "")
  refusal = undefined
  const before = requests.length
  for (const invalid of [[id, "--timeout", "61"], [id, "--since-seq", "-1"], [id + "/oops"]]) assert.equal(await listen(invalid), "")
  assert.equal(await listen(args, { BONEZ_API_KEY: "" }), ""); assert.equal(requests.length, before)
  assert.equal(await listen(args, { BONEZ_URL: "https://different.example" }), ""); assert.equal(requests.length, before)
  assert.equal(await listen(args, { BONEZ_URL: "" }), ""); assert.equal(requests.length, before)
  assert.ok(!requests.some(r => r.url === "/unexpected"))
  listener = "stall"; assert.equal(await listen(args), "")
  mkdirSync(join(dir, ".bonez"), { recursive: true })
  writeFileSync(join(dir, ".bonez", "plugin-login.json"), JSON.stringify({ [origin]: { scope: "bonez:read", expires_at: Date.now() + 100000, access_token: "saved" } }))
  listener = { status: "timeout", next_since_seq: 0 }
  assert.ok(await listen([id], { BONEZ_API_KEY: "", BONEZ_SYSTEM_MODEL: "1" })); assert.equal(requests.at(-1).headers.authorization, "Bearer saved")
  assert.equal(requests.at(-1).url, `/memory/channels/${id}/listen?timeout=30`)
})

test("OpenCode can use the configured server's own OAuth sign-in, never a token for another resource", async t => {
  const keys = ["BONEZ_API_KEY", "BONEZ_SYSTEM_MODEL", "BONEZ_TOKEN"]
  for (const key of keys) {
    const old = process.env[key]; delete process.env[key]; t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old)
  }
  requests = []; enabled = true; context = "Hello."
  let aud = "https://different.example/mcp"
  const endpoint = origin + "/mcp", hooks = {}, puts = [], hook = (k, fn) => { hooks[k] = fn }
  await registerSystemModel({ location: { directory: dir },
    mcp: { transform: fn => fn({ get: () => ({ type: "remote", url: endpoint }) }),
      list: async () => ({ location: { directory: dir }, data: [{ name: "bonez", integrationID: "test", status: { status: "connected" } }] }) },
    integration: { connection: { active: async () => ({}), resolve: async () => ({ type: "oauth", access: `test.${Buffer.from(JSON.stringify({ aud })).toString("base64url")}.test` }) } },
    session: { hook, instructions: { entry: { put: async e => { puts.push(e) } } } }, tool: { hook }, skill: { transform: () => {} } })
  const prompt = () => hooks.prompt({ sessionID: session, prompt: { text: "Start" } })
  await prompt(); assert.equal(requests.length, 0)
  aud = endpoint; await prompt(); assert.match(puts[0].value, /Hello\./)
})
