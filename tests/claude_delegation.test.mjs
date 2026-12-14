// Claude Code delegation evidence: which delegated agents and PR creations leave the adapter, and which never do.
// Synthetic transcripts only. Isolated: temporary HOME, file-only credential store, fake OS credential helpers.
import "./lib/isolated-env.mjs"
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { uploadFixture } from "./lib/capture-fixture.mjs"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { TEST_HOME, assertNoCredentialHelperCalls, removeTestHome } from "./lib/isolated-env.mjs"
import * as claude from "../bin/lib/claude-delegation.mjs"
import { MAX_CHILDREN, MAX_DEPTH, MAX_PRS, collectClaudeEvidence } from "../bin/lib/claude-delegation.mjs"
import { MAX_CHILDREN as OC_CHILDREN, MAX_DEPTH as OC_DEPTH, MAX_PRS as OC_PRS } from "../opencode/delegation.js"

after(() => {
  assertNoCredentialHelperCalls()
  removeTestHome()
})

const SESSION = "11111111-1111-4111-8111-111111111111"
const ag = c => `a${c.repeat(16)}`
const [A, B, C, D, E] = ["a", "b", "c", "d", "e"].map(ag)
const CWD = "/work/app"
const T0 = Date.parse("2027-01-15T08:00:00.000Z")
const stamp = s => new Date(T0 + s * 1000).toISOString()

// ------------------------------------------------------------------------------------------- transcript builders
const call = (id, name, input) => ({ kind: "call", id, name, input })
const done = (id, o = {}) => ({ kind: "done", id, ...o })
const raw = record => ({ kind: "raw", record })
const say = text => raw({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } })
const gh = (id, n, repo = "acme/app", extra = {}) => [
  call(id, "Bash", { command: `gh pr create --repo ${repo} --title 'private title'` }),
  done(id, { content: `private tool output\nhttps://github.com/${repo}/pull/${n}\n`, tur: { stdout: `https://github.com/${repo}/pull/${n}\n`, stderr: "", interrupted: false }, ...extra }),
]
const bash = (id, command, content = "", extra = {}) => [call(id, "Bash", { command }), done(id, { content, tur: { stdout: content, stderr: "" }, ...extra })]
const spawn = (id, agent, status = "async_launched", extra = {}) => [
  call(id, "Agent", { description: "private description", prompt: "private prompt" }),
  done(id, { content: "launched", tur: { status, agentId: agent, prompt: "private prompt", description: "private description" }, ...extra }),
]
const notify = (agent, tool, status, extra = {}) => raw({
  type: "user", origin: { kind: "task-notification" }, promptSource: "system",
  message: { role: "user", content: `<task-notification>\n<task-id>${agent}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<status>${status}</status>\n<summary>private summary</summary>\n<result>private result</result>\n</task-notification>` },
  ...extra,
})

// Owner: { session, agent? }. One record per step, in order, with the fields the harness writes on each.
function records(owner, steps, cwd = CWD) {
  return steps.flat().map((s, i) => {
    const base = {
      sessionId: owner.session, cwd, timestamp: stamp(owner.start + i), version: "2.1.150", gitBranch: "main", userType: "external",
      isSidechain: Boolean(owner.agent), ...(owner.agent && { agentId: owner.agent }),
    }
    if (s.kind === "raw") return { ...base, uuid: `${owner.agent ?? "main"}-raw-${i}`, ...s.record }
    if (s.kind === "call") {
      return { ...base, type: "assistant", uuid: `u-${s.id}`, message: { role: "assistant", content: [{ type: "tool_use", id: s.id, name: s.name, input: s.input }] } }
    }
    return {
      ...base, type: "user", uuid: `r-${s.id}`, sourceToolAssistantUUID: s.source ?? `u-${s.id}`,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: s.id, content: s.content ?? "", ...(s.error && { is_error: true }) }] },
      ...(s.tur !== undefined && { toolUseResult: s.tur }),
    }
  })
}

