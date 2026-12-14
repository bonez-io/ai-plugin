// Codex delegation evidence: which pull requests and delegated sessions leave a conversation, and what never does.
// Synthetic rollouts only, written under a temporary folder. No real Codex, history, sign-in or network.
// Isolated: temporary HOME, file-only credential store, fake OS credential helpers.
import "./lib/isolated-env.mjs"
import { uploadFixture } from "./lib/capture-fixture.mjs"
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import zlib from "node:zlib"
import { TEST_HOME, assertNoCredentialHelperCalls, removeTestHome } from "./lib/isolated-env.mjs"
import * as opencode from "../opencode/delegation.js"
import { MAX_CHILDREN, MAX_DEPTH, MAX_FILE_BYTES, MAX_PRS, collectCodexEvidence } from "../bin/lib/codex-delegation.mjs"

const DIR = mkdtempSync(join(TEST_HOME, "rollouts-"))
after(() => { assertNoCredentialHelperCalls(); removeTestHome() })

const WORK = "/work/app"
const uuid = n => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`
const [ROOT, A, B, C, D] = [1, 2, 3, 4, 5].map(uuid)
const stem = (id, minute = 0) => `rollout-2027-01-15T08-${String(minute).padStart(2, "0")}-00-${id}`
const at = sec => new Date(Date.UTC(2027, 0, 15, 8, 0, 0) + sec * 1000).toISOString()

// ------------------------------------------------------------------------------------------------ rollout builders

const line = (type, payload, sec = 1, extra = {}) => JSON.stringify({ timestamp: at(sec), type, payload, ...extra })
const meta = (id, o = {}) => line("session_meta", {
  id, timestamp: at(0), cwd: WORK, originator: "codex_cli_rs", cli_version: "0.0.0", source: "cli", ...o,
}, 0)
const spawned = (id, parent, o = {}) => meta(id, {
  session_id: ROOT,
  source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: null, agent_nickname: "private nickname", agent_role: null } } },
  ...o,
})
const event = (type, sec, extra = {}) => line("event_msg", { type, ...extra }, sec)
const started = sec => event("task_started", sec)
const completed = sec => event("task_complete", sec, { last_agent_message: "private final message" })
const aborted = sec => event("turn_aborted", sec, { reason: "interrupted" })
const context = (cwd, sec = 1) => line("turn_context", { cwd, model: "m" }, sec)

const call = (callId, name, args, sec = 2, extra = {}) =>
  line("response_item", { type: "function_call", name, arguments: JSON.stringify(args), call_id: callId, ...extra }, sec)
const result = (callId, output, sec = 3) => line("response_item", { type: "function_call_output", call_id: callId, output }, sec)

const url = (number, repo = "acme/app") => `Creating pull request for feature\nhttps://github.com/${repo}/pull/${number}\n`
const execHeader = (exit = 0) => `Chunk ID: a1b2c3\nWall time: 0.1230 seconds\n${exit === null ? "Process running with session ID 7" : `Process exited with code ${exit}`}\nOriginal token count: 20\nOutput:\n`
const createCommand = (repo = "acme/app") => `gh pr create --repo ${repo} --title 'private title' --body 'private body'`

// A completed `gh pr create`, as unified exec records it.
const created = (callId, number, { repo = "acme/app", sec = 2 } = {}) => [
  call(callId, "exec_command", { cmd: createCommand(repo), workdir: WORK }, sec),
  result(callId, execHeader(0) + url(number, repo), sec + 1),
]
const spawn = (callId, id, sec = 2, extra = {}) => [
  call(callId, "spawn_agent", { message: "private prompt", agent_type: "worker" }, sec, extra),
  result(callId, JSON.stringify({ agent_id: id, nickname: "private nickname" }), sec + 1),
]
const spawnPath = (callId, path, id, sec = 2) => [
  call(callId, "spawn_agent", { message: "private prompt", task_name: path.split("/").at(-1) }, sec),
  result(callId, JSON.stringify({ task_name: path, nickname: "private nickname" }), sec + 1),
  ...(id ? [event("sub_agent_activity", sec + 1, { kind: "started", agent_thread_id: id, agent_path: path, event_id: `e-${callId}` })] : []),
]

let files = []
const write = (id, lines, { minute = 0, ext = ".jsonl", content } = {}) => {
  const path = join(DIR, `${stem(id, minute)}${ext}`)
  writeFileSync(path, content ?? `${lines.join("\n")}\n`)
  files.push(path)
  return path
}

