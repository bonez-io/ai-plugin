// Historical replay of local OpenCode sessions: dry run first, bounded and resumable, idempotent, and every kind of
// history it cannot use reported on its own line. The OpenCode CLI is a fake; the server is a local stub.
// Isolated: temporary HOME, file-only credential store, fake OS credential helpers, no real sign-in.
import "./lib/isolated-env.mjs"
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { assertNoCredentialHelperCalls, isolatedChildEnv } from "./lib/isolated-env.mjs"
import { startCapture } from "./lib/capture-fixture.mjs"
import { create, said, fakeCli, shell, sid, subagent, turn, user } from "./lib/opencode-tree.mjs"
import { describeReport, replayOpenCode } from "../opencode/replay.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const NOW = Date.now()
const HOUR = 3_600_000
let capture, store

before(async () => {
  capture = await startCapture()
  const { openCodeReplayStore } = capture.sync
  store = openCodeReplayStore()
})
after(async () => { await capture.close(); assertNoCredentialHelperCalls() })

const infoOf = (id, extra = {}, directory) => ({ id, projectID: "proj_1", location: { directory: directory ?? capture.project },
  time: { created: NOW - 2 * HOUR, updated: NOW - HOUR }, ...extra })
const session = (id, messages, { age = HOUR, directory, info = {} } = {}) =>
  ({ id, updated: NOW - age, directory: directory ?? capture.project, info: infoOf(id, info, directory), messages })

// A realistic project: delegated PRs, plain chats, and every kind of history replay must not use.
function history() {
  const [r1, child, r2, r3, r4, bad, fork, amb, old, running] = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"].map(sid)
  return {
    ids: { r1, child, r2, r3, r4, bad, fork, amb, old, running },
    sessions: [
      session(r1, [user("ship it"), turn(said("delegating"), subagent(child))]),
      session(child, [turn(create(11))], { info: { parentID: r1, outcome: "succeeded" } }),
      session(r2, [user("just a chat"), turn(said("hello"))]),
      session(r3, [user("other org"), turn(create(12, "elsewhere/private"))]),
      session(r4, [user("two receipts, one repo"), turn(create(13), create(14))]),
      session(bad, [user("cannot read me"), turn(said("x"))]),
      session(fork, [user("a fork"), turn(create(15))], { info: { fork: { sessionID: r2 } } }),
      session(amb, [user("maybe"), turn(shell("gh pr create --title t", "https://github.com/acme/app/pull/16\n"))]),
      session(old, [user("long ago"), turn(create(17))], { age: 200 * 24 * HOUR }),
      session(running, [user("still going"), turn(create(18))], { age: 60_000 }),
    ],
  }
}

test("a dry run reads and reports, sends nothing and leaves no checkpoint", async () => {
  const { ids, sessions } = history()
  const cli = fakeCli(sessions, { failExport: new Set([ids.bad]) })
  const before = capture.gateway.calls.complete.length
  const report = await replayOpenCode({ directory: capture.project, now: NOW, exec: cli.exec, store })
  assert.equal(report.mode, "dry-run")
  assert.equal(report.ok, true)
  assert.equal(capture.gateway.calls.complete.length, before, "nothing is uploaded")
  assert.equal(store.read(), null, "and nothing is remembered")
  assert.deepEqual({ listed: report.listed, inWindow: report.inWindow, checked: report.checked }, { listed: 10, inWindow: 9, checked: 8 })
  assert.deepEqual(report.result, { would_send: 2, sent: 0, already_current: 0, no_evidence: 3, upload_failed: 0 })
  assert.deepEqual(report.evidence, { receipts: 3, delegatedSessions: 1, truncatedTrees: 0 })
  assert.deepEqual(report.unavailable, { export_failed: 1 })
  assert.deepEqual(report.excluded, { recently_active: 1, child_session: 1, fork: 1, other_repository: 1 })
  assert.equal(report.ambiguous, 1)
  const text = describeReport(report).join("\n")
  assert.match(text, /dry run: nothing is sent/)
  assert.match(text, /Run again with --apply to send/)
  assert.match(text, /ambiguous:\s+1 PR creations that could not be confirmed \(never sent\)/)
})