// spec: { id?, cwd?, root: steps, agents: { [id]: { steps, meta?|null, cwd?, start?, write?(file) } } }
function workspace({ id = SESSION, root = [], agents = {}, cwd = CWD } = {}) {
  const dir = mkdtempSync(join(TEST_HOME, "ws-"))
  const project = join(dir, "project")
  const subagents = join(project, id, "subagents")
  mkdirSync(subagents, { recursive: true })
  const transcriptPath = join(project, `${id}.jsonl`)
  writeFileSync(transcriptPath, records({ session: id, start: 0 }, root, cwd).map(r => JSON.stringify(r)).join("\n") + "\n")
  for (const [agent, spec] of Object.entries(agents)) {
    const file = join(subagents, `agent-${agent}.jsonl`)
    const body = spec.records ?? records({ session: spec.session ?? id, agent: spec.owner ?? agent, start: spec.start ?? 100 }, spec.steps ?? [], spec.cwd ?? cwd)
    if (spec.write) spec.write({ file, subagents, agent })
    else writeFileSync(file, body.map(r => JSON.stringify(r)).join("\n") + "\n")
    if (spec.meta !== null && spec.meta !== undefined) {
      writeFileSync(join(subagents, `agent-${agent}.meta.json`), typeof spec.meta === "string" ? spec.meta : JSON.stringify(spec.meta))
    }
  }
  return { dir, project, subagents, transcriptPath, sessionId: id, cwd }
}

// The shared recogniser's contract, as a stand-in: { key } | { ambiguous: true } | undefined.
const URL_LINE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\r?$/gm
function stub(seen = []) {
  return ({ command, output, exit, truncated }) => {
    seen.push({ command, output, exit, truncated })
    if (!/^gh pr create\b/.test(command)) return
    if (exit !== 0) return
    if (truncated) return { ambiguous: true }
    const hits = [...String(output).matchAll(URL_LINE)]
    if (hits.length !== 1) return { ambiguous: true }
    return { key: `${hits[0][1]}#${hits[0][2]}` }
  }
}
const run = (ws, creation = stub(), extra = {}) => collectClaudeEvidence({ transcriptPath: ws.transcriptPath, sessionId: ws.sessionId, cwd: ws.cwd, creation, ...extra })
const meta = (tool, parentAgentId) => ({ agentType: "general-purpose", description: "private description", toolUseId: tool, ...(parentAgentId && { parentAgentId }), spawnDepth: parentAgentId ? 2 : 1 })

test("the uploader sends only scoped creation evidence and never a child's messages", async t => {
  const capture = await uploadFixture(t)
  const cwd = capture.project
  const ws = workspace({ cwd, root: [raw({ type: "user", message: { role: "user", content: "please ship" } }), spawn("s", A)],
    agents: { [A]: { meta: meta("s"), steps: [say("child-only message"), gh("one", 42), gh("two", 43, "outside/app")] } } })
  const upload = transcript_path => capture.upload("claude", { session_id: SESSION, transcript_path, hook_event_name: "SessionEnd" })
  await upload(join(ws.subagents, `agent-${A}.jsonl`))
  assert.equal(capture.uploads().length, 0)
  await upload(ws.transcriptPath)
  assert.equal(capture.uploads().length, 1)
  const [conversation] = capture.conversations()
  assert.deepEqual(conversation.createdPrs, [{ pr: "acme/app#42", via: [A] }])
  assert.deepEqual(conversation.delegatedSessions.map(s => [s.id, s.parentId]), [[A, SESSION]])
  assert.doesNotMatch(JSON.stringify(conversation), /child-only message|outside\/app|private tool output/)
})

const ids = out => out.delegatedSessions.map(s => s.id)

// --------------------------------------------------------------------------------------------------------- tests

test("the limits and the outcome shape are the ones OpenCode capture uses", () => {
  assert.deepEqual([MAX_CHILDREN, MAX_DEPTH, MAX_PRS], [OC_CHILDREN, OC_DEPTH, OC_PRS])
  assert.deepEqual(Object.keys(claude).sort(), ["MAX_CHILD_BYTES", "MAX_CHILDREN", "MAX_DEPTH", "MAX_PRS", "MAX_ROOT_BYTES", "MAX_TOTAL_BYTES", "collectClaudeEvidence"].sort())
})