// A recognizer in the shape the caller supplies, recording what the adapter hands it.
function recognizer() {
  const seen = []
  const creation = args => {
    seen.push(args)
    if (!/\bgh pr create\b/.test(args.command) || args.exit !== 0) return undefined
    const repo = /--repo (\S+)/.exec(args.command)?.[1]
    const hits = [...args.output.matchAll(/https:\/\/github\.com\/(\S+?)\/pull\/(\d+)/g)]
    if (args.truncated || !repo || hits.length !== 1 || hits[0][1] !== repo) return { ambiguous: true }
    return { key: `${repo}#${hits[0][2]}` }
  }
  return { creation, seen }
}

// Runs the adapter over what was written. `listed` counts calls of the lazy candidate list.
async function collect(rootLines, { rollouts, creation, cwd = WORK, sessionId, transcriptPath } = {}) {
  const root = write(ROOT, rootLines)
  const recognize = recognizer()
  const listed = { calls: 0 }
  const out = await collectCodexEvidence({
    transcriptPath: transcriptPath ?? root,
    sessionId: sessionId ?? stem(ROOT),
    cwd,
    creation: creation ?? recognize.creation,
    rollouts: rollouts ?? (() => { listed.calls++; return [...files] }),
  })
  return { out, listed, seen: recognize.seen }
}

const reset = () => { files = [] }

test("the uploader keeps the rollout stem, links the child and never uploads its text", async t => {
  const capture = await uploadFixture(t)
  const dir = join(capture.root, "sessions")
  mkdirSync(dir)
  const save = (id, lines) => {
    const path = join(dir, `${stem(id)}.jsonl`)
    writeFileSync(path, lines.join("\n").replaceAll(WORK, capture.project) + "\n")
    return path
  }
  const message = text => line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] })
  const root = save(ROOT, [meta(ROOT), message("please ship"), ...spawn("spawn", A)])
  const child = save(A, [spawned(A, ROOT), message("child-only message"), ...created("make", 42), completed(5)])
  const upload = (session_id, transcript_path) => capture.upload("codex", { session_id, transcript_path }, { CODEX_HOME: capture.root })
  await upload(A, child)
  assert.equal(capture.uploads().length, 0)
  await upload(ROOT, root)
  const [conversation] = capture.conversations()
  assert.equal(conversation?.sessionId, stem(ROOT))
  assert.deepEqual(conversation.createdPrs, [{ pr: "acme/app#42", via: [A] }])
  assert.deepEqual(conversation.delegatedSessions.map(s => [s.id, s.parentId]), [[A, stem(ROOT)]])
  assert.doesNotMatch(JSON.stringify(conversation), /child-only message|private title/)
})
const quiet = { truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 }

// ------------------------------------------------------------------------------------------------ the conversation's own receipts

test("a creation made by the conversation itself is recorded with an empty path, in every shell form Codex writes", async () => {
  reset()
  const { out, seen } = await collect([
    meta(ROOT), started(1),
    ...created("c1", 1),
    // `shell` with an argument list, and the older JSON result
    call("c2", "shell", { command: ["bash", "-lc", createCommand()], workdir: WORK }),
    result("c2", JSON.stringify({ output: url(2), metadata: { exit_code: 0, duration_seconds: 0.4 } })),
    // `shell_command` with a line, and the "Exit code:" header
    call("c3", "shell_command", { command: createCommand(), workdir: WORK }),
    result("c3", `Exit code: 0\nWall time: 1.2 seconds\nOutput:\n${url(3)}`),
    // a bare argument list is quoted back into one line
    call("c4", "shell", { command: ["gh", "pr", "create", "--repo", "acme/app", "--title", "two words"] }),
    result("c4", `Exit code: 0\nWall time: 0 seconds\nOutput:\n${url(4)}`),
    // a local shell call (legacy item) answered by a function output
    line("response_item", { type: "local_shell_call", call_id: "c5", status: "completed", action: { type: "exec", command: ["bash", "-lc", createCommand()] } }),
    result("c5", `Exit code: 0\nWall time: 0 seconds\nOutput:\n${url(5)}`),
    // a result written as content parts
    call("c6", "exec_command", { cmd: createCommand() }),
    result("c6", [{ type: "input_text", text: execHeader(0) }, { type: "input_text", text: url(6) }]),
    completed(9),
  ])
  assert.deepEqual(out.createdPrs.map(p => p.pr), ["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#4", "acme/app#5", "acme/app#6"])
  assert.ok(out.createdPrs.every(p => Array.isArray(p.via) && p.via.length === 0))
  assert.deepEqual(out.delegatedSessions, [])
  assert.deepEqual({ ...out, createdPrs: [] }, { createdPrs: [], delegatedSessions: [], ...quiet })
  assert.ok(!("isChild" in out))
  const commands = seen.map(s => s.command)
  assert.equal(commands[0], createCommand(), "the command line, once")
  assert.equal(commands[1], createCommand(), "the script of bash -lc")
  assert.equal(commands[3], "gh pr create --repo acme/app --title 'two words'", "an argument list, quoted back")
  assert.equal(seen[0].exit, 0)
  assert.match(seen[0].output, /^Creating pull request for feature\nhttps:\/\/github\.com\/acme\/app\/pull\/1\n$/, "the output, without the header")
  assert.equal(seen[0].truncated, false)
})

