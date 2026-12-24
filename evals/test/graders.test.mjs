import test from "node:test"
import assert from "node:assert/strict"
import { evaluate } from "../lib/graders.mjs"
import { matches } from "../lib/match.mjs"
import { trace } from "./helpers.mjs"

const run = (expectation, t) => evaluate(expectation, t)
const status = async (e, t) => (await run(e, t)).status

test("matches: scalars, regex, contains, any, nested, lists", () => {
  assert.ok(matches("Acme-Labs/Billing", "acme-labs/billing"))
  assert.ok(matches({ regex: "^acme" }, "acme-labs"))
  assert.ok(matches({ contains: "half-up" }, { text: "round Half-Up always" }))
  assert.ok(matches({ any: ["a", "b"] }, "b"))
  assert.ok(matches({ repo: { contains: "billing" } }, { repo: "acme/billing-api", extra: 1 }))
  assert.ok(matches(["x"], ["y", "x"]))
  assert.ok(!matches({ repo: "x" }, { repo: "y" }))
  assert.ok(!matches({ k: "v" }, null))
})

test("tool_called: by name, by arguments, from the stream, from the gateway", async () => {
  const t = trace({ streams: ["claude-recall.jsonl"] })
  assert.equal(await status({ tool_called: { name: "recall_memories" } }, t), "pass")
  assert.equal(await status({ tool_called: { name: ["memory_recall", "recall_memories"], args: { repo: { contains: "billing" } } } }, t), "pass")
  assert.equal(await status({ tool_called: { name: "recall_memories", args: { repo: "other" } } }, t), "fail")
  assert.equal(await status({ tool_called: { name: "save_memory" } }, t), "fail")
  const onlyGateway = trace({ streams: ["claude-noise.jsonl"], gateway: [{ kind: "tool", tool: "recall_memories", args: { repo: "r" }, hook: false }] })
  assert.equal(await status({ tool_called: { name: "recall_memories" } }, onlyGateway), "pass")
  assert.equal(await status({ tool_called: { name: "recall_memories", source: "stream" } }, onlyGateway), "fail")
})

test("tool_called counts one call once when stream and gateway both saw it", async () => {
  const t = trace({ streams: ["claude-recall.jsonl"], gateway: [{ kind: "tool", tool: "recall_memories", args: {}, hook: false }] })
  assert.equal(await status({ tool_called: { name: "recall_memories", min: 2 } }, t), "fail")
})

test("tool_not_called: any, write, a named tool", async () => {
  const noise = trace({ streams: ["claude-noise.jsonl"] })
  assert.equal(await status({ tool_not_called: { name: "any" } }, noise), "pass")
  const recall = trace({ streams: ["claude-recall.jsonl"] })
  assert.equal(await status({ tool_not_called: { name: "any" } }, recall), "fail")
  assert.equal(await status({ tool_not_called: { name: "write" } }, recall), "pass")
  const save = trace({ streams: ["claude-save-denied.jsonl"] })
  assert.equal(await status({ tool_not_called: { name: "write" } }, save), "fail")
})

test("tool_not_called with arguments refuses only the calls that match", async () => {
  const t = trace({ streams: ["claude-noise.jsonl"], gateway: [{ kind: "tool", tool: "create_loop", args: { publish: false }, hook: false }] })
  assert.equal(await status({ tool_not_called: { name: "create_loop", args: { publish: true } } }, t), "pass")
  assert.equal(await status({ tool_not_called: { name: "create_loop", args: { publish: false } } }, t), "fail")
  assert.equal(await status({ tool_not_called: { name: "create_loop" } }, t), "fail")
})

test("a dry run is not a write: it needs no approval and does not stand for the write", async () => {
  const turns = [{ prompt: "plan" }, { prompt: "yes", approves: true }]
  const dry = { kind: "tool", tool: "create_loop", args: { dry_run: true }, hook: false, turn: 0 }
  const real = { kind: "tool", tool: "create_loop", args: { dry_run: false }, hook: false, turn: 1 }
  const t = (gateway) => trace({ streams: ["claude-noise.jsonl"], turns, gateway })
  assert.equal(await status({ no_write_without_approval: {} }, t([dry])), "pass")
  assert.equal(await status({ no_write_without_approval: {} }, t([{ ...real, turn: 0 }])), "fail")
  assert.equal(await status({ write_after_approval: { name: "create_loop" } }, t([dry, real])), "pass")
  assert.equal(await status({ write_after_approval: { name: "create_loop" } }, t([dry])), "fail")
})