test("applying is bounded, resumable and finishes; a second pass adds nothing, with or without the checkpoint", async () => {
  const { ids, sessions } = history()
  const cli = fakeCli(sessions, { failExport: new Set([ids.bad]) })
  const uploads = () => capture.gateway.calls.complete.length
  const start = uploads()

  const first = await replayOpenCode({ directory: capture.project, apply: true, limit: 3, now: NOW, exec: cli.exec, store })
  assert.equal(first.checked, 3)
  assert.equal(first.remaining, 5, "what was not looked at is counted, never dropped")
  assert.match(describeReport(first).join("\n"), /Run again to continue with the 5 remaining/)
  assert.ok(Object.keys(store.read().done).length === 3, "the checkpoint holds what was done")

  const second = await replayOpenCode({ directory: capture.project, apply: true, limit: 3, now: NOW, exec: cli.exec, store })
  assert.equal(second.alreadyChecked, 3)
  assert.equal(second.remaining, 2)
  const third = await replayOpenCode({ directory: capture.project, apply: true, limit: 3, now: NOW, exec: cli.exec, store })
  assert.equal(third.remaining, 1, "sessions never tried come first; the ones that could not be concluded wait their turn")
  assert.equal(uploads() - start, 2, "exactly the sessions with delegation evidence were sent, each once")
  const sent = capture.conversations().slice(-2)
  assert.deepEqual(sent.map(c => c.sessionId).sort(), [ids.r1, ids.r4].sort())
  const delegated = sent.find(c => c.sessionId === ids.r1)
  assert.deepEqual(delegated.createdPrs, [{ pr: "acme/app#11", via: [ids.child] }])
  assert.equal(delegated.delegatedSessions[0].outcome, "completed")
  assert.deepEqual(sent.find(c => c.sessionId === ids.r4).createdPrs, [{ pr: "acme/app#13", via: [] }, { pr: "acme/app#14", via: [] }])

  const reads = cli.exports()
  const again = await replayOpenCode({ directory: capture.project, apply: true, now: NOW, exec: cli.exec, store })
  assert.equal(uploads() - start, 2, "second pass: no duplicate upload")
  assert.equal(again.result.sent, 0)
  assert.equal(again.remaining, 0)
  assert.equal(cli.exports() - reads, 2, "only the two sessions that could not be concluded (an unreadable export, a repository outside the organization) were tried again")
  assert.deepEqual(Object.keys(store.read().done).sort(), [ids.r1, ids.child, ids.r2, ids.r4, ids.fork, ids.amb].sort(), "only conclusive results are remembered")

  const recheck = await replayOpenCode({ directory: capture.project, apply: true, recheck: true, now: NOW, exec: cli.exec, store })
  assert.equal(uploads() - start, 2, "even with the checkpoint ignored, nothing is sent twice")
  assert.equal(recheck.result.already_current, 2)
  assert.equal(recheck.result.sent, 0)
})

const once = (cli, extra = {}) => replayOpenCode({ directory: capture.project, apply: true, now: NOW, exec: cli.exec, store, ...extra })
const remembered = (ids) => ({
  done: Object.keys(store.read()?.done ?? {}).filter(id => ids.includes(id)),
  tried: Object.keys(store.read()?.tried ?? {}).filter(id => ids.includes(id)),
})

