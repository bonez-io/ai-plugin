// Capture health: four causes told apart, one alert per incident, one recovery, no alert for silence, telemetry only
// when allowed. Synthetic errors and a fake clock throughout.
// Isolated: temporary HOME, file-only credential store, fake OS credential helpers, no real sign-in.
import "./lib/isolated-env.mjs"
import { test, before, after, describe } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { assertNoCredentialHelperCalls, isolatedChildEnv } from "./lib/isolated-env.mjs"
import { startCapture } from "./lib/capture-fixture.mjs"
import { said, sid, user, turn } from "./lib/opencode-tree.mjs"
import { RECONNECT } from "../bin/lib/credential.mjs"
import {
  CHECK_EVERY_MS, GIVE_UP_MS, INGEST_DELAY_MS, PENDING_LIMIT, bindScope, describeIncidents, dueForCheck, failureKind, noteAccepted, noteAttempt, noteImports, noticeText, pendingIds, takeOutbox,
} from "../bin/lib/health.mjs"
import { countFor, healthCountFor } from "../bin/lib/telemetry.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const MIN = 60_000
const id = n => n.toString(16).padStart(32, "0")
const kinds = notices => notices.map(n => `${n.kind}:${n.state}`)

describe("the incident rules, with a fake clock", () => {
  test("four causes are told apart", () => {
    assert.equal(failureKind({ status: 401 }), "refresh_rejected")
    assert.equal(failureKind({ status: 403 }), "refresh_rejected")
    assert.equal(failureKind({ message: RECONNECT }), "refresh_rejected")
    // The same status from the presigned storage upload is the storage service refusing one upload address.
    for (const status of [401, 403]) {
      assert.equal(failureKind({ status, step: "upload" }), "upload_transient", `storage ${status}`)
      for (const step of ["token refresh", "presign", "complete"]) assert.equal(failureKind({ status, step }), "refresh_rejected", `${step} ${status}`)
    }
    assert.equal(failureKind({ step: "upload", message: RECONNECT }), "refresh_rejected")
    for (const cause of [{ status: 500 }, { status: 503 }, { status: 429 }, { message: "fetch failed" }, { message: "token service returned HTTP 502" }, {}]) {
      assert.equal(failureKind(cause), "upload_transient", JSON.stringify(cause))
    }
  })

  test("transient failures alert once, on the third in a row, and recover once", () => {
    let health = {}, now = 1_000_000
    const seen = []
    const step = attempt => { const r = noteAttempt(health, attempt, now += MIN); health = r.health; seen.push(...kinds(r.notices)) }
    step({ ok: false, kind: "upload_transient" })
    step({ ok: false, kind: "upload_transient" })
    assert.deepEqual(seen, [], "two failures are not an incident")
    step({ ok: false, kind: "upload_transient" })
    for (let i = 0; i < 20; i++) step({ ok: false, kind: "upload_transient" })
    assert.deepEqual(seen, ["upload_transient:opened"], "twenty more failures, still one alert")
    assert.equal(health.incidents.upload_transient.count, 23)
    step({ ok: true })
    step({ ok: true })
    assert.deepEqual(seen, ["upload_transient:opened", "upload_transient:recovered"])
    assert.deepEqual(health.incidents, {})
  })

  test("a failure that passes by itself never alerts, and a success resets the count", () => {
    let health = {}
    for (const ok of [false, false, true, false, false, true, false]) health = noteAttempt(health, ok ? { ok } : { ok, kind: "upload_transient" }, 5).health
    assert.deepEqual(health.incidents, {})
    assert.deepEqual(health.outbox, [])
  })

  test("a refused sign-in alerts at the first failure, once, and recovers on the next success", () => {
    const first = noteAttempt({}, { ok: false, status: 401 }, 10)
    assert.deepEqual(kinds(first.notices), ["refresh_rejected:opened"])
    const shown = takeOutbox(first.health)
    assert.deepEqual(kinds(shown.notices), ["refresh_rejected:opened"])
    let health = noteAttempt(shown.health, { ok: false, status: 403 }, 20).health
    health = noteAttempt(health, { ok: false, message: RECONNECT }, 30).health
    assert.deepEqual(takeOutbox(health).notices, [], "repeated refusals are the same incident, told once")
    const ok = noteAttempt(health, { ok: true }, 40)
    assert.deepEqual(kinds(ok.notices), ["refresh_rejected:recovered"])
    assert.deepEqual(kinds(takeOutbox(ok.health).notices), ["refresh_rejected:recovered"])
  })

  test("an alert nobody saw is cancelled by the recovery: neither is shown", () => {
    let health = noteAttempt({}, { ok: false, status: 401 }, 10).health
    assert.equal(health.outbox.length, 1)
    const ok = noteAttempt(health, { ok: true }, 20)
    assert.deepEqual(kinds(ok.notices), ["refresh_rejected:recovered"], "the change of state is still counted")
    assert.deepEqual(ok.health.outbox, [], "but nothing is left to show")
    // A shown alert is followed by a shown recovery, each exactly once.
    health = noteAttempt({}, { ok: false, status: 401 }, 10).health
    const taken = takeOutbox(health)
    assert.equal(taken.notices.length, 1)
    assert.deepEqual(takeOutbox(taken.health).notices, [])
    const recovered = noteAttempt(taken.health, { ok: true }, 30)
    assert.deepEqual(kinds(takeOutbox(recovered.health).notices), ["refresh_rejected:recovered"])
  })

  test("a failure with no cause of its own (a settings problem) leaves the incidents alone", () => {
    const r = noteAttempt({}, { ok: false }, 10)
    assert.deepEqual(r.health.incidents, {})
    assert.deepEqual(r.notices, [])
  })

  test("accepted but not read: delayed after half an hour of processing, once, and recovered when read", () => {
    const t0 = 5_000_000
    let health = noteAccepted({}, id(1), t0)
    assert.equal(dueForCheck(health, t0), true, "an upload nobody has asked about yet is due")
    health = noteImports(health, [], t0 + MIN).health
    assert.equal(dueForCheck(health, t0 + MIN + CHECK_EVERY_MS - 1), false, "not asked more than every few minutes")
    assert.equal(dueForCheck(health, t0 + MIN + CHECK_EVERY_MS), true)
    assert.equal(dueForCheck({ ...health, pending: [] }, t0 + 10 ** 9), false, "nothing waiting, nothing to ask")
    const ask = (now, state) => { const r = noteImports(health, [{ upload_id: id(1), state }], now); health = r.health; return kinds(r.notices) }
    assert.deepEqual(ask(t0 + 10 * MIN, "processing"), [], "slow is not delayed yet")
    assert.deepEqual(ask(t0 + INGEST_DELAY_MS + MIN, "processing"), ["ingestion_delayed:opened"])
    assert.deepEqual(ask(t0 + 40 * MIN, "processing"), [], "asking again does not alert again")
    assert.deepEqual(ask(t0 + 50 * MIN, "processed"), ["ingestion_delayed:recovered"])
    assert.deepEqual(health.pending, [])
    assert.deepEqual(health.incidents, {})
  })

  test("a failed import is its own incident and ends with a later successful one", () => {
    let health = noteAccepted(noteAccepted({}, id(1), 100), id(2), 200)
    let r = noteImports(health, [{ upload_id: id(1), state: "failed" }, { upload_id: id(2), state: "processing" }], 300)
    assert.deepEqual(kinds(r.notices), ["import_failed:opened"])
    r = noteImports(r.health, [{ upload_id: id(2), state: "failed" }], 400)
    assert.deepEqual(r.notices, [], "a second failed import is the same incident")
    health = noteAccepted(r.health, id(3), 500)
    r = noteImports(health, [{ upload_id: id(3), state: "partial" }], 600)
    assert.deepEqual(kinds(r.notices), ["import_failed:recovered"], "a partly read import is read")
  })

  test("silence is never a failure: no attempts, no answer, an unsupported server, a very old upload", () => {
    assert.deepEqual(describeIncidents({}), [])
    assert.equal(dueForCheck({}, 10 ** 15), false, "nothing to ask about")
    const t0 = 1_000
    let health = noteAccepted({}, id(1), t0)
    // The server does not know the upload, or does not answer: no incident, however long.
    for (const rows of [[], [{ upload_id: "other", state: "failed" }], null, "not a list", [null, 3]]) {
      const r = noteImports(health, rows, t0 + 10 * MIN)
      assert.deepEqual(r.notices, [])
      assert.deepEqual(r.health.incidents, {})
      health = r.health
    }
    const gone = noteImports(health, [], t0 + GIVE_UP_MS + 1)
    assert.deepEqual(gone.health.pending, [], "an upload nobody can confirm is let go quietly")
    assert.deepEqual(gone.notices, [])
  })

  test("only this computer's own well-formed upload ids are kept and ever asked about, at most 20", () => {
    let health = {}
    for (const bad of ["up-1", "", "ABCDEF0123456789ABCDEF0123456789", id(1).slice(1), `${id(1)}0`, `${id(1)}\n`, 5, null, {}]) health = noteAccepted(health, bad, 1)
    assert.deepEqual(health.pending, [])
    for (let n = 1; n <= 30; n++) health = noteAccepted(health, id(n), n)
    assert.equal(health.pending.length, PENDING_LIMIT)
    assert.deepEqual(pendingIds(health), Array.from({ length: 20 }, (_, i) => id(11 + i)), "the newest twenty")
    assert.ok(pendingIds(health).every(x => /^[0-9a-f]{32}$/.test(x)))
    assert.deepEqual(pendingIds({ pending: [{ id: "up-1" }, { id: id(2) }] }), [id(2)])
  })

  test("health belongs to one sign-in: another account starts clean and inherits no id, incident or notice", () => {
    let health = bindScope({}, "account-a")
    health = noteAccepted(health, id(1), 10)
    health = noteAttempt(health, { ok: false, status: 401 }, 20).health
    assert.equal(health.scope, "account-a")
    assert.deepEqual(Object.keys(health.incidents), ["refresh_rejected"])
    assert.equal(health.outbox.length, 1)
    assert.equal(bindScope(health, "account-a"), health, "the same sign-in keeps its record")
    health.attempts = [{ at: 1, ok: true }]
    const other = bindScope(health, "account-b")
    assert.equal(other.scope, "account-b")
    assert.deepEqual(pendingIds(other), [], "account A's upload ids are never asked about for account B")
    assert.deepEqual(other.incidents ?? {}, {})
    assert.deepEqual(other.outbox ?? [], [])
    assert.deepEqual(takeOutbox(other).notices, [])
    assert.deepEqual(noteAttempt(other, { ok: true }, 30).notices, [], "B's success does not recover A's incident")
    assert.deepEqual(other.attempts, health.attempts)
    assert.equal(bindScope({ pending: [{ id: id(1), at: 1 }] }, "account-a").pending, undefined, "a record from before scopes is not trusted")
  })

  test("every notice has a text, and the counts hold nothing but the kind and the state", () => {
    for (const kind of ["refresh_rejected", "upload_transient", "ingestion_delayed", "import_failed"]) {
      for (const state of ["opened", "recovered"]) assert.ok(noticeText({ kind, state }), `${kind} ${state}`)
      assert.deepEqual(healthCountFor({ harness: "opencode", version: "0.15.4", kind, state: "opened" }),
        { event: "capture_health", harness: "opencode", version: "0.15.4", kind, state: "opened" })
    }
    assert.equal(healthCountFor({ harness: "opencode", kind: "other", state: "opened" }), undefined)
    assert.equal(healthCountFor({ harness: "grok", kind: "import_failed", state: "opened" }), undefined)
    assert.equal(countFor({ harness: "opencode", hook: "capture_health" }), undefined)
  })
})