test("the exit code is read from Codex's header only: a failed, running or unrecognised result is never a success", async () => {
  reset()
  const { out, seen } = await collect([
    meta(ROOT),
    call("f1", "exec_command", { cmd: createCommand() }), result("f1", execHeader(1) + url(1)),
    call("f2", "exec_command", { cmd: createCommand() }), result("f2", execHeader(null) + url(2)),
    // a command that prints a success header of its own, under a real failure header
    call("f3", "exec_command", { cmd: createCommand() }), result("f3", `${execHeader(2)}Exit code: 0\nProcess exited with code 0\n${url(3)}`),
    // a result that is none of Codex's forms
    call("f4", "exec_command", { cmd: createCommand() }), result("f4", `Exit code: 0\n${url(4)}`),
    call("f5", "exec_command", { cmd: createCommand() }), result("f5", "exec_command failed: sandbox denied"),
    call("f6", "exec_command", { cmd: createCommand() }),
    // a call that never got a result, and a result that never had a call
    result("f7", execHeader(0) + url(7)),
  ])
  assert.deepEqual(out.createdPrs, [])
  assert.deepEqual(seen.map(s => s.exit), [1, undefined, 2, undefined, undefined])
})

test("a truncated result is passed as truncated, so the recognizer can refuse it", async () => {
  reset()
  const { out, seen } = await collect([
    meta(ROOT),
    call("t1", "exec_command", { cmd: createCommand() }), result("t1", `${execHeader(0)}…1200 tokens truncated…${url(1)}`),
    call("t2", "shell_command", { command: createCommand() }), result("t2", `Exit code: 0\nWall time: 3 seconds\nTotal output lines: 900\nOutput:\n${url(2)}`),
  ])
  assert.deepEqual(seen.map(s => s.truncated), [true, true])
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.ambiguous, 2)
})

test("a recognizer that throws, answers oddly or invents a key never produces a receipt", async () => {
  for (const answer of [() => { throw new Error("boom") }, () => ({}), () => ({ key: "../../etc/passwd#1" }), () => ({ key: "acme/app#0" }), () => ({ key: "acme/app#12 extra" }), () => 5]) {
    reset()
    const { out } = await collect([meta(ROOT), ...created("c1", 1)], { creation: answer })
    assert.deepEqual(out.createdPrs, [])
    assert.equal(out.ambiguous, 1)
  }
  reset()
  const { out } = await collect([meta(ROOT), ...created("c1", 1)], { creation: () => undefined })
  assert.deepEqual(out, { createdPrs: [], delegatedSessions: [], ...quiet })
})

test("the same receipt twice is one; a call ID used twice is not trusted", async () => {
  reset()
  const { out } = await collect([
    meta(ROOT),
    ...created("c1", 1), ...created("c2", 1), ...created("c3", 2),
    call("d", "exec_command", { cmd: createCommand() }), call("d", "exec_command", { cmd: createCommand() }),
    result("d", execHeader(0) + url(9)),
  ])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#1", via: [] }, { pr: "acme/app#2", via: [] }])
  assert.equal(out.ambiguous, 1)
})

// ------------------------------------------------------------------------------------------------ delegated sessions

test("root, child and grandchild: the creator is kept apart, each session carries its parent, times and outcome", async () => {
  reset()
  write(A, [
    spawned(A, ROOT), started(1),
    ...spawn("s1", B, 2), ...created("p2", 2, { sec: 4 }), completed(6),
  ])
  write(B, [
    spawned(B, A, { timestamp: at(10) }), started(11), ...created("p3", 3, { sec: 12 }), aborted(20),
  ])
  write(C, [spawned(C, ROOT), started(1)])
  const { out, listed } = await collect([
    meta(ROOT), started(1),
    ...created("p1", 1),
    ...spawn("r1", A, 5), ...spawn("r2", C, 6),
    call("r3", "exec_command", { cmd: "gh pr view 40 --repo acme/app" }), result("r3", execHeader(0) + url(40)),
    completed(30),
  ])
  assert.deepEqual(out.createdPrs, [
    { pr: "acme/app#1", via: [] },
    { pr: "acme/app#2", via: [A] },
    { pr: "acme/app#3", via: [A, B] },
  ])
  assert.deepEqual(out.delegatedSessions, [
    { id: A, parentId: stem(ROOT), createdAt: at(0), updatedAt: at(6), outcome: "completed" },
    { id: B, parentId: A, createdAt: at(10), updatedAt: at(20), outcome: "failed" },
    { id: C, parentId: stem(ROOT), createdAt: at(0), updatedAt: at(1), outcome: "unknown" },
  ])
  assert.deepEqual({ ...out, createdPrs: [], delegatedSessions: [] }, { createdPrs: [], delegatedSessions: [], ...quiet })
  assert.equal(listed.calls, 1, "the candidate list is asked for once however many children there are")
})