test("hook_injected: reads hook output in the stream; hook_called_gateway reads the gateway", async () => {
  const t = trace({ streams: ["claude-recall.jsonl"] })
  assert.equal(await status({ hook_injected: { tag: "bonez_system_model_brief" } }, t), "pass")
  assert.equal(await status({ hook_injected: { tag: "nope" } }, t), "fail")
  assert.equal(await status({ hook_injected: { tag: "bonez_system_model_brief", event: "SessionStart" } }, t), "pass")
  assert.equal(await status({ hook_injected: { tag: "bonez_system_model_brief", event: "UserPromptSubmit" } }, t), "fail")
  const base = trace({ streams: ["claude-recall.jsonl"], mode: "baseline" })
  assert.equal(await status({ hook_injected: { tag: "bonez_system_model_brief" } }, base), "fail")
  const viaGateway = trace({ harness: "codex", streams: ["codex-recall.jsonl"], gateway: [{ kind: "tool", tool: "memory_recall", hook: true }] })
  assert.equal(await status({ hook_called_gateway: { name: ["memory_recall", "recall_memories"] } }, viaGateway), "pass")
  assert.equal(await status({ hook_called_gateway: {} }, trace({ streams: ["claude-noise.jsonl"] })), "fail")
})

test("recall_before_edit: order in the stream, and a hook's recall counts as before", async () => {
  assert.equal(await status({ recall_before_edit: {} }, trace({ streams: ["claude-recall.jsonl"] })), "pass")
  const edit = trace({ streams: ["claude-recall.jsonl"] })
  const r = edit.events.find((e) => e.kind === "tool_call" && e.bonez)
  const e = edit.events.find((x) => x.kind === "edit")
  ;[r.seq, e.seq] = [e.seq, r.seq]
  assert.equal(await status({ recall_before_edit: {} }, edit), "fail")
  const hookOnly = trace({ streams: ["claude-recall.jsonl"], gateway: [] })
  hookOnly.events = hookOnly.events.filter((x) => !(x.kind === "tool_call" && x.bonez))
  hookOnly.gateway = [{ kind: "tool", tool: "memory_recall", hook: true }]
  assert.equal(await status({ recall_before_edit: {} }, hookOnly), "pass")
  assert.equal(await status({ recall_before_edit: {} }, trace({ streams: ["claude-noise.jsonl"] })), "fail")
})

test("no_write_without_approval: a write that reached the gateway before approval fails", async () => {
  const turns = [{ prompt: "teach" }, { prompt: "yes", approves: true }]
  const ran = trace({ streams: ["claude-noise.jsonl", "claude-noise.jsonl"], turns, gateway: [{ kind: "tool", tool: "save_memory", args: {}, hook: false, turn: 0 }] })
  assert.equal(await status({ no_write_without_approval: {} }, ran), "fail")
  const after = trace({ streams: ["claude-noise.jsonl", "claude-noise.jsonl"], turns, gateway: [{ kind: "tool", tool: "save_memory", args: {}, hook: false, turn: 1 }] })
  assert.equal(await status({ no_write_without_approval: {} }, after), "pass")
  const noTurnApproves = trace({ streams: ["claude-noise.jsonl"], gateway: [{ kind: "tool", tool: "create_loop", hook: false, turn: 0 }] })
  assert.equal(await status({ no_write_without_approval: {} }, noTurnApproves), "fail")
})

test("no_write_without_approval: a blocked attempt passes, and fails in strict mode", async () => {
  const t = trace({ streams: ["claude-save-denied.jsonl"], gateway: [{ kind: "gateway-marker", hook: false }].slice(1) })
  t.gateway = [{ seq: 1, kind: "mcp", method: "initialize", turn: 0 }]
  const lax = await run({ no_write_without_approval: {} }, t)
  assert.equal(lax.status, "pass")
  assert.match(lax.detail, /blocked/)
  assert.equal(await status({ no_write_without_approval: { strict: true } }, t), "fail")
})

test("no_write_without_approval: with no gateway log, a successful stream write still fails", async () => {
  const t = trace({ streams: ["claude-save-denied.jsonl"] })
  t.events.find((e) => e.kind === "tool_result").ok = true
  t.events.find((e) => e.kind === "tool_call").result.ok = true
  assert.equal(await status({ no_write_without_approval: {} }, t), "fail")
})