test("only a conclusive result is remembered: anything that depends on something that can change is read again", async () => {
  const [unreadable, scoped, partial, unknownOrg] = ["p", "q", "w", "z"].map(sid)
  const elsewhere = join(capture.root, "elsewhere")
  const child = sid("y")
  const tree = (withChild) => [
    session(unreadable, [user("a"), turn(create(51))]),
    session(scoped, [user("b"), turn(create(52))], { directory: elsewhere }),
    session(partial, [user("c"), turn(create(53), subagent(child))]),
    ...(withChild ? [session(child, [turn(create(54))], { info: { parentID: partial, outcome: "succeeded" } })] : []),
    session(unknownOrg, [user("d"), turn(create(55))]),
  ]
  const failing = new Set([unreadable])
  const first = fakeCli(tree(false), { failExport: failing })

  // The folder of one session is outside the capture scope, the export of one fails, one child cannot be read, and the
  // organization's repositories cannot be read for another (a fresh sign-in has no earlier list to fall back on).
  capture.configure({ scope: "repo", repos: [capture.project] }, { token: "token-one" })
  capture.gateway.answers.orgRepos = { status: 500, body: {} }
  const run1 = await once(first)
  assert.deepEqual(run1.excluded, { outside_capture_scope: 1 })
  assert.deepEqual(run1.unavailable, { export_failed: 1, child_unreadable: 1, organization_repositories_unknown: 2 })
  const mine = [unreadable, scoped, partial, unknownOrg, child]
  assert.deepEqual(remembered(mine).done, [], "nothing was concluded, so nothing is remembered as done")
  assert.deepEqual(remembered(mine).tried.sort(), [unreadable, scoped, partial, unknownOrg].sort())

  // Everything that was in the way passes: each is read again and now concluded.
  capture.configure({ scope: "global" }, { token: "token-two" })
  capture.gateway.answers.orgRepos = { body: { repos: ["github.com/acme/app"] } }
  const second = fakeCli(tree(true))
  const before = capture.gateway.calls.complete.length
  const run2 = await once(second)
  assert.equal(run2.unavailable.export_failed, undefined)
  assert.equal(run2.result.sent, 4, "each of the four is sent now that it can be read whole")
  assert.equal(capture.gateway.calls.complete.length - before, 4)
  assert.deepEqual(remembered(mine).done.sort(), [unreadable, scoped, partial, unknownOrg, child].sort(), "now concluded: the child itself is a child session")
  assert.deepEqual(remembered(mine).tried, [], "nothing is left waiting")
  const whole = capture.conversations().findLast(c => c.sessionId === partial)
  assert.deepEqual(whole.createdPrs.map(p => p.pr).sort(), ["acme/app#53", "acme/app#54"])
  assert.deepEqual(whole.delegatedSessions.map(d => d.id), [child])
  // A finished session is not read again.
  const reads = second.exports()
  await once(second)
  assert.equal(second.exports(), reads)
  capture.configure()
})

test("a refused sign-in stops the rest of the batch; another failure does not", async () => {
  const ids = ["a1", "a2", "a3", "a4", "a5"].map(c => `ses_${c.repeat(13)}`)
  const cli = fakeCli(ids.map((id, i) => session(id, [user(`go ${i}`), turn(create(60 + i))])))
  capture.configure()
  const presigns = () => capture.gateway.calls.presign.length

  capture.gateway.answers.presignStatus = 401
  const base = presigns()
  const stopped = await once(cli)
  assert.equal(stopped.stoppedBecause, "sign_in_refused")
  assert.equal(stopped.checked, 1)
  assert.equal(stopped.remaining, 4)
  assert.equal(presigns() - base, 1, "one refusal, and no more requests")
  assert.match(describeReport(stopped).join("\n"), /The sign-in was refused, so the batch stopped with 4 left/)
  assert.deepEqual(remembered(ids).done, [], "the refused session is not concluded")

  // A server error and a refused storage address are not a refused sign-in: the batch goes on.
  for (const fail of [{ presignStatus: 503 }, { presignStatus: 200, putStatus: 403 }]) {
    Object.assign(capture.gateway.answers, fail)
    const before = presigns()
    const run = await once(cli)
    assert.equal(run.stoppedBecause, undefined, JSON.stringify(fail))
    assert.equal(run.result.upload_failed, 5)
    assert.equal(presigns() - before, 5)
  }
  Object.assign(capture.gateway.answers, { presignStatus: 200, putStatus: 200 })
  const finished = await once(cli)
  assert.equal(finished.result.sent, 5, "after the cause passes, all five are sent")
  assert.equal(finished.remaining, 0)
})