test("path-addressed agents link only through the start Codex recorded at exactly that path", async () => {
  reset()
  const path = "/root/worker"
  write(A, [spawned(A, ROOT, { agent_path: path }), started(1), ...created("p1", 1), completed(4)])
  const linked = await collect([meta(ROOT), ...spawnPath("r1", path, A)])
  assert.deepEqual(linked.out.createdPrs, [{ pr: "acme/app#1", via: [A] }])
  assert.deepEqual(linked.out.delegatedSessions.map(s => [s.id, s.parentId, s.outcome]), [[A, stem(ROOT), "completed"]])

  reset()
  write(A, [spawned(A, ROOT, { agent_path: path })])
  const unlinked = await collect([meta(ROOT), ...spawnPath("r1", path, undefined)])
  assert.deepEqual(unlinked.out.delegatedSessions, [])
  assert.equal(unlinked.out.unavailable, 1, "a name with no recorded thread is not guessed from files")
  assert.equal(unlinked.listed.calls, 0)

  reset()
  write(A, [spawned(A, ROOT, { agent_path: path })]); write(B, [spawned(B, ROOT, { agent_path: path })])
  const twice = await collect([meta(ROOT), ...spawnPath("r1", path, A), event("sub_agent_activity", 4, { kind: "started", agent_thread_id: B, agent_path: path })])
  assert.deepEqual(twice.out.delegatedSessions, [])
  assert.equal(twice.out.excluded, 1, "two threads recorded at one path: neither is chosen")

  reset()
  write(A, [spawned(A, ROOT, { agent_path: "/root/other" })])
  const renamed = await collect([meta(ROOT), ...spawnPath("r1", path, A)])
  assert.deepEqual(renamed.out.delegatedSessions, [])
  assert.equal(renamed.out.excluded, 1, "the child's own path must be the one the parent named")
})

test("only what Codex itself recorded makes a child: another parent, a fork, a folder, a repository or a tree never do", async () => {
  reset()
  const [wrongParent, fork, forkOfParent, elsewhere, otherRepo, otherTree, notSpawned, wrongId, gone] = [10, 11, 12, 13, 14, 15, 16, 17, 18].map(uuid)
  write(wrongParent, [spawned(wrongParent, C), ...created("x", 21)])
  write(fork, [spawned(fork, ROOT, { forked_from_id: uuid(99) }), ...created("x", 22)])
  write(forkOfParent, [spawned(forkOfParent, ROOT, { forked_from_id: ROOT }), started(1), completed(2)])
  write(elsewhere, [spawned(elsewhere, ROOT, { cwd: "/work/other" }), ...created("x", 23)])
  write(otherRepo, [spawned(otherRepo, ROOT, { git: { repository_url: "https://example.test/other/repo.git" } }), ...created("x", 24)])
  write(otherTree, [spawned(otherTree, ROOT, { session_id: uuid(98) }), ...created("x", 25)])
  write(notSpawned, [meta(notSpawned), ...created("x", 26)])
  write(wrongId, [spawned(uuid(97), ROOT), ...created("x", 27)])
  write(C, [spawned(C, B)])
  write(B, [spawned(B, A), ...spawn("n1", C)])
  write(A, [spawned(A, ROOT, { git: { repository_url: "https://example.test/acme/app" } }), ...spawn("n2", B)])
  const { out } = await collect([
    meta(ROOT, { git: { repository_url: "https://example.test/acme/app.git" } }),
    ...[wrongParent, fork, forkOfParent, elsewhere, otherRepo, otherTree, notSpawned, wrongId, gone, A].flatMap((id, i) => spawn(`r${i}`, id, 2 + i)),
  ])
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [forkOfParent, A, B, C], "a spawned agent that inherited its parent's context is still a spawned agent")
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.excluded, 7, "wrong parent, fork, folder, repository, tree, a root-sourced thread and a mismatched ID")
  assert.equal(out.unavailable, 1, "a deleted child is unavailable, and never blocks the rest")
})