test("root, child and grandchild are traversable, with the actual creator kept apart from the root", async () => {
  const ws = workspace({
    root: [gh("t1", 1), spawn("s1", A), spawn("s2", D, "completed"), spawn("s3", E), notify(A, "s1", "completed"), notify(E, "s3", "failed")],
    agents: {
      [A]: { meta: meta("s1"), start: 100, steps: [spawn("g1", B), bash("v1", "gh pr view 12 --repo acme/app", "https://github.com/acme/app/pull/12\n"), notify(B, "g1", "completed")] },
      [B]: { meta: meta("g1", A), start: 200, steps: [gh("t2", 2), spawn("g2", C)] },
      [C]: { meta: meta("g2", B), start: 300, steps: [say("nothing")] },
      [D]: { meta: meta("s2"), start: 400, steps: [say("done")] },
      [E]: { meta: meta("s3"), start: 500, steps: [say("nothing")] },
    },
  })
  const out = await run(ws)
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#1", via: [] }, { pr: "acme/app#2", via: [A, B] }])
  assert.deepEqual(out.delegatedSessions, [
    { id: A, parentId: SESSION, createdAt: stamp(100), updatedAt: stamp(104), outcome: "completed" },
    { id: B, parentId: A, createdAt: stamp(200), updatedAt: stamp(203), outcome: "completed" },
    { id: C, parentId: B, createdAt: stamp(300), updatedAt: stamp(300), outcome: "unknown" },
    { id: D, parentId: SESSION, createdAt: stamp(400), updatedAt: stamp(400), outcome: "completed" },
    { id: E, parentId: SESSION, createdAt: stamp(500), updatedAt: stamp(500), outcome: "failed" },
  ])
  assert.deepEqual([out.truncated, out.ambiguous, out.excluded, out.unavailable], [false, 0, 0, 0])
  assert.equal("isChild" in out, false)
})

test("a child that failed is failed, and a result the harness never reported stays unknown", async () => {
  const ws = workspace({
    root: [spawn("s1", A), call("s2", "Agent", { prompt: "p" }), done("s2", { error: true, content: "Agent failed", tur: { status: "failed", agentId: B } }), spawn("s3", C), notify(C, "s3", "killed")],
    agents: {
      [A]: { meta: meta("s1"), steps: [say("x")] },
      [B]: { meta: meta("s2"), steps: [say("x")] },
      [C]: { meta: meta("s3"), steps: [say("x")] },
    },
  })
  const out = await run(ws)
  assert.deepEqual(out.delegatedSessions.map(s => [s.id, s.outcome]), [[A, "unknown"], [B, "failed"], [C, "unknown"]])
})

test("only the harness's own notification, only its head, and only for that agent and call, tells how a child ended", async () => {
  const typed = notify(A, "s1", "completed", { origin: { kind: "human" } })
  const inResult = say("<task-notification><task-id>" + B + "</task-id><status>completed</status></task-notification>")
  const late = raw({
    type: "user", origin: { kind: "task-notification" },
    message: { role: "user", content: `<task-notification>\n<task-id>${C}</task-id>\n<tool-use-id>s3</tool-use-id>\n<summary>private</summary>\n<result><status>completed</status></result>\n<status>completed</status></task-notification>` },
  })
  const wrongCall = notify(D, "other", "completed")
  const queued = raw({ type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: `<task-notification>\n<task-id>${E}</task-id>\n<tool-use-id>s5</tool-use-id>\n<status>failed</status>\n</task-notification>` } })
  const ws = workspace({
    root: [spawn("s1", A), spawn("s2", B), spawn("s3", C), spawn("s4", D), spawn("s5", E), typed, inResult, late, wrongCall, queued],
    agents: Object.fromEntries([A, B, C, D, E].map((id, i) => [id, { meta: meta(`s${i + 1}`), steps: [say("x")] }])),
  })
  const out = await run(ws)
  assert.deepEqual(out.delegatedSessions.map(s => [s.id, s.outcome]), [[A, "unknown"], [B, "unknown"], [C, "unknown"], [D, "unknown"], [E, "failed"]],
    "typed, quoted, out-of-place and wrong-call notifications say nothing; a queued notification from the harness does")
})