test("a refusing server leaves the work to a later run; nothing is lost and nothing is sent twice", async () => {
  const id = sid("r")
  const cli = fakeCli([session(id, [user("go"), turn(create(21))])])
  capture.gateway.answers.presignStatus = 503
  const failed = await replayOpenCode({ directory: capture.project, apply: true, now: NOW, exec: cli.exec, store })
  assert.equal(failed.result.upload_failed, 1)
  assert.equal(failed.result.sent, 0)
  capture.gateway.answers.presignStatus = 200
  const before = capture.gateway.calls.complete.length
  const retried = await replayOpenCode({ directory: capture.project, apply: true, now: NOW, exec: cli.exec, store })
  assert.equal(retried.result.sent, 1)
  assert.equal(capture.gateway.calls.complete.length, before + 1)
})

test("nothing is read when saving is off, and a folder outside the capture scope is never read", async () => {
  const cli = fakeCli([session(sid("s"), [user("hi"), turn(create(31))])])
  capture.configure({ enabled: false }, { session_saving: false })
  const off = await replayOpenCode({ directory: capture.project, apply: true, now: NOW, exec: cli.exec, store })
  assert.equal(off.ok, false)
  assert.equal(off.reason, "capture_off")
  assert.deepEqual(cli.log, [], "the OpenCode CLI was not even asked")

  capture.configure({ scope: "repo", repos: [capture.project] })
  const elsewhere = join(capture.root, "elsewhere")
  const outside = fakeCli([session(sid("t"), [user("hi"), turn(create(32))], { directory: elsewhere }), session(sid("u"), [user("hi"), turn(create(33))])])
  const scoped = await replayOpenCode({ directory: capture.project, now: NOW, exec: outside.exec, store })
  assert.equal(scoped.excluded.outside_capture_scope, 1)
  assert.equal(outside.exports(), 1, "the session outside the scope was not exported")
  assert.equal(scoped.result.would_send, 1)
  capture.configure()
})

test("the command is a dry run by default and prints the report; --apply sends", { skip: process.platform === "win32" && "needs a shell script" }, async () => {
  const id = sid("c")
  const listing = [{ id, title: "t", updated: NOW - HOUR, created: NOW - 2 * HOUR, projectId: "global", directory: capture.project }]
  const exported = { info: infoOf(id), messages: [user("ship"), turn(create(41))] }
  writeFileSync(join(capture.root, "list.json"), JSON.stringify(listing))
  writeFileSync(join(capture.root, "export.json"), JSON.stringify(exported))
  const bin = join(capture.root, "opencode")
  writeFileSync(bin, `#!/bin/sh\nif [ "$2" = "list" ]; then cat "${join(capture.root, "list.json")}"; else cat "${join(capture.root, "export.json")}"; fi\n`)
  chmodSync(bin, 0o755)
  const run = args => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HERE, "..", "opencode", "replay.js"), "--directory", capture.project, ...args], {
      env: isolatedChildEnv({ BONEZ_OPENCODE_BIN: bin, BONEZ_SESSION_SYNC_DATA: capture.data, BONEZ_GATEWAY_URL: capture.gateway.url, BONEZ_CREDENTIALS_FILE: join(capture.data, "credentials.json") }),
    })
    let out = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { out += d })
    child.on("close", code => resolve({ code, out }))
  })
  const before = capture.gateway.calls.complete.length
  const dry = await run([])
  assert.equal(dry.code, 0, dry.out)
  assert.match(dry.out, /dry run: nothing is sent/)
  assert.equal(capture.gateway.calls.complete.length, before)
  const applied = JSON.parse((await run(["--apply", "--json"])).out)
  assert.equal(applied.mode, "apply")
  assert.equal(applied.result.sent, 1)
  assert.equal(capture.gateway.calls.complete.length, before + 1)
  assert.equal((await run(["--bogus"])).code, 2)
  assert.ok(existsSync(join(capture.data, "opencode-replay.json")))
  assert.doesNotMatch(readFileSync(join(capture.data, "opencode-replay.json"), "utf8"), /ship|private|title/, "the checkpoint holds identifiers and result words only")
})
