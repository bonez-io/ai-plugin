import test from "node:test"
import assert from "node:assert/strict"
import { startGateway } from "../lib/gateway.mjs"
import { AUTHORING_TOOLS, PUBLIC_TOOL_NAMES, TOOLS } from "../lib/contract.mjs"

const rpc = (gw, body, headers = {}) =>
  fetch(`${gw.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${gw.token}`, "content-type": "application/json", accept: "application/json", ...headers }, body: JSON.stringify(body) })

test("the stub serves all 41 public tools including Inbox, each with a title and the three hints", async () => {
  const gw = await startGateway()
  try {
    const res = await rpc(gw, { jsonrpc: "2.0", id: 1, method: "tools/list" })
    const { tools } = (await res.json()).result
    assert.equal(tools.length, 41)
    assert.deepEqual(tools.map((t) => t.name), PUBLIC_TOOL_NAMES)
    for (const t of tools) {
      assert.ok(t.title, `${t.name} has a title`)
      for (const h of ["readOnlyHint", "destructiveHint", "openWorldHint"]) assert.equal(typeof t.annotations[h], "boolean", `${t.name} ${h}`)
      assert.ok(t.name.length <= 64)
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]))
    assert.deepEqual(byName.save_memory, { readOnlyHint: false, destructiveHint: false, openWorldHint: false })
    assert.equal(byName.close_memory.destructiveHint, true)
    assert.equal(byName.decide_approval.openWorldHint, true)
    assert.equal(byName.list_inbox_items.readOnlyHint, true)
    assert.equal(byName.get_inbox_item.readOnlyHint, true)
    assert.equal(byName.create_inbox_item.readOnlyHint, false)
    assert.equal(byName.update_inbox_item.destructiveHint, true)
    assert.equal(TOOLS.filter((t) => t.readOnly).length, 20)
  } finally {
    await gw.close()
  }
})

test("a bearer is required; a refused request is logged and not a tool call", async () => {
  const gw = await startGateway()
  try {
    const res = await fetch(`${gw.url}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })
    assert.equal(res.status, 401)
    assert.equal(gw.log.filter((e) => e.kind === "tool").length, 0)
  } finally {
    await gw.close()
  }
})

test("tool calls are logged with arguments, the turn, and whether a hook made them", async () => {
  const gw = await startGateway()
  try {
    gw.setTurn(2)
    const model = await rpc(gw, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recall_memories", arguments: { repo: "acme-labs/billing-api", message: "webhook retries" } } })
    const answer = JSON.parse((await model.json()).result.content[0].text)
    assert.ok(answer.memories.some((m) => /backoff/i.test(m.title)), "the seeded retry memory comes back")
    assert.ok(answer.memories.some((m) => m.kind === "rule"), "rules come with a recall")
    await rpc(gw, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_recall", arguments: {} } }, { "x-bonez-mcp-consumer": "claude-code-plugin" })
    await rpc(gw, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "no_such_tool", arguments: {} } })
    const calls = gw.log.filter((e) => e.kind === "tool")
    assert.deepEqual(calls.map((c) => [c.tool, c.hook, c.turn]), [["recall_memories", false, 2], ["memory_recall", true, 2], ["no_such_tool", false, 2]])
    assert.equal(calls[0].args.repo, "acme-labs/billing-api")
    assert.equal(calls[2].isError, true)
  } finally {
    await gw.close()
  }
})

test("search finds the seeded owner; fetch opens a record; writes are acknowledged, not stored", async () => {
  const gw = await startGateway()
  try {
    const call = async (name, args) => JSON.parse((await (await rpc(gw, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name, arguments: args } })).json()).result.content[0].text)
    const found = await call("search_system_model", { query: "invoice pdf export owner" })
    assert.equal(found.results[0].handle, "~wi-invoice-pdf")
    assert.match((await call("get_system_model_record", { handle: "~wi-invoice-pdf" })).summary, /Priya/)
    assert.equal((await call("save_memory", { text: "x" })).ok, true)
  } finally {
    await gw.close()
  }
})

test("loops: a draft, a change, a trial and publishing answer as a server with drafts does, and runs do not share them", async () => {
  const gw = await startGateway()
  const other = await startGateway()
  try {
    const on = (g) => async (name, args) => JSON.parse((await (await rpc(g, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name, arguments: args } })).json()).result.content[0].text)
    const call = on(gw)
    const spec = { name: "x", on: { manual: true }, steps: [{ id: "a", action: "slack.message.send", input: { text: "hi" } }] }
    const draft = await call("create_loop", { spec })
    assert.deepEqual([draft.saved, draft.published, draft.loop.state], [true, false, "draft"])
    assert.equal((await call("create_loop", { spec })).problems[0].code, "loop_exists")
    assert.equal((await call("run_loop_trial", { loop: "x" })).steps[0].trial, "held")
    assert.equal((await call("publish_loop", { name: "x", expected: draft.loop.version })).loop.state, "active")
    const seeded = await call("get_loop", { name: "overdue-invoices-digest" })
    assert.equal(seeded.spec.on[0].schedule, "0 8 * * 1-5")
    assert.deepEqual((await call("update_loop", { name: "overdue-invoices-digest", expected: seeded.loop.version, edits: [{ op: "set", set: {} }] })).changes, ["set"])
    assert.ok(!(await on(other)("list_loops", {})).loops.some((l) => l.name === "x"))
  } finally {
    await gw.close()
    await other.close()
  }
})

test("an older server lists no authoring tools, refuses the simple form and publishes on create", async () => {
  const gw = await startGateway({ older: true })
  try {
    const { tools } = (await (await rpc(gw, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()).result
    assert.deepEqual(tools.map((t) => t.name), PUBLIC_TOOL_NAMES.filter((n) => !AUTHORING_TOOLS.includes(n)))
    const call = async (name, args) => (await rpc(gw, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } })).json()
    assert.match((await call("publish_loop", { name: "x" })).error.message, /unknown tool/)
    const create = async (spec) => JSON.parse((await call("create_loop", { spec })).result.content[0].text)
    assert.equal((await create({ name: "x", steps: [] })).valid, false)
    assert.equal((await create({ name: "x", nodes: [], edges: [] })).published, true)
  } finally {
    await gw.close()
  }
})

test("the repositories route and the import routes behave like the plugin expects", async () => {
  const gw = await startGateway()
  try {
    const auth = { authorization: `Bearer ${gw.token}` }
    const repos = await (await fetch(`${gw.url}/api/me/repositories`, { headers: auth })).json()
    assert.equal(repos.org.name, "Acme Labs")
    assert.ok(repos.repos.includes("acme-labs/billing-api"))
    const presign = await (await fetch(`${gw.url}/api/import/presign`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ agent: "claude", scope: "global" }) })).json()
    assert.equal(gw.completedUploads().length, 0)
    await fetch(presign.url, { method: "PUT", body: "bytes" })
    await fetch(`${gw.url}/api/import/${presign.upload_id}/complete`, { method: "POST", headers: auth })
    assert.equal(gw.completedUploads().length, 1)
    assert.deepEqual(gw.log.filter((e) => e.kind.startsWith("import")).map((e) => e.kind), ["import-presign", "import-put", "import-complete"])
  } finally {
    await gw.close()
  }
})
