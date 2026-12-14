// Delegation capture: which delegated sessions and PR creations leave the computer, and which never do.
// Isolated: temporary HOME, file-only credential store, fake OS credential helpers, no real sign-in.
import "./lib/isolated-env.mjs"
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { assertNoCredentialHelperCalls } from "./lib/isolated-env.mjs"
import { startCapture } from "./lib/capture-fixture.mjs"
import { create, said, shell, sid, subagent, tree, turn, user } from "./lib/opencode-tree.mjs"
import { MAX_CHILDREN, MAX_DEPTH, createdPrs, delegation } from "../opencode/delegation.js"

const iso = ms => new Date(ms).toISOString()
const [A, B, C, D, E, F] = ["a", "b", "c", "d", "e", "f"].map(sid)

test("root, child and grandchild are all traversable, with the actual creator kept apart from the root", async () => {
  const t = tree({
    [A]: { messages: [user("go"), turn(create(1), subagent(B), subagent(D, "error"), subagent(E))] },
    [B]: { parent: A, messages: [turn(subagent(C), shell("gh pr view 12 --repo acme/app", "https://github.com/acme/app/pull/12\n"))], updated: 1_800_000_090_000 },
    [C]: { parent: B, messages: [turn(create(2))] },
    [D]: { parent: A, messages: [] },
    [E]: { parent: A, outcome: "failed", messages: [] },
  })
  const out = await delegation(t.root, t.messages, t.readChild)
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#1", via: [] }, { pr: "acme/app#2", via: [B, C] }])
  assert.deepEqual(out.delegatedSessions, [
    { id: B, parentId: A, createdAt: iso(1_800_000_000_000), updatedAt: iso(1_800_000_090_000), outcome: "completed" },
    { id: C, parentId: B, createdAt: iso(1_800_000_000_000), updatedAt: iso(1_800_000_060_000), outcome: "completed" },
    { id: D, parentId: A, createdAt: iso(1_800_000_000_000), updatedAt: iso(1_800_000_060_000), outcome: "failed" },
    { id: E, parentId: A, createdAt: iso(1_800_000_000_000), updatedAt: iso(1_800_000_060_000), outcome: "failed" },
  ], "children without a PR are in the tree; a failed child is failed whether the parent's call or the child itself says so")
  assert.equal(out.truncated, false)
  assert.deepEqual(await createdPrs(t.root, t.messages, t.readChild), out.createdPrs, "the receipts-only entry point is unchanged")
})

test("only the harness's own relationships make a child: forks, other folders, other projects and wrong parents never do", async () => {
  const [fork, elsewhere, other, wrong, gone] = ["1", "2", "3", "4", "5"].map(sid)
  const t = tree({
    [A]: { messages: [turn(subagent(fork), subagent(elsewhere), subagent(other), subagent(wrong), subagent(gone), subagent(B))] },
    [fork]: { parent: A, fork: true, messages: [turn(create(9))] },
    [elsewhere]: { parent: A, directory: "/work/other", messages: [turn(create(8))] },
    [other]: { parent: A, project: "proj_other", messages: [turn(create(7))] },
    [wrong]: { parent: C, messages: [turn(create(6))] },
    [B]: { parent: A, messages: [turn(subagent(wrong), subagent(A))] },
    [C]: { parent: B, messages: [] },
  })
  const out = await delegation(t.root, t.messages, t.readChild)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [B])
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.excluded, 4 + 1, "the four bad claims of the root, and the parent claim B made for a session that is not its child")
  assert.equal(out.unavailable, 1, "a deleted child is unavailable, and never blocks the rest")
})

test("a cycle or a repeated child is walked once", async () => {
  const t = tree({
    [A]: { messages: [turn(subagent(B), subagent(B), subagent(A))] },
    [B]: { parent: A, messages: [turn(subagent(C), create(3))] },
    [C]: { parent: B, messages: [turn(subagent(B), subagent(A))] },
  })
  const out = await delegation(t.root, t.messages, t.readChild)
  assert.deepEqual(out.delegatedSessions.map(s => s.id), [B, C])
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#3", via: [B] }])
  assert.equal(out.truncated, false)
})

test("a repeated receipt counts once but competing creators stay unresolved", async () => {
  const t = tree({
    [A]: { messages: [turn(create(4), subagent(B))] },
    [B]: { parent: A, messages: [turn(create(4), create(5), create(5))] },
  })
  const out = await delegation(t.root, t.messages, t.readChild)
  assert.deepEqual(out.createdPrs, [{ pr: "acme/app#5", via: [B] }])
  assert.equal(out.ambiguous, 1)
})