describe("through real uploads against a stub server", () => {
  let capture, session
  const folder = () => capture.project
  const conversation = (n) => [user(`message ${n}`), turn(said(`reply ${n}`))]
  let n = 0
  const upload = () => capture.sync.captureOpenCode(session(), () => conversation(++n))

  before(async () => {
    capture = await startCapture()
    session = () => ({ id: sid("h"), location: { directory: folder() } })
  })
  after(async () => { await capture.close(); assertNoCredentialHelperCalls() })

  const notices = () => capture.sync.takeHealthNotices().map(x => `${x.kind}:${x.state}`)
  const incidents = () => Object.keys(capture.health().incidents ?? {})

  test("three failed uploads in a row alert once; more do not; the next success recovers", async () => {
    capture.gateway.answers.presignStatus = 503
    await upload(); await upload()
    assert.deepEqual(notices(), [])
    await upload()
    assert.deepEqual(incidents(), ["upload_transient"])
    for (let i = 0; i < 5; i++) await upload()
    assert.deepEqual(notices(), ["upload_transient:opened"], "one alert however long it lasts")
    assert.deepEqual(notices(), [], "and shown once")
    capture.gateway.answers.presignStatus = 200
    assert.equal(await upload(), true)
    assert.deepEqual(notices(), ["upload_transient:recovered"])
    assert.deepEqual(incidents(), [])
    assert.equal(await upload(), true)
    assert.deepEqual(notices(), [], "nothing more to say once it works")
  })

  test("a refused presigned storage upload (401 or 403) is a transient upload error, never a refused sign-in", async () => {
    for (const status of [403, 401]) {
      capture.gateway.answers.putStatus = status
      await upload(); await upload()
      assert.deepEqual(notices(), [], "two refusals are not an incident")
      assert.deepEqual(incidents(), [])
      await upload()
      assert.deepEqual(incidents(), ["upload_transient"], `${status} from storage`)
      assert.deepEqual(notices(), ["upload_transient:opened"], "told as an upload problem, once")
      assert.match(JSON.stringify(capture.health().attempts.at(-1)), /the upload address was refused/)
      capture.gateway.answers.putStatus = 200
      assert.equal(await upload(), true)
      assert.deepEqual(notices(), ["upload_transient:recovered"])
    }
    // The gateway's own refusal (presign) is still a refused sign-in at once.
    capture.gateway.answers.completeStatus = 403
    await upload()
    assert.deepEqual(incidents(), ["refresh_rejected"], "complete 403 is the gateway refusing the sign-in")
    capture.gateway.answers.completeStatus = 200
    await upload()
    notices()
  })

  test("a refused sign-in is told at the first refusal and is its own cause", async () => {
    capture.gateway.answers.presignStatus = 401
    await upload()
    assert.deepEqual(notices(), ["refresh_rejected:opened"])
    await upload()
    assert.deepEqual(notices(), [])
    assert.deepEqual(incidents(), ["refresh_rejected"])
    capture.gateway.answers.presignStatus = 200
    await upload()
    assert.deepEqual(notices(), ["refresh_rejected:recovered"])
  })

  test("an accepted upload is followed up: delayed, then failed, then read, each told once (fake clock)", async () => {
    const { checkIngestion, openCodeCaptureConfig } = capture.sync
    const cfg = () => openCodeCaptureConfig(folder())
    notices()
    capture.gateway.answers.imports = { body: [] }
    await upload()
    const accepted = capture.health().pending.at(-1)
    const id = accepted.id
    const clock = accepted.at
    const ask = async (minutes, state, extra = {}) => {
      capture.gateway.answers.imports = { body: [{ upload_id: id, state, ...extra }] }
      // The fake clock: the answer is read as if `minutes` had passed since the upload was accepted.
      await checkIngestion(cfg(), capture.gateway.url, { now: clock + minutes * MIN })
      return notices()
    }
    const calls = () => capture.gateway.calls.imports.length
    const before = calls()
    assert.deepEqual(await ask(1, "processing"), [], "asked too soon: not even a request")
    assert.equal(calls(), before)
    assert.deepEqual(await ask(10, "processing"), [], "slow is not delayed")
    assert.deepEqual(await ask(45, "processing"), ["ingestion_delayed:opened"])
    assert.deepEqual(await ask(60, "processing"), [], "asking again does not alert again")
    assert.deepEqual(await ask(70, "failed", { problem: "Bonez received this session but could not read it." }), ["import_failed:opened"])
    assert.deepEqual(incidents().sort(), ["import_failed"], "the delay ended as a failure, not as a recovery")
    // A later upload that is read ends the failure.
    capture.gateway.answers.imports = { body: [] }
    await upload()
    const next = capture.health().pending.at(-1)
    capture.gateway.answers.imports = { body: [{ upload_id: next.id, state: "processed" }] }
    await checkIngestion(cfg(), capture.gateway.url, { now: next.at + 100 * MIN })
    assert.deepEqual(notices(), ["import_failed:recovered"])
    assert.deepEqual(incidents(), [])
  })

  test("`status` names an open incident and says when there is none", async () => {
    const status = () => new Promise((resolve) => {
      const child = spawn(process.execPath, [join(HERE, "..", "bin", "bonez-session-sync.mjs"), "status"], {
        env: isolatedChildEnv({ BONEZ_SESSION_SYNC_DATA: capture.data, BONEZ_GATEWAY_URL: capture.gateway.url, BONEZ_CREDENTIALS_FILE: join(capture.data, "credentials.json") }),
        cwd: capture.project,
      })
      let out = ""
      child.stdout.on("data", d => { out += d })
      child.stderr.on("data", d => { out += d })
      child.on("close", () => resolve(out))
    })
    assert.match(await status(), /capture health: no open incident/)
    capture.gateway.answers.presignStatus = 503
    for (let i = 0; i < 3; i++) await upload()
    const open = await status()
    assert.match(open, /capture health:\n\s+- upload transient since .* \(3 attempts\)/)
    capture.gateway.answers.presignStatus = 200
    await upload()
    assert.match(await status(), /capture health: no open incident/)
    notices()
  })

  test("a server that refuses or does not know the status route changes nothing", async () => {
    const { checkIngestion, openCodeCaptureConfig } = capture.sync
    for (const answer of [null, { status: 403 }, { status: 404 }, { status: 500 }]) {
      capture.gateway.answers.imports = null
      await upload()
      capture.gateway.answers.imports = answer
      const at = Date.now() + 10 * 3600_000
      await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { now: at })
      assert.deepEqual(notices(), [])
      assert.deepEqual(incidents(), [])
    }
  })

  test("a quiet week is not a failure: nothing to ask, nothing to say", async () => {
    capture.gateway.answers.imports = { body: [] }
    const { checkIngestion, openCodeCaptureConfig } = capture.sync
    // Let every earlier accepted upload settle.
    const rows = capture.health().pending.map(p => ({ upload_id: p.id, state: "processed" }))
    capture.gateway.answers.imports = { body: rows }
    await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { now: Date.now() + 3600_000 })
    notices()
    const asked = capture.gateway.calls.imports.length
    await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { now: Date.now() + 7 * 24 * 3600_000 })
    assert.equal(capture.gateway.calls.imports.length, asked, "no request when nothing is waiting")
    assert.deepEqual(notices(), [])
    assert.deepEqual(incidents(), [])
  })

  test("the follow-up is one POST of this computer's own pending ids, at most 20, and never reads the history", async () => {
    capture.configure()
    capture.gateway.answers.imports = { body: ids => ids.map(upload_id => ({ upload_id, state: "processing" })) }
    capture.gateway.calls.imports.length = 0
    const { checkIngestion, openCodeCaptureConfig } = capture.sync
    for (let i = 0; i < 25; i++) await upload()
    await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { now: Date.now() + 3600_000 })
    const accepted = new Set(capture.gateway.calls.complete.map(c => c.uploadId))
    const calls = capture.gateway.calls.imports
    assert.ok(calls.length >= 1)
    for (const call of calls) {
      assert.equal(call.valid, true, "the stub refuses anything but { upload_ids } of at most 20 ids of 32 lowercase hex")
      assert.ok(call.ids.length <= 20)
      assert.ok(call.ids.every(x => accepted.has(x)), "only ids this computer was given")
      assert.equal(call.headers.authorization, "Bearer computer-token")
      assert.equal(call.headers["content-type"], "application/json")
    }
    assert.equal(capture.health().pending.length, 20)
    assert.deepEqual(capture.gateway.calls.forbidden, [], "the whole history is never requested")
    notices()
  })

  test("health is per sign-in: another account's ids, incidents and notices never cross over", async () => {
    const { checkIngestion, openCodeCaptureConfig, healthScope, takeHealthNotices } = capture.sync
    capture.configure()
    takeHealthNotices()
    capture.gateway.answers.imports = { body: [] }
    await upload()
    const idsA = capture.health().pending.map(p => p.id)
    assert.ok(idsA.length >= 1)
    capture.gateway.answers.presignStatus = 401
    await upload()
    capture.gateway.answers.presignStatus = 200
    assert.deepEqual(incidents(), ["refresh_rejected"], "an incident of account A, not yet shown")
    const scopeA = healthScope()

    // Another organization and account sign in on this computer.
    capture.configure({}, { org: "org_2", token: "other-token" })
    assert.notEqual(healthScope(), scopeA)
    assert.deepEqual(takeHealthNotices(), [], "A's unshown alert is not shown to B")
    const first = capture.gateway.calls.imports.length
    await upload()
    const idsB = capture.health().pending.map(p => p.id)
    assert.deepEqual(incidents(), [], "B's record holds none of A's incidents")
    assert.equal(capture.health().scope, healthScope())
    assert.equal(idsB.length, 1, "only B's own upload is waiting")
    assert.ok(!idsB.some(x => idsA.includes(x)))
    await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { now: Date.now() + 3600_000 })
    const asked = capture.gateway.calls.imports.slice(first)
    assert.ok(asked.length >= 1)
    for (const call of asked) {
      assert.equal(call.headers.authorization, "Bearer other-token", "asked with B's own sign-in")
      assert.ok(call.ids.every(x => idsB.includes(x)) && !call.ids.some(x => idsA.includes(x)), "never an id of another sign-in")
    }
    assert.deepEqual(takeHealthNotices(), [], "B's success does not recover, or alert about, A's incident")

    // Back to A: what was recorded for A before is gone, so none of its ids is sent now either.
    capture.configure()
    const second = capture.gateway.calls.imports.length
    await upload()
    await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { now: Date.now() + 7200_000 })
    for (const call of capture.gateway.calls.imports.slice(second)) {
      assert.equal(call.headers.authorization, "Bearer computer-token")
      assert.ok(!call.ids.some(x => idsA.includes(x) || idsB.includes(x)))
    }
    assert.deepEqual(capture.gateway.calls.forbidden, [])
    takeHealthNotices()
  })

  test("looking at the follow-up never refreshes the sign-in: no request, no rotation, nothing written", async () => {
    const { checkIngestion, openCodeCaptureConfig } = capture.sync
    const file = join(capture.data, "credentials.json")
    const fixed = { sign_in_id: "fixed-sign-in" }
    capture.configure({}, fixed)
    capture.gateway.answers.imports = { body: [] }
    await upload()
    assert.ok(capture.health().pending.length >= 1)
    const asked = () => capture.gateway.calls.imports.length
    const later = Date.now() + 3600_000

    // The access token has run out and only a refresh would renew it.
    capture.configure({}, { ...fixed, refresh_token: "refresh-one", expires_at: new Date(Date.now() - 3600_000).toISOString() })
    const bytes = readFileSync(file, "utf8")
    const before = asked()
    capture.gateway.calls.discovery.length = 0
    await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { refresh: false, now: later })
    assert.equal(asked(), before, "no request with a token that has run out")
    assert.deepEqual(capture.gateway.calls.discovery, [], "and no attempt to refresh it")
    assert.equal(readFileSync(file, "utf8"), bytes, "the credential file is untouched")

    // A token that is still good is used as it is, with no refresh either.
    capture.configure({}, { ...fixed, refresh_token: "refresh-one", expires_at: new Date(Date.now() + 3 * 3600_000).toISOString() })
    await checkIngestion(openCodeCaptureConfig(folder()), capture.gateway.url, { refresh: false, now: later })
    assert.equal(asked(), before + 1)
    assert.equal(capture.gateway.calls.imports.at(-1).headers.authorization, "Bearer computer-token")
    assert.deepEqual(capture.gateway.calls.discovery, [])

    // A sign-in marked for reconnecting sends nothing.
    capture.configure({}, { ...fixed, refresh_token: "refresh-one", expires_at: new Date(Date.now() + 3 * 3600_000).toISOString(), reconnect_required: true })
    await checkIngestion(openCodeCaptureConfig(folder()) ?? { enabled: true }, capture.gateway.url, { refresh: false, now: later + 3600_000 })
    assert.equal(asked(), before + 1)
    capture.configure()
    notices()
  })

  test("telemetry follows its settings: counts only when on, never per attempt, never content", async () => {
    const wait = async (count) => { for (let i = 0; i < 100 && capture.gateway.calls.telemetry.length < count; i++) await new Promise(r => setTimeout(r, 50)) }
    const failures = async () => { capture.gateway.answers.presignStatus = 503; for (let i = 0; i < 4; i++) await upload(); capture.gateway.answers.presignStatus = 200; await upload() }
    capture.gateway.calls.telemetry.length = 0
    // Off by the environment, then off in the credential: nothing is sent.
    process.env.BONEZ_TELEMETRY = "0"
    await failures()
    capture.configure({}, { telemetry: false })
    process.env.BONEZ_TELEMETRY = "1"
    await failures()
    await new Promise(r => setTimeout(r, 300))
    assert.deepEqual(capture.gateway.calls.telemetry, [], "both switches are respected")
    // On: one count when the incident opens and one when it ends, and nothing else.
    capture.configure()
    delete process.env.BONEZ_TELEMETRY
    await failures()
    await wait(2)
    assert.deepEqual(capture.gateway.calls.telemetry.map(c => `${c.kind}:${c.state}`).sort(), ["upload_transient:opened", "upload_transient:recovered"])
    for (const count of capture.gateway.calls.telemetry) {
      assert.deepEqual(Object.keys(count).sort(), ["event", "harness", "kind", "state", "version"])
      assert.equal(count.event, "capture_health")
      assert.equal(count.harness, "opencode")
    }
    process.env.BONEZ_TELEMETRY = "0"
    notices()
  })

  test("the OpenCode context tells the user once per incident, and not twice when it is already paused", async () => {
    const { registerOnboarding } = await import("../opencode/onboarding.js")
    const hooks = []
    const ctx = { location: { directory: folder() }, mcp: { list: async () => ({ data: [] }) }, session: { hook: async (_name, fn) => { hooks.push(fn) } } }
    let paused = false
    await registerOnboarding(ctx, () => paused, capture.sync.takeHealthNotices)
    const context = async id => { const system = []; await hooks[0]({ sessionID: id, system }); return system.map(p => p.text) }
    capture.gateway.answers.presignStatus = 401
    await upload()
    const first = await context("ses_one")
    assert.equal(first.length, 1)
    assert.match(first[0], /sign-in expired or was refused/)
    assert.deepEqual(await context("ses_two"), [], "another session does not hear it again")
    capture.gateway.answers.presignStatus = 200
    await upload()
    assert.match((await context("ses_three")).join("\n"), /working again/)
    assert.deepEqual(await context("ses_three"), [])
    // Paused (a refused sign-in is already explained by the pause line): one line, not two.
    capture.gateway.answers.presignStatus = 401
    await upload()
    paused = true
    const both = await context("ses_four")
    assert.equal(both.length, 1)
    assert.match(both[0], /\/bonez-setup login/)
    capture.gateway.answers.presignStatus = 200
    await upload()
    notices()
  })

  test("a delegated session never takes a notice meant for the person; it stays for the next main session", async () => {
    const { registerOnboarding } = await import("../opencode/onboarding.js")
    const hooks = []
    let broken = false
    const ctx = {
      location: { directory: folder() }, mcp: { list: async () => ({ data: [] }) },
      session: {
        hook: async (_name, fn) => { hooks.push(fn) },
        get: async ({ sessionID }) => { if (broken) throw new Error("not answering"); return sessionID.startsWith("ses_child") ? { id: sessionID, parentID: "ses_main" } : { id: sessionID } },
      },
    }
    await registerOnboarding(ctx, () => false, capture.sync.takeHealthNotices)
    const context = async id => { const system = []; await hooks[0]({ sessionID: id, system }); return system.map(p => p.text) }
    notices()
    capture.gateway.answers.presignStatus = 401
    await upload()
    capture.gateway.answers.presignStatus = 200
    assert.deepEqual(await context("ses_child_one"), [], "a child has no one to tell")
    assert.deepEqual(await context("ses_child_one"), [])
    broken = true
    assert.deepEqual(await context("ses_unknown"), [], "a session that cannot be told apart takes nothing")
    broken = false
    const told = await context("ses_main")
    assert.equal(told.length, 1, "the notice was still there for the main session")
    assert.match(told[0], /sign-in expired or was refused/)
    assert.deepEqual(await context("ses_main"), [])
    await upload()
    notices()
  })
})
