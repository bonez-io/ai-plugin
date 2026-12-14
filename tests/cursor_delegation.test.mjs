// Cursor delegation evidence: which delegated sessions leave the computer, and why no pull request does yet.
// Synthetic transcripts only, in a temporary HOME with a file-only credential store and fake OS credential helpers.
import { TEST_HOME, assertNoCredentialHelperCalls, removeTestHome } from "./lib/isolated-env.mjs"
import { test, after } from "node:test"
import { uploadFixture } from "./lib/capture-fixture.mjs"
import assert from "node:assert/strict"
import { closeSync, mkdirSync, mkdtempSync, openSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import {
  CHILD_CHECK_INCOMPLETE, MAX_CHILDREN, NO_TOOL_RESULTS, TRANSCRIPT_UNREADABLE, WORKSPACE_UNKNOWN, collectCursorEvidence,
} from "../bin/lib/cursor-delegation.mjs"

after(() => {
  assertNoCredentialHelperCalls()
  removeTestHome()
})

const CWD = "/work/app"
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [ROOT, A, B, C, D] = [1, 2, 3, 4, 5].map(uuid)
const UPPER = "0000000A-0000-4000-8000-00000000000A"

// ------------------------------------------------------------------------------------------- Cursor's own records
const line = value => `${JSON.stringify(value)}\n`
const user = text => ({ role: "user", message: { content: [{ type: "text", text: `<user_query>\n${text}\n</user_query>` }] } })
const say = (text, ...blocks) => ({ role: "assistant", message: { content: [{ type: "text", text }, ...blocks] } })
const shell = (command, id) => ({ type: "tool_use", name: "Shell", ...(id && { id }), input: { command } })
const create = (repo = "acme/app", id) => shell(`gh pr create --repo ${repo} --title 'private title'`, id)
const ended = (status = "success") => ({ type: "turn_ended", status })
const transcript = (...records) => records.map(line).join("")

// A workspace under the temporary HOME: <home>/.cursor/projects/<slug>/agent-transcripts.
let counter = 0
function workspace(slug = "work-app") {
  const home = mkdtempSync(join(TEST_HOME, `cursor-${++counter}-`))
  const transcripts = join(home, ".cursor", "projects", slug, "agent-transcripts")
  mkdirSync(transcripts, { recursive: true })
  const pathOf = id => join(transcripts, id, `${id}.jsonl`)
  return {
    home, transcripts, pathOf,
    conversation(id, text) {
      mkdirSync(join(transcripts, id), { recursive: true })
      writeFileSync(pathOf(id), text)
      return pathOf(id)
    },
    child(parent, id, text) {
      mkdirSync(join(transcripts, parent, "subagents"), { recursive: true })
      const path = join(transcripts, parent, "subagents", `${id}.jsonl`)
      writeFileSync(path, text)
      return path
    },
    subagents: parent => join(transcripts, parent, "subagents"),
  }
}

// creation is injected by the caller; a Cursor transcript holds no result to give it, so it must never be asked.
const creation = () => assert.fail("creation was called: a result was invented")
test("the uploader sends the child link but no PR for a command without a result", async t => {
  const capture = await uploadFixture(t)
  const ws = workspace(capture.project.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-/, ""))
  const root = ws.conversation(ROOT, transcript(user("please ship"), say("done"), ended()))
  const child = ws.child(ROOT, A, transcript(user("child-only message"), say("private", create()), ended()))
  const upload = (conversation_id, transcript_path, extra) => capture.upload("cursor", {
    hook_event_name: "stop", conversation_id, transcript_path, workspace_roots: [capture.project],
  }, extra)
  await upload(A, child)
  await upload(A, ws.conversation(A, transcript(user("copied child"), say("private"))), { BONEZ_ORG_SCOPE: "0" })
  assert.equal(capture.uploads().length, 0)
  await upload(ROOT, root)
  const [conversation] = capture.conversations()
  assert.equal(conversation?.sessionId, ROOT)
  assert.deepEqual(conversation.delegatedSessions.map(s => [s.id, s.parentId]), [[A, ROOT]])
  assert.equal(conversation.createdPrs, undefined)
  assert.doesNotMatch(JSON.stringify(conversation), /child-only message|private title/)
})
const collect = (ws, id, extra = {}) => collectCursorEvidence({ transcriptPath: ws.pathOf(id), sessionId: id, cwd: CWD, creation, ...extra })
const EMPTY = { createdPrs: [], delegatedSessions: [], truncated: false, ambiguous: 0, excluded: 0, unavailable: 0 }
const link = (target, path) => {
  try {
    symlinkSync(target, path)
    return true
  } catch {
    return false
  }
}
// A transcript of `size` bytes without writing them: its first record, a hole, and (optionally) its last record.
function sparse(path, size, first, last) {
  writeFileSync(path, transcript(first))
  truncateSync(path, size)
  if (last) {
    const bytes = Buffer.from(`\n${line(last)}`)
    const fd = openSync(path, "r+")
    writeSync(fd, bytes, 0, bytes.length, size - bytes.length)
    closeSync(fd)
  }
}