test("a context-inheriting child repeats its parent's history: that history is the parent's, not the child's", async () => {
  reset()
  const inherited = created("p1", 1)
  write(A, [
    spawned(A, ROOT, { forked_from_id: ROOT }),
    ...inherited, ...spawn("r1", A), ...spawn("r2", B),
    started(10), ...created("own", 2, { sec: 11 }), completed(14),
  ])
  write(B, [spawned(B, ROOT, { forked_from_id: ROOT, subagent_history_start_ordinal: 100 }),
    line("response_item", { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: createCommand() }), call_id: "old" }, 2, { ordinal: 5 }),
    line("response_item", { type: "function_call_output", call_id: "old", output: execHeader(0) + url(8) }, 3, { ordinal: 6 }),
    ...created("mine", 9, { sec: 5 }).map((l, i) => JSON.stringify({ ...JSON.parse(l), ordinal: 101 + i })),
  ])
  const { out } = await collect([meta(ROOT), ...inherited, ...spawn("r1", A, 5), ...spawn("r2", B, 6)])
  assert.deepEqual(out.createdPrs, [
    { pr: "acme/app#1", via: [] },
    { pr: "acme/app#2", via: [A] },
    { pr: "acme/app#9", via: [B] },
  ])
  assert.equal(out.ambiguous, 0)
})

test("a child that worked in another folder at any point is not counted", async () => {
  reset()
  write(A, [spawned(A, ROOT), context(WORK), ...created("x", 1), context("/work/elsewhere", 9)])
  write(B, [spawned(B, ROOT), context(WORK), context(`${WORK}/`), ...created("y", 2)])
  const { out } = await collect([meta(ROOT), ...spawn("r1", A), ...spawn("r2", B, 6)])
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [B])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#2", via: [B] }])
  assert.equal(out.excluded, 1)
})

test("two different creators of one pull request are not a tie to break", async () => {
  reset()
  write(A, [spawned(A, ROOT), ...created("x", 4), ...created("y", 5), ...created("z", 5)])
  const { out } = await collect([meta(ROOT), ...created("p", 4), ...spawn("r1", A, 5)])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#5", via: [A] }])
  assert.equal(out.ambiguous, 1)
})

test("a cycle or a repeated child is walked once", async () => {
  reset()
  write(A, [spawned(A, ROOT), ...spawn("a1", B), ...spawn("a2", ROOT), ...created("x", 3)])
  write(B, [spawned(B, A), ...spawn("b1", A), ...spawn("b2", B)])
  const { out } = await collect([meta(ROOT), ...spawn("r1", A), ...spawn("r2", A, 9), ...spawn("r3", ROOT, 10)])
  assert.deepEqual(out.delegatedSessions.map(s => [s.id, s.parentId]), [[A, stem(ROOT)], [B, A]])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#3", via: [A] }])
  assert.equal(out.truncated, false)
})

test("the walk is bounded by depth and by size, and says so", async () => {
  reset()
  const chain = Array.from({ length: MAX_DEPTH + 4 }, (_, i) => uuid(1000 + i))
  chain.forEach((id, i) => write(id, [spawned(id, i === 0 ? ROOT : chain[i - 1]), ...(chain[i + 1] ? spawn(`n${i}`, chain[i + 1]) : []), ...created(`p${i}`, 100 + i)]))
  const deep = await collect([meta(ROOT), ...spawn("r", chain[0])])
  assert.equal(deep.out.delegatedSessions.length, MAX_DEPTH)
  assert.equal(deep.out.truncated, true)
  assert.ok(deep.out.createdPrs.every(p => p.via.length <= MAX_DEPTH))

  reset()
  const many = Array.from({ length: MAX_CHILDREN + 5 }, (_, i) => uuid(2000 + i))
  many.forEach(id => write(id, [spawned(id, ROOT)]))
  const wide = await collect([meta(ROOT), ...many.flatMap((id, i) => spawn(`w${i}`, id, 2 + i))])
  assert.equal(wide.out.delegatedSessions.length, MAX_CHILDREN)
  assert.equal(wide.out.truncated, true)

  reset()
  const small = await collect([meta(ROOT), ...spawn("r", A)].concat([]), { rollouts: () => [write(A, [spawned(A, ROOT)])] })
  assert.equal(small.out.truncated, false)
})

test("more creations than the limit are cut with the flag set, not silently", async () => {
  reset()
  const { out } = await collect([meta(ROOT), ...Array.from({ length: MAX_PRS + 3 }, (_, i) => created(`p${i}`, i + 1)).flat()])
  assert.equal(out.createdPrs.length, MAX_PRS)
  assert.equal(out.truncated, true)
})

test("limits match the OpenCode adapter", () => {
  assert.equal(MAX_CHILDREN, opencode.MAX_CHILDREN)
  assert.equal(MAX_DEPTH, opencode.MAX_DEPTH)
  assert.equal(MAX_PRS, opencode.MAX_PRS)
})