test("reviews, mentions, failures, dry runs and copied URLs are no creation; unconfirmable creations are only counted", async () => {
  const url = "https://github.com/acme/app/pull/40\n"
  const t = tree({
    [A]: { messages: [
      user(`please look at ${url}`),
      turn(said(`I opened ${url}`),
        shell("gh pr view 40 --repo acme/app", url),
        shell("gh pr review 40 --repo acme/app --approve", url),
        shell("gh pr create --repo acme/app --title x", "", 1),
        shell("gh pr create --repo acme/app --dry-run", url),
        shell("echo https://github.com/acme/app/pull/40", url)),
      turn(
        shell("gh pr create --title x", url),
        shell("gh pr create --repo acme/app --title x", url, 0, { truncated: true }),
        shell("gh pr create --repo acme/app --title x", `${url}${url.replace("40", "41")}`),
        shell("gh pr create --repo acme/app --title x", "https://github.com/other/app/pull/42\n"),
        shell("gh pr create --repo acme/app && echo done", url)),
    ] },
  })
  const out = await delegation(t.root, t.messages, t.readChild)
  assert.deepEqual(out.createdPrs, [])
  assert.equal(out.ambiguous, 5)
  assert.deepEqual(out.delegatedSessions, [])
})

test("the walk is bounded by depth and by size, and says so", async () => {
  const chain = Array.from({ length: 12 }, (_, i) => sid(String.fromCharCode(97 + i)))
  const spec = Object.fromEntries(chain.map((id, i) => [id, { ...(i && { parent: chain[i - 1] }), messages: [turn(...(chain[i + 1] ? [subagent(chain[i + 1])] : []), create(100 + i))] }]))
  const deep = tree(spec)
  const out = await delegation(deep.root, deep.messages, deep.readChild)
  assert.equal(out.delegatedSessions.length, MAX_DEPTH)
  assert.equal(out.truncated, true)
  assert.ok(out.createdPrs.every(p => p.via.length <= MAX_DEPTH))

  const many = Array.from({ length: MAX_CHILDREN + 5 }, (_, i) => `ses_${String(i).padStart(26, "0")}`)
  const wide = tree({
    [A]: { messages: [turn(...many.map(id => subagent(id)))] },
    ...Object.fromEntries(many.map(id => [id, { parent: A, messages: [] }])),
  })
  const flat = await delegation(wide.root, wide.messages, wide.readChild)
  assert.equal(flat.delegatedSessions.length, MAX_CHILDREN)
  assert.equal(flat.truncated, true)
  assert.ok(wide.reads.length <= 2 * MAX_CHILDREN, "reads stay bounded")

  const small = tree({ [A]: { messages: [turn(subagent(B))] }, [B]: { parent: A, messages: [] } })
  assert.equal((await delegation(small.root, small.messages, small.readChild)).truncated, false)
})

test("only identifiers, ISO times and an outcome leave: no title, folder, command, prompt or output", async () => {
  const t = tree({
    [A]: { messages: [user("private prompt"), turn(subagent(B), create(1))], title: "private root title" },
    [B]: { parent: A, title: "private child title", messages: [turn(shell("gh pr create --repo acme/app --title 'private title'", "private tool output\nhttps://github.com/acme/app/pull/2\n"))] },
  })
  const out = await delegation(t.root, t.messages, t.readChild)
  assert.equal(out.createdPrs.length, 2)
  const text = JSON.stringify({ createdPrs: out.createdPrs, delegatedSessions: out.delegatedSessions })
  assert.doesNotMatch(text, /private|\/work\/app|proj_1/)
  for (const node of out.delegatedSessions) assert.ok(Object.keys(node).every(k => ["id", "parentId", "createdAt", "updatedAt", "outcome"].includes(k)))
})

test("an unchanged child is not read again", async () => {
  const t = tree({ [A]: { messages: [turn(subagent(B))] }, [B]: { parent: A, messages: [turn(create(1))] } })
  let reads = 0
  const readChild = async id => { const c = await t.readChild(id); return { ...c, readMessages: async () => { reads++; return c.readMessages() } } }
  const cache = new Map()
  await delegation(t.root, t.messages, readChild, cache)
  await delegation(t.root, t.messages, readChild, cache)
  assert.equal(reads, 1)
})

// ----------------------------------------------------------------------------------- what is uploaded