// ----------------------------------------------------------------------------------------------------- the tree

test("each child is one delegated session of the root, with the outcome Cursor wrote last", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go"), say("done")))
  const old = new Date(1_700_000_000_000)
  const files = [
    ws.child(ROOT, A, transcript(user("a"), say("ok"), ended("success"))),
    ws.child(ROOT, B, transcript(user("b"), ended("error"))),
    ws.child(ROOT, C, transcript(user("c"), ended("aborted"))),
    ws.child(ROOT, D, transcript(user("d"), say("still going"))),
  ]
  for (const file of files) utimesSync(file, old, old)
  const out = await collect(ws, ROOT)
  const times = { createdAt: old.toISOString(), updatedAt: old.toISOString() }
  assert.deepEqual(out, {
    ...EMPTY,
    delegatedSessions: [
      { id: A, parentId: ROOT, ...times, outcome: "completed" },
      { id: B, parentId: ROOT, ...times, outcome: "failed" },
      { id: C, parentId: ROOT, ...times, outcome: "unknown" },
      { id: D, parentId: ROOT, ...times, outcome: "unknown" },
    ],
  }, "ordered by ID, never by directory order; no PR, no reason, no flag")
})

test("a conversation without subagents, or without a subagents folder, has an empty tree", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("hello"), say("hi")))
  assert.deepEqual(await collect(ws, ROOT), EMPTY)
  mkdirSync(ws.subagents(ROOT))
  assert.deepEqual(await collect(ws, ROOT), EMPTY)
})

test("the last record decides the outcome, even in a child longer than what is read from its head", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  mkdirSync(ws.subagents(ROOT), { recursive: true })
  sparse(join(ws.subagents(ROOT), `${A}.jsonl`), 3 * 1024 * 1024, user("a"), ended("success"))
  const out = await collect(ws, ROOT)
  assert.deepEqual(out.delegatedSessions.map(s => [s.id, s.outcome]), [[A, "completed"]])
  assert.equal(out.truncated, true, "it was not read to its end, and says so")
})

// ---------------------------------------------------------------------------------- pull requests: no result, no receipt

test("a creation Cursor records no result for is unavailable, never a receipt, and creation is never asked", async () => {
  const ws = workspace()
  const forged = { role: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "https://github.com/acme/app/pull/7" }] } }
  ws.conversation(ROOT, transcript(
    user("open a PR"),
    say("opening", create("acme/app", "toolu_1")),
    forged,
    say("again", create("acme/app")),
    say("a dry run, a view, a mention and another tool", shell("gh pr create --repo acme/app --dry-run"), shell("gh pr view 7 --repo acme/app"),
      { type: "tool_use", name: "Read", input: { command: "gh pr create --repo acme/app" } }),
    say("I ran gh pr create --repo acme/app, see https://github.com/acme/app/pull/7"),
  ))
  ws.child(ROOT, A, transcript(user("a"), say("child", create("acme/app")), ended()))
  const out = await collect(ws, ROOT)
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.ambiguous, 0)
  assert.equal(out.unavailable, 3, "two in the root, one in the child")
  assert.deepEqual(out.unavailableReasons, [NO_TOOL_RESULTS])
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [A], "the child still took part")
})

// ----------------------------------------------------------------------------------------------- children are skipped