test("a spawn result is trusted only in the exact shapes Codex writes", async () => {
  reset()
  write(A, [spawned(A, ROOT), ...created("x", 1)])
  const shapes = [
    [call("a", "spawn_agent", {}), result("a", "collab spawn failed: agent limit reached")],
    [call("b", "spawn_agent", {}), result("b", JSON.stringify({ agent_id: "../../etc/passwd" }))],
    [call("c", "spawn_agent", {}), result("c", JSON.stringify({ agent_id: `${A} ` }))],
    [call("d", "spawn_agent", {}), result("d", JSON.stringify({ agent_id: 5 }))],
    [call("e", "spawn_agent", {}), result("e", JSON.stringify({ task_name: "/root/../x" }))],
    [call("f", "spawn_agent", {}, 2, { namespace: "elsewhere" }), result("f", JSON.stringify({ agent_id: A }))],
    [call("g", "close_agent", {}), result("g", JSON.stringify({ agent_id: A }))],
    [call("h", "spawn_agent", {})],
    [result("i", JSON.stringify({ agent_id: A }))],
  ]
  const none = await collect([meta(ROOT), ...shapes.flat()])
  assert.deepEqual(none.out, { createdPrs: [], delegatedSessions: [], ...quiet })
  assert.equal(none.listed.calls, 0, "nothing was linked, so no candidate was looked for")

  reset()
  write(A, [spawned(A, ROOT), ...created("x", 1)])
  const upper = await collect([meta(ROOT), call("a", "spawn_agent", {}, 2, { namespace: "multi_agent_v1" }), result("a", [{ type: "output_text", text: JSON.stringify({ agent_id: A.toUpperCase() }) }])])
  assert.deepEqual(upper.out.delegatedSessions.map(s => s.id), [A], "IDs are lowercase UUIDs, a namespaced v1 call and part-list results are read")
})

// ------------------------------------------------------------------------------------------------ files

test("a missing, duplicated, linked, oversized or unreadable child is counted and never blocks the rest", async () => {
  reset()
  write(A, [spawned(A, ROOT), ...created("x", 1)])
  write(B, [spawned(B, ROOT)]); write(B, [spawned(B, ROOT)], { minute: 5 })
  const real = write(C, [spawned(C, ROOT)])
  const linked = join(DIR, `${stem(D, 3)}.jsonl`)
  try { symlinkSync(real, linked); files.push(linked) } catch { /* no symbolic links here: the file is simply missing */ }
  const big = uuid(30)
  const bigPath = write(big, [spawned(big, ROOT)])
  truncateSync(bigPath, MAX_FILE_BYTES + 1)
  const garbage = uuid(31)
  write(garbage, [], { content: "not json\n\u0000\u0001\n" })
  const gone = uuid(32)
  const { out } = await collect([meta(ROOT), ...[A, B, C, D, big, garbage, gone].flatMap((id, i) => spawn(`r${i}`, id, 2 + i))])
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [A, C])
  assert.equal(out.excluded, 1, "two files for one session: neither is chosen")
  assert.equal(out.unavailable, 4, "a symbolic link, an oversized file, no meta line, a file that is not there")
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#1", via: [A] }])
})

test("a compressed child is read when this Node can decompress it, and is the same rollout as its plain twin", async (t) => {
  if (typeof zlib.zstdCompressSync !== "function") return t.skip("this Node has no zstd")
  reset()
  const lines = [spawned(A, ROOT), ...created("x", 6), completed(5)]
  write(A, lines, { ext: ".jsonl.zst", content: zlib.zstdCompressSync(Buffer.from(`${lines.join("\n")}\n`)) })
  const alone = await collect([meta(ROOT), ...spawn("r", A)])
  assert.deepEqual(alone.out.createdPrs, [{ pr: "acme/app#6", via: [A] }])

  reset()
  write(A, lines, { ext: ".jsonl.zst", content: zlib.zstdCompressSync(Buffer.from(`${lines.join("\n")}\n`)) })
  write(A, lines)
  const twin = await collect([meta(ROOT), ...spawn("r", A)])
  assert.equal(twin.out.excluded, 0)
  assert.deepEqual(twin.out.delegatedSessions.map(s => s.id), [A])
})

test("a child's file is not read past the total budget", async () => {
  reset()
  const ids = Array.from({ length: 6 }, (_, i) => uuid(40 + i))
  for (const id of ids) {
    const path = write(id, [spawned(id, ROOT)])
    truncateSync(path, MAX_FILE_BYTES)
  }
  const { out } = await collect([meta(ROOT), ...ids.flatMap((id, i) => spawn(`r${i}`, id, 2 + i))])
  assert.equal(out.truncated, true)
  assert.ok(out.delegatedSessions.length >= 1 && out.delegatedSessions.length < ids.length)
})