test("the shared recogniser sees what Claude Code recorded: command, stdout, exit, and whether the output is whole", async () => {
  const seen = []
  const ws = workspace({
    root: [
      bash("b1", "echo ok", "ok\n"),
      bash("b2", "gh pr create --repo acme/app", "Exit code 3\nboom", { error: true, tur: "Error: Exit code 3" }),
      bash("b3", "gh pr create --repo acme/app", "boom", { error: true, tur: undefined }),
      bash("b4", "gh pr create --repo acme/app", "<persisted-output>\nOutput too large", { tur: { stdout: "<persisted-output>", persistedOutputPath: "/x" } }),
      bash("b5", "gh pr create --repo acme/app", "started", { tur: { stdout: "started", backgroundTaskId: "bg1" } }),
      bash("b6", "sleep 99", "", { tur: { stdout: "", interrupted: true } }),
      bash("b7", "gh pr create --repo acme/app", "shown", { tur: { stdout: "from stdout", stderr: "warning" } }),
    ],
  })
  const out = await run(ws, stub(seen))
  assert.deepEqual(seen.map(s => [s.command, s.exit, s.truncated]), [
    ["echo ok", 0, false], ["gh pr create --repo acme/app", 3, false], ["gh pr create --repo acme/app", 1, false],
    ["gh pr create --repo acme/app", 0, true], ["gh pr create --repo acme/app", 0, true], ["sleep 99", 0, true], ["gh pr create --repo acme/app", 0, false],
  ])
  assert.equal(seen.at(-1).output, "from stdout")
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.ambiguous, 3, "an unfinished creation and one whose output is not whole are counted, never reported; a failed one is no creation")
})

test("only Bash and Agent calls are looked at, and a result needs the call it answers", async () => {
  const seen = []
  const ws = workspace({
    root: [
      call("x1", "Read", { command: "gh pr create --repo acme/app" }), done("x1", { content: "https://github.com/acme/app/pull/9\n" }),
      call("x2", "PowerShell", { command: "gh pr create --repo acme/app" }), done("x2", { content: "https://github.com/acme/app/pull/9\n" }),
      call("x3", "Bash", {}), done("x3", { content: "x" }),
      raw({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "nobody", content: "https://github.com/acme/app/pull/9\n" }] } }),
      raw({ type: "user", message: { role: "user", content: "gh pr create --repo acme/app\nhttps://github.com/acme/app/pull/9\n" } }),
      say("I ran gh pr create --repo acme/app: https://github.com/acme/app/pull/9"),
      call("x4", "Bash", { command: "gh pr create --repo acme/app" }),
      done("x4", { content: "https://github.com/acme/app/pull/9\n", source: "u-someone-else" }),
    ],
  })
  const out = await run(ws, stub(seen))
  assert.deepEqual(seen, [])
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.ambiguous, 1, "a result that names another call's record is a conflict, counted and never reported")
})

test("a repeated receipt counts once; competing creators, an invalid key and a recogniser that fails stay unresolved", async () => {
  const ws = workspace({
    root: [gh("t1", 4), ...gh("t1", 4), spawn("s1", A), gh("t3", 6), bash("z1", "bad", "x"), bash("z2", "throws", "x")],
    agents: { [A]: { meta: meta("s1"), steps: [gh("t4", 4), gh("t5", 5), gh("t5", 5)] } },
  })
  const creation = (given) => {
    if (given.command === "bad") return { key: "not a key" }
    if (given.command === "throws") throw new Error("private failure")
    return stub()(given)
  }
  const out = await run(ws, creation)
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#6", via: [] }, { pr: "acme/app#5", via: [A] }])
  assert.equal(out.ambiguous, 3, "a PR two sessions both claim, an invalid key and a recogniser that threw")
})

test("only the harness's own links make a child: wrong ids, forks, other folders and unconfirmed claims never do", async () => {
  const F = ag("f")
  const ws = workspace({
    root: [
      spawn("s1", A), spawn("s2", B), spawn("s3", C), spawn("s4", D), spawn("s5", E), spawn("s6", F), spawn("s7", "../escape"), spawn("s8", "short"),
      spawn("s9", "dead" + "0".repeat(8)),
    ],
    agents: {
      [A]: { meta: meta("s1"), steps: [gh("t1", 1)] },
      [B]: { meta: meta("OTHER-CALL"), steps: [gh("t2", 2)] }, // the manifest names another call
      [C]: { meta: meta("s3", D), steps: [gh("t3", 3)] }, // the manifest names another parent
      [D]: { meta: { ...meta("s4"), isFork: true }, steps: [gh("t4", 4)] },
      [E]: { meta: meta("s5"), owner: A, steps: [gh("t5", 5)] }, // the records say another agent
      [F]: { meta: meta("s6"), steps: [gh("t6", 6)], cwd: "/work/other" }, // another folder
    },
  })
  const out = await run(ws)
  assert.deepEqual(ids(out), [A])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#1", via: [A] }])
  assert.equal(out.excluded, 5 + 2, "a wrong call, a wrong parent, a fork, another agent's records and another folder, then two malformed ids")
  assert.equal(out.unavailable, 1, "a child the harness named but that is gone is unavailable, and never blocks the rest")
})