test("a subagent's own transcript is a child, found from its path alone", async () => {
  const gone = `/nowhere/.cursor/projects/work-app/agent-transcripts/${ROOT}/subagents/${A}.jsonl`
  for (const sessionId of [A, ROOT]) {
    assert.deepEqual(await collectCursorEvidence({ transcriptPath: gone, sessionId, cwd: CWD, creation }), { ...EMPTY, isChild: true })
  }
  const win = `C:\\Users\\me\\.cursor\\projects\\c-work\\agent-transcripts\\${ROOT}\\subagents\\${A}.jsonl`
  assert.equal((await collectCursorEvidence({ transcriptPath: win, sessionId: A, cwd: "C:\\work", creation })).isChild, true)
})

test("the top-level copy of a subagent is a child too, and only when another conversation holds that subagent", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  ws.child(ROOT, A, transcript(user("a"), ended()))
  ws.conversation(A, transcript(user("a"), ended(), user("wake"), ended()))
  ws.conversation(B, transcript(user("another conversation"), say("hi")))
  assert.deepEqual(await collect(ws, A), { ...EMPTY, isChild: true })
  assert.deepEqual(await collect(ws, B), EMPTY, "nobody lists it as a subagent")
  assert.equal((await collect(ws, ROOT)).isChild, undefined)
  assert.deepEqual((await collect(ws, ROOT)).delegatedSessions.map(s => s.id), [A])
})

test("a subagent reusing its parent's id is not a session of its own", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  ws.child(ROOT, ROOT, transcript(user("same id"), ended()))
  const out = await collect(ws, ROOT)
  assert.equal(out.isChild, undefined, "a conversation's own folder is no other conversation's")
  assert.deepEqual(out.delegatedSessions, [])
  assert.equal(out.excluded, 1)
})

test("a folder with too many conversations is not searched forever", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  for (let i = 0; i < 2100; i++) mkdirSync(join(ws.transcripts, uuid(1000 + i)))
  const out = await collect(ws, ROOT)
  assert.equal(out.isChild, undefined)
  assert.equal(out.unavailable, 1)
  assert.deepEqual(out.unavailableReasons, [CHILD_CHECK_INCOMPLETE])
})

// ------------------------------------------------------------------------------------------- only Cursor's own layout

test("a path that is not this conversation's Cursor transcript reads nothing", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  ws.child(ROOT, A, transcript(user("a")))
  const path = ws.pathOf(ROOT)
  const attempt = (transcriptPath, sessionId = ROOT, cwd = CWD) => collectCursorEvidence({ transcriptPath, sessionId, cwd, creation })
  const refused = async (...args) => assert.deepEqual(await attempt(...args), { ...EMPTY, excluded: 1 })

  await refused(path, A)
  await refused(path, "../x")
  await refused(path, "")
  await refused(path, null)
  await refused(path.replace(`${ROOT}.jsonl`, "other.jsonl"))
  await refused(path.replace("agent-transcripts", "transcripts"))
  await refused(path.replace("/projects/", "/data/"))
  await refused(path.replace(`${ROOT}/`, `${ROOT}/../${ROOT}/`))
  await refused(join(ws.transcripts, `${ROOT}.jsonl`), ROOT)
  await refused(path.slice(path.indexOf(".cursor")))
  await refused(`${path}\0`)
  await refused(undefined)
  await refused(42)
  await refused(path, ROOT, "/another/workspace")
  assert.deepEqual(await collectCursorEvidence(), { ...EMPTY, excluded: 1 })
  assert.deepEqual(await attempt(path, ROOT, ""), { ...EMPTY, unavailable: 1, unavailableReasons: [WORKSPACE_UNKNOWN] })
  assert.deepEqual(await attempt(path, ROOT, null), { ...EMPTY, unavailable: 1, unavailableReasons: [WORKSPACE_UNKNOWN] })
  assert.equal((await attempt(path)).delegatedSessions.length, 1, "the same call, in its own layout, is read")
})