let capture
before(async () => { capture = await startCapture() })
after(async () => { await capture.close(); assertNoCredentialHelperCalls() })

test("the uploaded conversation carries the tree beside the receipts, and nothing about the children's content", async () => {
  const t = tree({
    [A]: { directory: capture.project, messages: [user("do it, password=hunter2hunter2"), turn(said("done"), subagent(B), create(1))] },
    [B]: { directory: capture.project, parent: A, title: "private child title", messages: [turn(said("child transcript text"), create(2))] },
  }, { directory: capture.project })
  const { sync } = capture
  const before = capture.gateway.calls.complete.length
  const records = [...t.messages]
  assert.equal(await sync.captureOpenCode(t.root, () => records, r => delegation(t.root, r, t.readChild)), true)
  assert.equal(capture.gateway.calls.complete.length, before + 1)
  assert.equal(capture.gateway.calls.presign.at(-1).body.agent, "opencode")
  const conversation = capture.conversations().at(-1)
  assert.deepEqual(conversation.createdPrs, [{ pr: "acme/app#1", via: [] }, { pr: "acme/app#2", via: [B] }])
  assert.deepEqual(conversation.delegatedSessions, [{ id: B, parentId: A, createdAt: iso(1_800_000_000_000), updatedAt: iso(1_800_000_060_000), outcome: "completed" }])
  assert.equal(conversation.delegationTruncated, false)
  assert.deepEqual(conversation.messages.map(m => m.role), ["user", "assistant"], "the child is no turn of the conversation")
  const raw = JSON.stringify(capture.uploads().at(-1))
  assert.doesNotMatch(raw, /hunter2|child transcript text|private child title/)
  assert.match(raw, /password=\*\*\*\*/)
  // Unchanged: nothing is sent twice. A child finishing later changes the tree, which is sent once.
  await sync.captureOpenCode(t.root, () => records, r => delegation(t.root, r, t.readChild))
  assert.equal(capture.gateway.calls.complete.length, before + 1)
  const later = tree({ [A]: { directory: capture.project, messages: t.messages }, [B]: { directory: capture.project, parent: A, outcome: "failed", messages: [] } }, { directory: capture.project })
  await sync.captureOpenCode(t.root, () => records, r => delegation(t.root, r, later.readChild))
  assert.equal(capture.gateway.calls.complete.length, before + 2)
  assert.equal(capture.conversations().at(-1).delegatedSessions[0].outcome, "failed")
})

test("a session with no delegation sends exactly what it sent before these fields existed", async () => {
  const t = tree({ [sid("g")]: { directory: capture.project, messages: [user("hello"), turn(said("hi"))] } }, { directory: capture.project })
  await capture.sync.captureOpenCode(t.root, () => t.messages, r => delegation(t.root, r, t.readChild))
  const sent = capture.conversations().at(-1)
  assert.equal(sent.sessionId, t.root.id)
  for (const key of ["createdPrs", "delegatedSessions", "delegationTruncated"]) assert.ok(!(key in sent), key)
  // A receipts-only reader (the previous contract) still works.
  const legacy = tree({ [F]: { directory: capture.project, messages: [user("hello again"), turn(create(3))] } }, { directory: capture.project })
  await capture.sync.captureOpenCode(legacy.root, () => legacy.messages, () => [{ pr: "acme/app#3", via: [] }])
  assert.deepEqual(capture.conversations().at(-1).createdPrs, [{ pr: "acme/app#3", via: [] }])
})

test("a PR in a repository outside the organization is not sent, a truncated tree says so", async () => {
  const t = tree({ [E]: { directory: capture.project, messages: [user("go"), turn(create(5, "elsewhere/private"), create(6))] } }, { directory: capture.project })
  await capture.sync.captureOpenCode(t.root, () => t.messages, async r => ({ ...(await delegation(t.root, r, t.readChild)), truncated: true }))
  const sent = capture.conversations().at(-1)
  assert.deepEqual(sent.createdPrs, [{ pr: "acme/app#6", via: [] }])
  assert.equal(sent.delegationTruncated, true)
})

test("children and forks are never uploaded as sessions of their own", async () => {
  const before = capture.gateway.calls.complete.length
  const notRead = () => assert.fail("not read")
  await capture.sync.captureOpenCode({ id: B, parentID: A, location: { directory: capture.project } }, notRead)
  await capture.sync.captureOpenCode({ id: B, fork: { sessionID: A }, location: { directory: capture.project } }, notRead)
  assert.equal(capture.gateway.calls.complete.length, before)
})