test("older sessions without a manifest link the main session's children, but never nested ones", async () => {
  const ws = workspace({
    root: [spawn("s1", A)],
    agents: { [A]: { meta: null, steps: [spawn("g1", B)] }, [B]: { meta: null, steps: [gh("t1", 1)] } },
  })
  const out = await run(ws)
  assert.deepEqual(ids(out), [A])
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.excluded, 1)
})

test("a manifest that cannot be read, or says fork, refuses the child", async () => {
  const ws = workspace({
    root: [spawn("s1", A), spawn("s2", B), spawn("s3", C)],
    agents: {
      [A]: { meta: "{not json", steps: [say("x")] },
      [B]: { meta: { ...meta("s2"), agentType: "fork" }, steps: [say("x")] },
      [C]: { meta: "[]", steps: [say("x")] },
    },
  })
  const out = await run(ws)
  assert.deepEqual(ids(out), [])
  assert.equal(out.excluded, 3)
})

test("a child's own file must be a sidechain of that agent, not a fork, and inside the workspace", async () => {
  const ws = workspace({
    root: [spawn("s1", A), spawn("s2", B), spawn("s3", C), spawn("s4", D)],
    agents: {
      [A]: { meta: meta("s1"), records: records({ session: SESSION, agent: A, start: 100 }, [[say("x")]]).map(r => ({ ...r, isSidechain: false })) },
      [B]: { meta: meta("s2"), records: [{ type: "fork-context-ref", agentId: B, parentSessionId: SESSION, parentLastUuid: "x", contextLength: 1 }, ...records({ session: SESSION, agent: B, start: 100 }, [[say("x")]])] },
      [C]: { meta: meta("s3"), records: records({ session: SESSION, agent: C, start: 100 }, [[say("x")]], "/elsewhere") },
      [D]: { meta: meta("s4"), records: records({ session: SESSION, agent: D, start: 100 }, [[say("x")]], `${CWD}/packages/a`) },
    },
  })
  const out = await run(ws)
  assert.deepEqual(ids(out), [D], "a worktree or folder below the workspace is inside it")
  assert.equal(out.excluded, 3)
})

test("a record whose folder is outside the workspace is not evidence, and is counted once", async () => {
  const ws = workspace({ root: [gh("t1", 1)] })
  const out = await run(ws, stub(), { cwd: "/work/app/sub" })
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.excluded, 1)
  const wide = await run(ws, stub(), { cwd: "/work" })
  assert.deepEqual(wide.createdPrs, [{ pr: "acme/app#1", via: [] }])
  const lookalike = await run(ws, stub(), { cwd: "/work/ap" })
  assert.deepEqual(lookalike.createdPrs, [])
})

