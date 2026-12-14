import "./lib/isolated-env.mjs"
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { gunzipSync } from "node:zlib"
import { startStubGateway } from "./lib/stub-gateway.mjs"
import { assertNoCredentialHelperCalls } from "./lib/isolated-env.mjs"
import { createdPrs } from "../opencode/delegation.js"

test("completed OpenCode turns respect capture scope, redact before upload and skip duplicate events", async t => {
  const dir = mkdtempSync(join(tmpdir(), "bonez-oc-"))
  const gateway = await startStubGateway()
  t.after(async () => { await gateway.close(); rmSync(dir, { recursive: true, force: true }) })
  process.env.BONEZ_SESSION_SYNC_DATA = dir
  process.env.BONEZ_CREDENTIALS_FILE = join(dir, "credentials.json")
  process.env.BONEZ_GATEWAY_URL = gateway.url
  delete process.env.CLAUDE_PLUGIN_OPTION_BONEZ_URL
  const { captureOpenCode } = await import("../bin/bonez-session-sync.mjs")
  const config = { enabled: true, gateway: gateway.url, apiKey: "test", scope: "repo", repos: [dir] }
  // Capture's settings are config.json; whether it may upload is the computer credential's `session_saving`.
  const configure = enabled => {
    const { apiKey, gateway: server, ...settings } = config
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ...settings, enabled }))
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ version: 1, server, org: "", token: apiKey, refresh_token: null, expires_at: null,
      scopes: ["bonez:sessions"], session_saving: enabled }))
  }
  const session = { id: "ses_example", location: { directory: dir } }
  const forbidden = () => assert.fail("should not read transcript")
  configure(false)
  await captureOpenCode(session, forbidden)
  configure(true)
  await captureOpenCode({ ...session, parentID: "parent" }, forbidden)
  await captureOpenCode({ ...session, fork: { sessionID: "original" } }, forbidden)
  await captureOpenCode({ ...session, location: { directory: tmpdir() } }, forbidden)
  await captureOpenCode(session, () => [{ type: "user", text: "outside the repo" }, { type: "location-switched" }])
  const messages = [
    { type: "system", text: "system-only" },
    { type: "user", text: "password=not-for-upload" },
    { type: "assistant", content: [{ type: "reasoning", text: "reasoning-only" },
      { type: "tool", text: "tool-only" }, { type: "text", text: "first reply" }] },
  ]
  await captureOpenCode(session, () => messages)
  await captureOpenCode(session, () => messages)
  messages.push({ type: "user", text: "second prompt" })
  await captureOpenCode(session, () => messages)
  assert.equal(gateway.calls.complete.length, 2)
  assert.deepEqual(gateway.calls.presign[0].body, { agent: "opencode", scope: "repo" })
  const raw = gunzipSync(gateway.calls.put[1].body).toString()
  assert.doesNotMatch(raw, /not-for-upload|system-only|reasoning-only|tool-only/)
  const [, conversation] = raw.trim().split("\n").map(JSON.parse)
  assert.equal(conversation.sessionId, session.id)
  assert.deepEqual(conversation.messages.map(m => m.text), ["password=****", "first reply", "second prompt"])
  gateway.answers.orgRepos = { body: { repos: ["github.com/acme/app"] } }
  const receipts = () => [{ pr: "acme/app#7", via: [] }, { pr: "other/private#2", via: [] }]
  await captureOpenCode(session, () => messages, receipts)
  await captureOpenCode(session, () => messages, receipts)
  assert.equal(gateway.calls.complete.length, 3)
  const updated = JSON.parse(gunzipSync(gateway.calls.put[2].body).toString().trim().split("\n")[1])
  assert.deepEqual(updated.createdPrs, [{ pr: "acme/app#7", via: [] }])
})

test("only an unambiguous creation on a verified nested path reaches the root", async () => {
  const [root, first, second, other] = [..."abcd"].map(c => `ses_${c.repeat(26)}`)
  const info = { id: root, projectID: "project", location: { directory: "/code" } }
  const turn = (...content) => [{ type: "assistant", content }]
  const child = sessionID => ({ type: "tool", name: "subagent", state: { status: "completed", metadata: { sessionID } } })
  const shell = (number, cmd = "create", exit = 0) => ({
    type: "tool", name: "shell", state: { status: "completed", metadata: { exit },
      input: { command: `gh pr ${cmd} --repo acme/app --title 'secret'` },
      content: [{ type: "text", text: `https://github.com/acme/app/pull/${number}\n` }] },
  })
  const children = {
    [first]: { info: { ...info, id: first, parentID: root }, readMessages: () => turn(child(second), child(root)) },
    [second]: { info: { ...info, id: second, parentID: first }, readMessages: () => turn(shell(2), shell(3, "view"),
      shell(4, "create", 1), shell(5, "create --dry-run"), shell(6, "create || echo"), shell(7, "create | echo")) },
    [other]: { info: { ...info, id: other, parentID: second }, readMessages: () => turn(shell(8)) },
  }
  const rootCall = shell(1)
  rootCall.state.input.command += " 2>&1 | tail -3"
  assert.deepEqual(await createdPrs(info, turn(rootCall, child(first), child(other)), id => children[id]),
    [{ pr: "acme/app#1", via: [] }, { pr: "acme/app#2", via: [first, second] }])
})

after(() => assertNoCredentialHelperCalls())
