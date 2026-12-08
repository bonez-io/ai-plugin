import test from "node:test"
import assert from "node:assert/strict"
import { buildTrace, normalizeStream } from "../lib/normalize.mjs"
import { bonezToolName } from "../lib/contract.mjs"
import { stream } from "./helpers.mjs"

const calls = (events) => events.filter((e) => e.kind === "tool_call")

test("tool names reduce to the plain Bonez name in every harness", () => {
  assert.equal(bonezToolName("mcp__plugin_bonez_bonez__recall_memories"), "recall_memories")
  assert.equal(bonezToolName("mcp__bonez__save_memory"), "save_memory")
  assert.equal(bonezToolName("mcp__github__create_issue"), null)
  assert.equal(bonezToolName("recall_memories", "bonez"), "recall_memories")
  assert.equal(bonezToolName("recall_memories", "plugin-bonez-bonez"), "recall_memories")
  assert.equal(bonezToolName("recall_memories", "linear"), null)
  assert.equal(bonezToolName("bonez_recall_memories"), "recall_memories")
  assert.equal(bonezToolName("read"), null)
})

test("claude: calls, results, hooks, edits, session", () => {
  const ev = buildTrace("claude", [{ text: stream("claude-recall.jsonl") }])
  assert.equal(ev.find((e) => e.kind === "session").id, "sess-claude-1")
  const hook = ev.find((e) => e.kind === "hook")
  assert.equal(hook.event, "SessionStart")
  assert.match(hook.text, /bonez_system_model_brief/)
  const [recall, edit] = calls(ev)
  assert.equal(recall.name, "recall_memories")
  assert.equal(recall.args.repo, "acme-labs/billing-api")
  assert.equal(recall.result.ok, true)
  assert.equal(edit.bonez, false)
  assert.equal(ev.filter((e) => e.kind === "edit").length, 1)
  assert.ok(recall.seq < ev.find((e) => e.kind === "edit").seq)
  assert.equal(ev.at(-1).kind, "end")
})

test("claude: a denied write is a denied result, not a success", () => {
  const ev = buildTrace("claude", [{ text: stream("claude-save-denied.jsonl") }])
  const [save] = calls(ev)
  assert.equal(save.name, "save_memory")
  assert.equal(save.result.ok, false)
  assert.equal(save.result.denied, true)
})

test("codex: an MCP call, a file change, the thread id", () => {
  const ev = buildTrace("codex", [{ text: stream("codex-recall.jsonl") }])
  assert.equal(ev.find((e) => e.kind === "session").id, "thread-1")
  assert.equal(calls(ev).length, 1, "started and completed are one call")
  assert.equal(calls(ev)[0].name, "recall_memories")
  assert.equal(calls(ev)[0].result.ok, true)
  assert.equal(ev.filter((e) => e.kind === "edit")[0].path, "src/webhooks/retry.py")
})

test("cursor: an MCP call is named by its tool, native tools by their key", () => {
  const ev = buildTrace("cursor", [{ text: stream("cursor-recall.jsonl") }])
  assert.equal(calls(ev).filter((c) => c.bonez).length, 1)
  assert.equal(calls(ev)[0].name, "recall_memories")
  assert.equal(calls(ev)[0].args.repo, "acme-labs/billing-api")
  assert.equal(calls(ev)[0].result.ok, true)
  assert.equal(ev.filter((e) => e.kind === "edit").length, 1)
  assert.equal(ev.find((e) => e.kind === "session").id, "chat-1")
})

test("opencode: direct tool names, and Code Mode scripts", () => {
  const direct = buildTrace("opencode", [{ text: stream("opencode-recall.jsonl") }])
  assert.equal(calls(direct).filter((c) => c.bonez)[0].name, "recall_memories")
  assert.equal(direct.filter((e) => e.kind === "edit").length, 1)
  assert.equal(direct.find((e) => e.kind === "session").id, "ses_1")
  const code = buildTrace("opencode", [{ text: stream("opencode-codemode.jsonl") }])
  const [c] = calls(code)
  assert.equal(c.name, "search_system_model")
  assert.equal(c.codeMode, true)
})

test("grok reads the Claude wire format", () => {
  const ev = normalizeStream("grok", stream("claude-recall.jsonl"))
  assert.equal(calls(ev)[0].name, "recall_memories")
})

test("lines that are not JSON, or are unknown events, are skipped", () => {
  const ev = normalizeStream("claude", 'garbage\n{"type":"future_event","x":1}\n{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}\n')
  assert.deepEqual(ev.map((e) => e.kind), ["text"])
})

test("turns are numbered and sequenced across the run", () => {
  const ev = buildTrace("claude", [{ text: stream("claude-recall.jsonl") }, { text: stream("claude-noise.jsonl") }])
  assert.deepEqual([...new Set(ev.map((e) => e.turn))], [0, 1])
  assert.ok(ev.every((e, i) => e.seq === i))
})

test("a harness that could not reach the model leaves an error event, not an answer", () => {
  for (const harness of ["claude", "grok"]) {
    const ev = buildTrace(harness, [{ text: stream("claude-not-logged-in.jsonl") }])
    assert.equal(ev.filter((e) => e.kind === "text").length, 0)
    assert.match(ev.find((e) => e.kind === "error").text, /Not logged in/)
  }
  const codex = buildTrace("codex", [{ text: '{"type":"turn.failed","error":{"message":"401 unauthorized"}}\n' }])
  assert.match(codex.find((e) => e.kind === "error").text, /401/)
})