test("links, files that are too large and unreadable ones are never followed", async () => {
  const ws = workspace({
    root: [spawn("s1", A), spawn("s2", B), spawn("s3", C), spawn("s4", D)],
    agents: {
      [A]: { meta: meta("s1"), steps: [gh("t1", 1)] },
      [B]: { meta: meta("s2"), steps: [say("x")] },
      [C]: { meta: meta("s3"), write: ({ file }) => writeFileSync(file, "x".repeat(claude.MAX_CHILD_BYTES + 1)) },
      [D]: { meta: meta("s4"), steps: [say("x")] },
    },
  })
  const outside = join(ws.dir, "outside.jsonl")
  writeFileSync(outside, records({ session: SESSION, agent: A, start: 100 }, [gh("t1", 1)]).map(r => JSON.stringify(r)).join("\n"))
  const { rmSync } = await import("node:fs")
  rmSync(join(ws.subagents, `agent-${A}.jsonl`))
  symlinkSync(outside, join(ws.subagents, `agent-${A}.jsonl`))
  rmSync(join(ws.subagents, `agent-${D}.meta.json`))
  symlinkSync(outside, join(ws.subagents, `agent-${D}.meta.json`))
  const out = await run(ws)
  assert.deepEqual(ids(out), [B])
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.excluded, 2, "a linked transcript and a linked manifest")
  assert.equal(out.unavailable, 1, "a file over the limit")

  const linked = workspace({ root: [spawn("s1", A)], agents: { [A]: { meta: meta("s1"), steps: [say("x")] } } })
  const real = join(linked.dir, "elsewhere")
  const { renameSync } = await import("node:fs")
  renameSync(join(linked.project, SESSION), real)
  symlinkSync(real, join(linked.project, SESSION))
  const viaLink = await run(linked)
  assert.deepEqual(ids(viaLink), [])
  assert.equal(viaLink.excluded, 1)

  const noFolder = workspace({ root: [spawn("s1", A)] })
  rmSync(join(noFolder.project, SESSION), { recursive: true })
  const missing = await run(noFolder)
  assert.deepEqual([ids(missing), missing.unavailable], [[], 1])
})

test("two claims that both fit one child leave no one to trust, and drop what hangs below it", async () => {
  const ws = workspace({
    root: [spawn("s1", A), spawn("s2", A), spawn("s3", B), gh("t0", 10)],
    agents: {
      [A]: { meta: null, steps: [spawn("g1", C), gh("t1", 11)] },
      [B]: { meta: meta("s3"), steps: [gh("t2", 12)] },
      [C]: { meta: meta("g1", A), steps: [gh("t3", 13)] },
    },
  })
  const out = await run(ws)
  assert.deepEqual(ids(out), [B])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#10", via: [] }, { pr: "acme/app#12", via: [B] }])
  assert.ok(out.excluded >= 1)

  const nested = workspace({
    root: [spawn("s1", A), spawn("s2", B)],
    agents: {
      [A]: { meta: meta("s1"), steps: [spawn("g1", C)] },
      [B]: { meta: meta("s2"), steps: [spawn("g2", C)] },
      [C]: { meta: meta("g1", A), steps: [gh("t3", 13)] },
    },
  })
  const second = await run(nested)
  assert.deepEqual(ids(second), [A, C, B], "the manifest names its parent: the other claim is the one that does not fit")
  assert.deepEqual(second.createdPrs, [{ pr: "acme/app#13", via: [A, C] }])
  assert.equal(second.excluded, 1)

  const same = workspace({
    root: [spawn("s1", A), call("s1", "Agent", { prompt: "again" }), done("s1", { content: "launched", tur: { status: "async_launched", agentId: B } })],
    agents: { [A]: { meta: meta("s1"), steps: [say("x")] }, [B]: { meta: meta("s1"), steps: [say("x")] } },
  })
  const conflict = await run(same)
  assert.deepEqual(ids(conflict), [])
  assert.ok(conflict.excluded >= 1, "one call id answering with two agents is a conflict")
})

test("a cycle or a repeated child is walked once", async () => {
  const ws = workspace({
    root: [spawn("s1", A), spawn("s2", A), spawn("s3", SESSION)],
    agents: {
      [A]: { meta: meta("s1"), steps: [spawn("g1", B), spawn("g2", A), spawn("g3", SESSION), gh("t1", 3)] },
      [B]: { meta: meta("g1", A), steps: [spawn("h1", A), spawn("h2", B)] },
    },
  })
  const out = await run(ws)
  assert.deepEqual(ids(out), [A, B])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#3", via: [A] }])
  assert.equal(out.truncated, false)
})