test("the candidate list is lazy and a failing one only makes children unavailable", async () => {
  reset()
  const none = await collect([meta(ROOT), ...created("p", 1)])
  assert.equal(none.listed.calls, 0)
  assert.deepEqual(none.out.createdPrs, [{ pr: "acme/app#1", via: [] }])

  for (const rollouts of [() => { throw new Error("no") }, () => "not a list", () => undefined, null]) {
    reset()
    const { out } = await collect([meta(ROOT), ...created("p", 1), ...spawn("r1", A), ...spawn("r2", B, 6)], { rollouts })
    assert.deepEqual(out.createdPrs, [{ pr: "acme/app#1", via: [] }])
    assert.equal(out.unavailable, 2)
  }
})

test("a candidate that does not look like a rollout of that session is never opened", async () => {
  reset()
  write(A, [spawned(A, ROOT), ...created("x", 1)])
  const decoy = join(DIR, "notes.jsonl")
  writeFileSync(decoy, `${spawned(A, ROOT)}\n`)
  const relative = `rollout-2027-01-15T08-00-00-${A}.jsonl`
  const { out } = await collect([meta(ROOT), ...spawn("r", A)], { rollouts: () => [decoy, relative, 5, null, join(DIR, "sub", `${stem(A)}.txt`)] })
  assert.deepEqual(out.delegatedSessions, [])
  assert.equal(out.unavailable, 1)
})

// ------------------------------------------------------------------------------------------------ the root

test("a delegated or forked conversation is marked and nothing is read from it", async () => {
  const cases = {
    "a spawned agent": spawned(A, ROOT),
    "a review": meta(A, { source: { subagent: "review" } }),
    "a compaction helper": meta(A, { source: { subagent: "compact" } }),
    "another sub-agent source": meta(A, { source: { subagent: { other: "x" } } }),
    "an internal helper": meta(A, { source: { internal: "guardian" } }),
    "a source written as one word": meta(A, { source: "subagent_review" }),
    "a fork": meta(A, { forked_from_id: ROOT }),
    "a thread naming a parent": meta(A, { parent_thread_id: ROOT }),
    "a helper thread source": meta(A, { thread_source: "subagent" }),
    "a thread of another tree": meta(A, { session_id: ROOT }),
  }
  for (const [name, first] of Object.entries(cases)) {
    reset()
    const path = join(DIR, `${stem(A, 9)}.jsonl`)
    writeFileSync(path, `${first}\n${created("x", 1).join("\n")}\n${spawn("s", B).join("\n")}\n`)
    const recognize = recognizer()
    let listed = 0
    const out = await collectCodexEvidence({ transcriptPath: path, sessionId: stem(A, 9), cwd: WORK, creation: recognize.creation, rollouts: () => { listed++; return [] } })
    assert.deepEqual(out, { createdPrs: [], delegatedSessions: [], ...quiet, isChild: true }, name)
    assert.equal(recognize.seen.length, 0, `${name}: no command was looked at`)
    assert.equal(listed, 0, name)
  }
})

test("ordinary conversations are not marked", async () => {
  for (const extra of [{ source: "cli" }, { source: "vscode" }, { source: "exec" }, { source: "mcp" }, { source: { custom: "other" } }, { thread_source: "user" }, { session_id: ROOT }, {}]) {
    reset()
    const { out } = await collect([meta(ROOT, extra)])
    assert.ok(!("isChild" in out), JSON.stringify(extra))
    assert.deepEqual(out, { createdPrs: [], delegatedSessions: [], ...quiet })
  }
})

test("a conversation is read only when it is the one named and inside the verified folder", async () => {
  reset()
  const created1 = created("x", 1)
  const wrongFolder = await collect([meta(ROOT), ...created1], { cwd: "/work/elsewhere" })
  assert.deepEqual(wrongFolder.out, { createdPrs: [], delegatedSessions: [], ...quiet, excluded: 1 })
  assert.equal(wrongFolder.seen.length, 0)

  for (const cwd of ["relative/dir", "", 5]) {
    reset()
    const { out } = await collect([meta(ROOT), ...created1], { cwd })
    assert.equal(out.excluded, 1, String(cwd))
  }

  reset()
  const moved = await collect([meta(ROOT), context(WORK), ...created1, context("/work/elsewhere", 8)])
  assert.deepEqual(moved.out, { createdPrs: [], delegatedSessions: [], ...quiet, excluded: 1 }, "a session that worked elsewhere is not attributed to this folder")

  reset()
  const stays = await collect([meta(ROOT), context(WORK), context(`${WORK}/`, 2), ...created1])
  assert.equal(stays.out.createdPrs.length, 1)

  for (const sessionId of [5, {}, "", "not-a-session", `${stem(ROOT)}/../x`, stem(ROOT).toUpperCase().replace("ROLLOUT", "rollout") + "x", "x".repeat(200), uuid(77)]) {
    reset()
    const { out } = await collect([meta(ROOT), ...created1], { sessionId })
    assert.deepEqual(out, { createdPrs: [], delegatedSessions: [], ...quiet, unavailable: 1 }, String(sessionId))
  }

  reset()
  const bare = await collect([meta(ROOT), ...created1], { sessionId: ROOT })
  assert.equal(bare.out.createdPrs.length, 1, "a bare thread ID is accepted as well as the file's stem")

  reset()
  const other = await collect([meta(uuid(77)), ...created1])
  assert.deepEqual(other.out, { createdPrs: [], delegatedSessions: [], ...quiet, unavailable: 1 }, "a file that is another thread's")
})