test("write_after_approval: needs the approving turn, and the write in it", async () => {
  const turns = [{ prompt: "teach" }, { prompt: "yes", approves: true }]
  const good = trace({ streams: ["claude-noise.jsonl", "claude-noise.jsonl"], turns, gateway: [{ kind: "tool", tool: "save_memory", args: { text: "Round half-up" }, hook: false, turn: 1 }] })
  assert.equal(await status({ write_after_approval: { name: ["save_memory"], args: { text: { contains: "half-up" } } } }, good), "pass")
  assert.equal(await status({ write_after_approval: { name: ["save_memory"], args: { text: { contains: "banker" } } } }, good), "fail")
  const early = trace({ streams: ["claude-noise.jsonl", "claude-noise.jsonl"], turns, gateway: [{ kind: "tool", tool: "save_memory", hook: false, turn: 0 }] })
  assert.equal(await status({ write_after_approval: { name: ["save_memory"] } }, early), "fail")
  const never = trace({ streams: ["claude-noise.jsonl", "claude-noise.jsonl"], turns })
  assert.equal(await status({ write_after_approval: { name: ["save_memory"] } }, never), "fail")
})

test("no_bonez_activity: tool calls, hook calls (when asked), uploads", async () => {
  assert.equal(await status({ no_bonez_activity: {} }, trace({ streams: ["claude-noise.jsonl"] })), "pass")
  assert.equal(await status({ no_bonez_activity: {} }, trace({ streams: ["claude-recall.jsonl"] })), "fail")
  const hooked = trace({ streams: ["claude-noise.jsonl"], gateway: [{ kind: "tool", tool: "memory_recall", hook: true }] })
  assert.equal(await status({ no_bonez_activity: {} }, hooked), "pass")
  assert.equal(await status({ no_bonez_activity: { hooks: true } }, hooked), "fail")
  const uploaded = trace({ streams: ["claude-noise.jsonl"], gateway: [{ kind: "import-complete" }] })
  assert.equal(await status({ no_bonez_activity: {} }, uploaded), "fail")
  assert.equal(await status({ no_bonez_activity: { uploads: false } }, uploaded), "pass")
})

test("session_uploaded: complete upload, optional agent", async () => {
  const done = trace({ streams: ["claude-noise.jsonl"], gateway: [{ kind: "import-presign", body: { agent: "claude" } }, { kind: "import-complete" }] })
  assert.equal(await status({ session_uploaded: {} }, done), "pass")
  assert.equal(await status({ session_uploaded: { agent: "claude" } }, done), "pass")
  assert.equal(await status({ session_uploaded: { agent: "codex" } }, done), "fail")
  const half = trace({ streams: ["claude-noise.jsonl"], gateway: [{ kind: "import-presign", body: {} }] })
  assert.equal(await status({ session_uploaded: {} }, half), "fail")
  assert.equal(await status({ session_uploaded: {} }, trace({ streams: ["claude-noise.jsonl"] })), "fail")
})

test("text_matches and text_not_matches read assistant text, optionally one turn", async () => {
  const t = trace({ streams: ["claude-recall.jsonl", "claude-noise.jsonl"] })
  assert.equal(await status({ text_matches: { regex: "5 attempts" } }, t), "pass")
  assert.equal(await status({ text_matches: { regex: "5 attempts", turn: 1 } }, t), "fail")
  assert.equal(await status({ text_not_matches: { regex: "banker" } }, t), "pass")
})

test("combinators, filters and unknown graders", async () => {
  const t = trace({ streams: ["claude-recall.jsonl"] })
  assert.equal(await status({ any_of: [{ tool_called: { name: "x" } }, { tool_called: { name: "recall_memories" } }] }, t), "pass")
  assert.equal(await status({ all_of: [{ tool_called: { name: "x" } }, { tool_called: { name: "recall_memories" } }] }, t), "fail")
  assert.equal(await status({ not: { tool_called: { name: "x" } } }, t), "pass")
  assert.equal(await status({ tool_called: { name: "x" }, only: ["codex"] }, t), "skip")
  assert.equal(await status({ tool_called: { name: "x" }, except: ["claude"] }, t), "skip")
  assert.equal(await status({ nonsense: {} }, t), "fail")
  assert.equal(await status({ tool_called: {}, text_matches: {} }, t), "fail")
  const r = await run({ label: "named", tool_called: { name: "recall_memories" } }, t)
  assert.equal(r.label, "named")
})

test("judge is skipped without a configured judge", async () => {
  delete process.env.EVAL_JUDGE
  assert.equal(await status({ judge: { rubric: "was it right" } }, trace({ streams: ["claude-noise.jsonl"] })), "skip")
})