test("the walk is bounded by depth and by size, and says so", async () => {
  const chain = Array.from({ length: 12 }, (_, i) => `a${String(i).padStart(16, "0")}`)
  const agents = {}
  chain.forEach((id, i) => {
    agents[id] = { meta: meta(`c${i}`, i ? chain[i - 1] : undefined), start: 100 + i, steps: [...(chain[i + 1] ? [spawn(`c${i + 1}`, chain[i + 1])] : []), gh(`p${i}`, 100 + i)] }
  })
  const deep = workspace({ root: [spawn("c0", chain[0])], agents })
  const out = await run(deep)
  assert.equal(out.delegatedSessions.length, MAX_DEPTH)
  assert.equal(out.truncated, true)
  assert.ok(out.createdPrs.every(p => p.via.length <= MAX_DEPTH))

  const many = Array.from({ length: MAX_CHILDREN + 5 }, (_, i) => `b${String(i).padStart(16, "0")}`)
  const wide = workspace({
    root: many.map((id, i) => spawn(`w${i}`, id)),
    agents: Object.fromEntries(many.map((id, i) => [id, { meta: meta(`w${i}`), steps: [say("x")] }])),
  })
  const flat = await run(wide)
  assert.equal(flat.delegatedSessions.length, MAX_CHILDREN)
  assert.equal(flat.truncated, true)

  const small = workspace({ root: [spawn("s1", A)], agents: { [A]: { meta: meta("s1"), steps: [say("x")] } } })
  assert.equal((await run(small)).truncated, false)

  const lots = workspace({ root: Array.from({ length: MAX_PRS + 3 }, (_, i) => gh(`p${i}`, i + 1)) })
  const prs = await run(lots)
  assert.equal(prs.createdPrs.length, MAX_PRS)
  assert.equal(prs.truncated, true)
})

test("a main session is told apart from a child's or a fork's own transcript, and nothing else is read", async () => {
  const child = workspace({ root: [spawn("s1", A)], agents: { [A]: { meta: meta("s1"), steps: [gh("t1", 1)] } } })
  const expectChild = out => assert.deepEqual(out, { createdPrs: [], delegatedSessions: [], truncated: false, ambiguous: 0, excluded: 0, unavailable: 0, isChild: true })
  expectChild(await collectClaudeEvidence({ transcriptPath: join(child.subagents, `agent-${A}.jsonl`), sessionId: `agent-${A}`, cwd: CWD, creation: stub() }))
  const seen = []
  const sidechainRoot = workspace({ root: [raw({ type: "user", isSidechain: true, agentId: A, message: { role: "user", content: "p" } }), ...gh("t1", 1)] })
  expectChild(await run(sidechainRoot, stub(seen)))
  const branch = workspace({ root: [raw({ type: "user", forkedFrom: { sessionId: "22222222-2222-4222-8222-222222222222", messageUuid: "u" }, message: { role: "user", content: "p" } }), ...gh("t1", 1)] })
  expectChild(await run(branch, stub(seen)))
  const forked = workspace({ root: [raw({ type: "user", session_id: "22222222-2222-4222-8222-222222222222", message: { role: "user", content: "p" } }), ...gh("t1", 1)] })
  expectChild(await run(forked, stub(seen)))
  const copied = workspace({ root: [gh("t1", 1)] })
  writeFileSync(copied.transcriptPath, JSON.stringify({ type: "user", sessionId: "22222222-2222-4222-8222-222222222222", cwd: CWD, message: { role: "user", content: "p" } }) + "\n")
  expectChild(await run(copied, stub(seen)))
  assert.deepEqual(seen, [], "no tool call of a child or fork is ever looked at")

  const plain = workspace({ root: [raw({ type: "summary", summary: "private" }), raw({ type: "system", subtype: "turn_duration" }), raw({ type: "pr-link", prNumber: 5, prUrl: "https://github.com/acme/app/pull/5" }), ...gh("t1", 1)] })
  assert.deepEqual((await run(plain)).createdPrs, [{ pr: "acme/app#1", via: [] }], "state records, a PR link and sidechain records inside a main file are no evidence")
})