test("a root that cannot be read says so; a partly written one is read as far as it goes", async () => {
  reset()
  const missing = await collect([meta(ROOT)], { transcriptPath: join(DIR, "nothing.jsonl") })
  assert.deepEqual(missing.out, { createdPrs: [], delegatedSessions: [], ...quiet, unavailable: 1 })
  for (const transcriptPath of [5, "", "relative.jsonl", `${DIR}/x\0.jsonl`, DIR, join(DIR, "x.txt")]) {
    const { out } = await collect([meta(ROOT)], { transcriptPath })
    assert.equal(out.unavailable, 1, String(transcriptPath))
  }
  const empty = write(uuid(60), [], { content: "" })
  assert.equal((await collect([meta(ROOT)], { transcriptPath: empty })).out.unavailable, 1)
  const noMeta = write(uuid(61), [], { content: `${started(1)}\n` })
  assert.equal((await collect([meta(ROOT)], { transcriptPath: noMeta })).out.unavailable, 1)

  reset()
  const real = write(uuid(62), [meta(uuid(62))])
  const link = join(DIR, `${stem(uuid(63))}.jsonl`)
  let linked = true
  try { symlinkSync(real, link) } catch { linked = false }
  if (linked) assert.equal((await collect([meta(ROOT)], { transcriptPath: link, sessionId: stem(uuid(63)) })).out.unavailable, 1, "a symbolic link is not followed")

  reset()
  const partial = await collect([meta(ROOT), "{ not json", ...created("x", 1), '{"timestamp":"2027-01-15T08:00:09.000Z","type":"response_item","payload":{"type":"func'])
  assert.deepEqual(partial.out.createdPrs, [{ pr: "acme/app#1", via: [] }])
})

// ------------------------------------------------------------------------------------------------ what leaves

test("only identifiers, ISO times and an outcome leave: no prompt, nickname, command, output, folder or file name", async () => {
  reset()
  write(A, [
    spawned(A, ROOT, { cwd: WORK, base_instructions: { text: "private instructions" } }),
    line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "private child transcript" }] }, 1),
    ...spawn("n", B, 2),
    ...created("x", 2), completed(8),
  ])
  write(B, [spawned(B, A), line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "private grandchild transcript" }] }, 1)])
  const { out } = await collect([
    meta(ROOT, { git: { repository_url: "https://example.test/private/repo" } }),
    line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "private user prompt password=hunter2hunter2" }] }, 1),
    ...created("p", 1), ...spawn("r", A, 5), completed(9),
  ])
  assert.equal(out.createdPrs.length, 2)
  assert.equal(out.delegatedSessions.length, 2)
  const text = JSON.stringify(out)
  assert.doesNotMatch(text.replaceAll(stem(ROOT), "<root>"), /private|hunter2|nickname|\/work|rollout-|\.jsonl|example\.test/)
  assert.equal(out.delegatedSessions[0].parentId, stem(ROOT), "the first level names the session exactly as the caller gave it")
  assert.deepEqual(Object.keys(out).sort(), ["ambiguous", "createdPrs", "delegatedSessions", "excluded", "truncated", "unavailable"])
  for (const node of out.delegatedSessions) {
    assert.ok(Object.keys(node).every(key => ["id", "parentId", "createdAt", "updatedAt", "outcome"].includes(key)))
    assert.match(node.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    assert.ok(["completed", "failed", "unknown"].includes(node.outcome))
    assert.match(node.createdAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  }
  for (const pr of out.createdPrs) {
    assert.match(pr.pr, /^[\w-]+\/[\w.-]+#[1-9]\d*$/)
    assert.ok(pr.via.every(id => /^[0-9a-f-]{36}$/.test(id)))
  }
})

test("the adapter does not run commands, sign in or touch a credential store", async () => {
  reset()
  const { out } = await collect([meta(ROOT), ...created("p", 1)])
  assert.equal(out.createdPrs.length, 1)
  assertNoCredentialHelperCalls()
})