test("the workspace folder is Cursor's name for the workspace, letters and digits only, any case on Windows", async () => {
  const lossy = workspace("Users-me-My-App-v2")
  lossy.conversation(ROOT, transcript(user("go")))
  const read = (ws, cwd) => collectCursorEvidence({ transcriptPath: ws.pathOf(ROOT), sessionId: ROOT, cwd, creation })
  assert.deepEqual(await read(lossy, "/Users/me/My App/v2"), EMPTY)
  assert.equal((await read(lossy, "/Users/me/my-app-v2")).excluded, 1, "case counts on a case-sensitive path")
  const win = workspace("c-Users-me-App")
  win.conversation(ROOT, transcript(user("go")))
  assert.deepEqual(await read(win, "C:\\Users\\me\\App"), EMPTY)
  assert.deepEqual(await read(win, "c:/users/me/app"), EMPTY)
  assert.equal((await read(win, "/c/users/me/app")).excluded, 1, "a POSIX path keeps its case")
})

test("a missing transcript is unavailable, a transcript that is none is excluded", async () => {
  const ws = workspace()
  assert.deepEqual(await collect(ws, ROOT), { ...EMPTY, unavailable: 1, unavailableReasons: [TRANSCRIPT_UNREADABLE] })
  ws.conversation(ROOT, "not a transcript\n")
  assert.deepEqual(await collect(ws, ROOT), { ...EMPTY, excluded: 1 })
  ws.conversation(ROOT, "")
  assert.deepEqual(await collect(ws, ROOT), { ...EMPTY, excluded: 1 })
  mkdirSync(join(ws.transcripts, A, `${A}.jsonl`), { recursive: true })
  assert.deepEqual(await collect(ws, A), { ...EMPTY, excluded: 1 }, "a folder is not a file")
})

test("symlinks are never followed: not the transcript, its folder, the subagents folder or a child", async t => {
  const ws = workspace()
  const elsewhere = workspace()
  elsewhere.conversation(A, transcript(user("outside"), say("x", create())))
  elsewhere.child(A, B, transcript(user("outside child"), ended()))

  // the root transcript
  mkdirSync(join(ws.transcripts, ROOT), { recursive: true })
  if (!link(elsewhere.pathOf(A), ws.pathOf(ROOT))) return t.skip("symlinks are not available here")
  assert.deepEqual(await collect(ws, ROOT), { ...EMPTY, excluded: 1 })

  // the conversation's folder
  assert.ok(link(join(elsewhere.transcripts, A), join(ws.transcripts, C)))
  assert.deepEqual(await collect(ws, C), { ...EMPTY, excluded: 1 })

  // its subagents folder
  ws.conversation(D, transcript(user("go")))
  assert.ok(link(elsewhere.subagents(A), join(ws.transcripts, D, "subagents")))
  assert.deepEqual(await collect(ws, D), { ...EMPTY, excluded: 1 })

  // one child
  const real = workspace()
  real.conversation(ROOT, transcript(user("go")))
  real.child(ROOT, A, transcript(user("a"), ended()))
  assert.ok(link(join(elsewhere.subagents(A), `${B}.jsonl`), join(real.subagents(ROOT), `${B}.jsonl`)))
  const out = await collect(real, ROOT)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [A])
  assert.equal(out.excluded, 1)
})

test("only <uuid>.jsonl files that open with a transcript record are children", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  ws.child(ROOT, A, transcript(user("a"), ended()))
  const dir = ws.subagents(ROOT)
  writeFileSync(join(dir, `${UPPER}.jsonl`), transcript(user("upper case")))
  writeFileSync(join(dir, "notes.txt"), transcript(user("not a transcript file")))
  writeFileSync(join(dir, `${B}.json`), transcript(user("wrong extension")))
  writeFileSync(join(dir, "agent-3.jsonl"), transcript(user("not an id")))
  mkdirSync(join(dir, `${C}.jsonl`))
  writeFileSync(join(dir, `${D}.jsonl`), "{ not json\n")
  writeFileSync(join(dir, `${uuid(6)}.jsonl`), "")
  writeFileSync(join(dir, `${uuid(7)}.jsonl`), `${JSON.stringify({ role: "system", message: {} })}\n`)
  writeFileSync(join(dir, `${uuid(8)}.jsonl`), `${JSON.stringify(user("a huge first record").message.content[0].text.padEnd(1024 * 1024 + 1, "x"))}\n`)
  const out = await collect(ws, ROOT)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [A])
  assert.equal(out.excluded, 9)
  assert.equal(out.unavailable, 0)
})