test("the root is the existing file whose name is the session; anything else is refused or unavailable", async () => {
  const ws = workspace({ root: [gh("t1", 1)] })
  const base = { transcriptPath: ws.transcriptPath, sessionId: ws.sessionId, cwd: CWD, creation: stub() }
  const empty = { createdPrs: [], delegatedSessions: [], truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 }
  assert.deepEqual(await collectClaudeEvidence({ ...base, sessionId: "33333333-3333-4333-8333-333333333333" }), { ...empty, excluded: 1 })
  assert.deepEqual(await collectClaudeEvidence({ ...base, sessionId: undefined }), { ...empty, excluded: 1 })
  assert.deepEqual(await collectClaudeEvidence({ ...base, transcriptPath: join(ws.project, "44444444-4444-4444-8444-444444444444.jsonl"), sessionId: "44444444-4444-4444-8444-444444444444" }), { ...empty, unavailable: 1 })
  assert.deepEqual(await collectClaudeEvidence({ ...base, transcriptPath: "relative/x.jsonl" }), { ...empty, unavailable: 1 })
  assert.deepEqual(await collectClaudeEvidence({ ...base, transcriptPath: join(ws.project, "..", "project", `${SESSION}.jsonl`).replace(".jsonl", ".txt") }), { ...empty, unavailable: 1 })
  assert.deepEqual(await collectClaudeEvidence({ ...base, cwd: "relative" }), { ...empty, unavailable: 1 })
  assert.deepEqual(await collectClaudeEvidence({ ...base, creation: undefined }), { ...empty, unavailable: 1 })
  assert.deepEqual(await collectClaudeEvidence(), { ...empty, unavailable: 1 })
  assert.deepEqual(await collectClaudeEvidence({ ...base, transcriptPath: join(ws.project, "bad name.jsonl"), sessionId: "bad name" }), { ...empty, excluded: 1 })

  const linked = workspace({ root: [gh("t1", 1)] })
  const real = join(linked.dir, "real.jsonl")
  const { renameSync } = await import("node:fs")
  renameSync(linked.transcriptPath, real)
  symlinkSync(real, linked.transcriptPath)
  assert.deepEqual(await run(linked), { ...empty, excluded: 1 })

  const big = workspace({})
  writeFileSync(big.transcriptPath, "x".repeat(claude.MAX_ROOT_BYTES + 1))
  assert.deepEqual(await run(big), { ...empty, unavailable: 1 })
})

test("unparsable lines are skipped, and U+2028 inside a record does not split it", async () => {
  const ws = workspace({ root: [gh("t1", 1)] })
  const lines = records({ session: SESSION, start: 0 }, [spawn("s1", A), [say("a\u2028b")]]).map(r => JSON.stringify(r))
  writeFileSync(ws.transcriptPath, `{"type":"user"\nnot json\n${lines.join("\n")}\n{"cut":`)
  writeFileSync(join(ws.subagents, `agent-${A}.jsonl`), records({ session: SESSION, agent: A, start: 100 }, [[say("x")]]).map(r => JSON.stringify(r)).join("\n"))
  writeFileSync(join(ws.subagents, `agent-${A}.meta.json`), JSON.stringify(meta("s1")))
  const out = await run(ws)
  assert.deepEqual(ids(out), [A])
})

test("only identifiers, ISO times and an outcome leave: no title, folder, command, prompt or output", async () => {
  const ws = workspace({
    root: [say("private root prose"), raw({ type: "user", message: { role: "user", content: "private user prompt" } }), spawn("s1", A), ...gh("t1", 1)],
    agents: { [A]: { meta: meta("s1"), steps: [...gh("t2", 2, "acme/app"), notify(B, "x", "completed")] } },
  })
  const out = await run(ws)
  assert.equal(out.createdPrs.length, 2)
  const text = JSON.stringify(out)
  assert.doesNotMatch(text, /private|\/work\/app|project|subagents|\.jsonl|toolu|gh pr/)
  assert.deepEqual(Object.keys(out).sort(), ["ambiguous", "createdPrs", "delegatedSessions", "excluded", "truncated", "unavailable"])
  for (const node of out.delegatedSessions) assert.ok(Object.keys(node).every(k => ["id", "parentId", "createdAt", "updatedAt", "outcome"].includes(k)))
  assert.ok(out.createdPrs.every(p => Object.keys(p).sort().join() === "pr,via"))
})

test("it only reads: the transcripts are byte for byte what they were", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs")
  const ws = workspace({ root: [spawn("s1", A), gh("t1", 1)], agents: { [A]: { meta: meta("s1"), steps: [gh("t2", 2)] } } })
  const snapshot = () => readdirSync(ws.project, { recursive: true }).sort().map(f => {
    const p = join(ws.project, f)
    return statSync(p).isFile() ? [f, readFileSync(p, "utf8")] : [f]
  })
  const before = snapshot()
  await run(ws)
  assert.deepEqual(snapshot(), before)
})