test("links inside a transcript are never followed: no resumed task, path or nested folder adds a session", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(
    user(`see agent-transcripts/${ROOT}/subagents/${B}.jsonl`),
    say("resuming", { type: "tool_use", name: "Task", input: { resume: B, subagent_type: "generalPurpose", prompt: "go on" } }),
  ))
  ws.child(ROOT, A, transcript(user("a"), say(`my parent is ${C}`, { type: "tool_use", name: "Task", input: { resume: D } }), ended()))
  ws.child(B, B, transcript(user("another conversation's child, never named by the root's folder"), ended()))
  mkdirSync(join(ws.subagents(ROOT), A, "subagents"), { recursive: true })
  writeFileSync(join(ws.subagents(ROOT), A, "subagents", `${C}.jsonl`), transcript(user("grandchild")))
  const out = await collect(ws, ROOT)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [A])
  assert.equal(out.excluded, 1, "the nested folder")
})

// ---------------------------------------------------------------------------------------------------------- bounds

test("at most MAX_CHILDREN children, the first by ID, and it says so", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  const ids = Array.from({ length: MAX_CHILDREN + 5 }, (_, i) => uuid(100 + i))
  for (const id of ids) ws.child(ROOT, id, transcript(user("x"), ended()))
  const out = await collect(ws, ROOT)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), ids.slice(0, MAX_CHILDREN))
  assert.equal(out.truncated, true)
  const exact = workspace()
  exact.conversation(ROOT, transcript(user("go")))
  for (const id of ids.slice(0, MAX_CHILDREN)) exact.child(ROOT, id, transcript(user("x")))
  assert.equal((await collect(exact, ROOT)).truncated, false, "exactly the limit is not truncated")
})

test("a folder of junk is only listed so far", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  mkdirSync(ws.subagents(ROOT))
  for (let i = 0; i < 4 * MAX_CHILDREN + 8; i++) writeFileSync(join(ws.subagents(ROOT), `junk-${i}.txt`), "")
  const out = await collect(ws, ROOT)
  assert.equal(out.truncated, true)
  assert.equal(out.excluded, 4 * MAX_CHILDREN)
})

test("a long transcript is read from its start, and says so", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go"), say("opening", create())))
  sparse(ws.pathOf(ROOT), 9 * 1024 * 1024, user("go"))
  ws.child(ROOT, A, transcript(user("a"), ended()))
  const out = await collect(ws, ROOT)
  assert.equal(out.truncated, true)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [A])
})

test("the whole tree reads a bounded number of bytes, and still lists every child", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("go")))
  mkdirSync(ws.subagents(ROOT))
  const ids = Array.from({ length: 40 }, (_, i) => uuid(200 + i))
  for (const id of ids) sparse(join(ws.subagents(ROOT), `${id}.jsonl`), 1_900_000, user("x"), ended())
  const out = await collect(ws, ROOT)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), ids)
  assert.equal(out.truncated, true, "later children were read only in part")
  assert.ok(out.delegatedSessions.every(s => s.outcome === "completed"), "their last record is still read")
})

// ------------------------------------------------------------------------------------------------------ what leaves

test("only identifiers, ISO times, an outcome and counts leave: no title, prompt, command, output or path", async () => {
  const ws = workspace()
  ws.conversation(ROOT, transcript(user("private prompt password=hunter2hunter2"), say("private answer", create("acme/private-repo"))))
  ws.child(ROOT, A, transcript(user("private child prompt"), say("private child answer", shell("echo private output")), ended()))
  const out = await collect(ws, ROOT)
  assert.deepEqual(Object.keys(out).sort(), ["ambiguous", "createdPrs", "delegatedSessions", "excluded", "truncated", "unavailable", "unavailableReasons"])
  assert.deepEqual(Object.keys(out.delegatedSessions[0]).sort(), ["createdAt", "id", "outcome", "parentId", "updatedAt"])
  assert.doesNotMatch(JSON.stringify(out), /private|hunter2|echo|acme|\/work|cursor-|projects|agent-transcripts|\.jsonl/)
  assert.match(out.delegatedSessions[0].createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
})

test("nothing a test does reaches outside its temporary HOME", () => {
  assert.equal(process.env.HOME, TEST_HOME)
  assert.equal(process.env.BONEZ_CREDENTIAL_STORE, "file")
})
