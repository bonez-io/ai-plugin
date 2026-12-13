// Tests for bin/bonez-session-sync.mjs.
//
// Real end-to-end (mint a sessions-scoped key against the deployed gateway) is NOT available
// here — it needs a deployed gateway, and minting a
// sessions-scoped key needs console admin access this environment doesn't have. So these tests
// run the REAL uploader (real parsing, real scrubbing, real gzip/NDJSON framing, real HTTP
// calls) against a local stub gateway (tests/lib/stub-gateway.mjs) that asserts on the exact
// presign → PUT → complete sequence, headers, and bundle bytes — plus a run against a genuine
// transcript copied from ~/.claude/projects/ with a planted secret, and hook-side wall-time
// measurements. See the PR body for the manual E2E steps to run once the gateway is live.
//
// Run: node --test tests/session_sync.test.mjs   (or ./tests/test_session_sync.sh)
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, utimesSync, cpSync, rmSync, existsSync, symlinkSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import zlib, { gunzipSync } from "node:zlib"
import { createServer } from "node:net"

import { startStubGateway } from "./lib/stub-gateway.mjs"
import { startStubOAuth } from "./lib/stub-oauth.mjs"
import { makeByocTls } from "./lib/byoc-tls.mjs"
import { SHIPPED_CLIENT_ID } from "../bin/lib/client-id.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, "..")
const SCRIPT = join(REPO_ROOT, "bin", "bonez-session-sync.mjs")
const TEST_KEY = "bnz_sessions_test_0123456789abcdef"

function freshDir(prefix) {
  return mkdtempSync(join(tmpdir(), `bonez-session-sync-${prefix}-`))
}

// The transcripts need a token-shaped secret for the scrubber to mask, and Anthropic's plugin
// directory refuses a plugin that ships one in any file, a fake one in a test fixture included
// So tests/fixtures/*.jsonl hold a placeholder, the secrets are put together here, and
// the tests read a copy of the fixtures with the placeholders filled in. Never write one of these
// out as a single literal: that is the string the directory's scan matches.
const FAKE_GITHUB_TOKEN = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("_")
const FAKE_API_KEY = ["sk", "live", "ABCDEFGHIJKLMNOPQRSTUVWX"].join("_")
const FIXTURES = freshDir("fixtures")
for (const name of readdirSync(join(HERE, "fixtures")).filter((n) => n.endsWith(".jsonl"))) {
  const text = readFileSync(join(HERE, "fixtures", name), "utf8")
  writeFileSync(join(FIXTURES, name), text.replaceAll("{{FAKE_GITHUB_TOKEN}}", FAKE_GITHUB_TOKEN).replaceAll("{{FAKE_API_KEY}}", FAKE_API_KEY))
}

// MUST be non-blocking (spawn, not spawnSync): the stub gateway in this file's `before()` runs
// an HTTP server IN THIS SAME PROCESS. spawnSync freezes this process's event loop until the
// child exits — including the libuv turns the gateway's http.Server needs to accept and answer
// the child's own requests — which deadlocks any test where the spawned CLI talks HTTP back to
// it (everything under `_upload`). `hook`'s own tests happened to survive spawnSync because the
// process it blocks on returns immediately without ever making an HTTP call itself — the actual
// upload happens in a further-detached grandchild this process was never watching — but async
// spawn here removes the trap for every case uniformly instead of relying on that distinction.
// Every spawned CLI gets a SANDBOX HOME unless the test names its own.
//
// This is not belt-and-braces. The credential store resolves against ~ — it prefers
// ~/.bonez/session-sync and falls back to scanning ~/.claude/plugins/data/bonez* — so a child
// inheriting the real HOME can read, and WRITE, the developer's actual credential. That is not
// hypothetical: an earlier revision of the store migration did exactly that during a test run
// on this machine, copying a real store to the canonical path and then overwriting its config
// with the test key. Pin HOME for files and force file storage for the OS keychain.
const SANDBOX_HOME = mkdtempSync(join(tmpdir(), "bonez-session-sync-home-"))
process.env.HOME = process.env.USERPROFILE = SANDBOX_HOME
process.env.BONEZ_CREDENTIAL_STORE = "file"
// This process's own calls (the in-process tests) must not find a developer's real credential either.
process.env.BONEZ_CREDENTIALS_FILE = join(SANDBOX_HOME, "in-process-credentials.json")

const NO_NETWORK = join(dirname(fileURLToPath(import.meta.url)), "lib", "no-network-preload.cjs")

function runCli(args, { env = {}, input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now()
    // A `hook` run reports whether it tried to use the network itself (see tests/lib/no-network-preload.cjs).
    const netLog = args[0] === "hook" ? join(SANDBOX_HOME, `net-${process.pid}-${Math.random().toString(36).slice(2)}.log`) : undefined
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: REPO_ROOT,
      // The catch-up's quiet period would hold back the transcripts these tests just wrote. The
      // in-process check below runs with the real ten minutes.
      // The capture offer would start a real device flow from any test that starts a
      // session with nothing set up; only its own tests turn it back on.
      // A developer's own CODEX_HOME would point the Codex leg at their real rollouts.
      // The computer credential is one file per computer: a test that names its own data folder gets its own credential
      // next to it, so no sign-in written by an earlier test is found by a later one.
      env: { ...process.env, HOME: SANDBOX_HOME, USERPROFILE: SANDBOX_HOME, CODEX_HOME: "", BONEZ_SESSION_SYNC_QUIET_MS: "0", BONEZ_CAPTURE_OFFER: "0", BONEZ_CREDENTIALS_FILE: "",
        ...(netLog && { BONEZ_TEST_NET_LOG: netLog, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${JSON.stringify(NO_NETWORK)}`.trim() }),
        ...((env.BONEZ_SESSION_SYNC_DATA || env.CLAUDE_PLUGIN_DATA) && { BONEZ_CREDENTIALS_FILE: join(env.BONEZ_SESSION_SYNC_DATA || env.CLAUDE_PLUGIN_DATA, "credentials.json") }), ...env },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => {
      stdout += d
    })
    child.stderr.on("data", (d) => {
      stderr += d
    })
    child.on("error", reject)
    child.on("close", (status, signal) => {
      resolve({ status, signal, stdout, stderr, ms: performance.now() - t0, hookNetwork: netLog ? (existsSync(netLog) ? readFileSync(netLog, "utf8") : "") : undefined })
    })
    child.stdin.end(input)
  })
}

// A key is bound to the server it was installed for, so the install names the server the test uploads to: the
// shared stub unless the test passes its own.
async function install(dataDir, extraArgs = ["--global"], server = gateway.url) {
  const res = await runCli(["install", TEST_KEY, ...extraArgs], { env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: server } })
  assert.equal(res.status, 0, `install failed: ${res.stderr}`)
  return res
}

// The computer credential a run left in `dir` (BONEZ_CREDENTIALS_FILE sits in the data folder), or in a home's .bonez.
const credentialIn = (dir) => {
  for (const file of [join(dir, "credentials.json"), join(dir, ".bonez", "credentials.json")]) {
    try {
      return JSON.parse(readFileSync(file, "utf8"))
    } catch {
      /* not here */
    }
  }
}

function ndjsonLinesFromGzip(buf) {
  return gunzipSync(buf)
    .toString("utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
}

// Waits for `check()` to return truthy, polling briefly — used only to prove the detached
// background path (spawned by `hook`, not called directly) really completes, without a fixed
// sleep racing the child's own scheduling.
async function waitFor(check, { timeoutMs = 4000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = check()
    if (v) return v
    if (Date.now() > deadline) throw new Error("waitFor: timed out")
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

let gateway
before(async () => {
  gateway = await startStubGateway()
})
after(async () => {
  await gateway.close()
})

// ---------------------------------------------------------------------------- pure helpers

describe("pure helpers (imported directly — isMain guard keeps this from dispatching the CLI)", () => {
  test("shouldSkip / contentHashOf / gatewayBaseUrl / buildBundle", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")

    // contentHashOf: stable for identical messages, different for different messages.
    const conv1 = { messages: [{ role: "user", text: "a" }] }
    const conv2 = { messages: [{ role: "user", text: "a" }] }
    const conv3 = { messages: [{ role: "user", text: "b" }] }
    assert.equal(mod.contentHashOf(conv1), mod.contentHashOf(conv2))
    assert.notEqual(mod.contentHashOf(conv1), mod.contentHashOf(conv3))

    // shouldSkip: no prior state -> proceed.
    assert.equal(mod.shouldSkip({}, "s1", 3, "hash-a"), null)
    // Inside debounce -> skip regardless of content change.
    const debounceState = { s1: { lastUploadedAt: Date.now(), messageCount: 1, contentHash: "old" } }
    assert.match(mod.shouldSkip(debounceState, "s1", 99, "new-hash"), /debounce/)
    // Outside debounce, unchanged content -> skip.
    const staleUnchanged = { s1: { lastUploadedAt: Date.now() - 10 * 60_000, messageCount: 3, contentHash: "hash-a" } }
    assert.match(mod.shouldSkip(staleUnchanged, "s1", 3, "hash-a"), /unchanged/)
    // Outside debounce, changed content -> proceed.
    const staleChanged = { s1: { lastUploadedAt: Date.now() - 10 * 60_000, messageCount: 3, contentHash: "hash-a" } }
    assert.equal(mod.shouldSkip(staleChanged, "s1", 4, "hash-b"), null)

    // gatewayBaseUrl: default, explicit override, MCP-URL-derived fallback.
    // An empty data folder: the gateway this machine's own `connect` paired with must not leak in.
    const savedGw = process.env.BONEZ_GATEWAY_URL
    const savedMcp = process.env.BONEZ_MCP_URL
    const savedData = process.env.BONEZ_SESSION_SYNC_DATA
    try {
      process.env.BONEZ_SESSION_SYNC_DATA = freshDir("gateway-default")
      delete process.env.BONEZ_GATEWAY_URL
      delete process.env.BONEZ_MCP_URL
      assert.equal(mod.gatewayBaseUrl(), "https://gateway.bonez.io")
      process.env.BONEZ_GATEWAY_URL = "https://gateway.example.com/"
      assert.equal(mod.gatewayBaseUrl(), "https://gateway.example.com")
      delete process.env.BONEZ_GATEWAY_URL
      process.env.BONEZ_MCP_URL = "https://gateway.example.com/mcp"
      assert.equal(mod.gatewayBaseUrl(), "https://gateway.example.com")
    } finally {
      if (savedGw === undefined) delete process.env.BONEZ_GATEWAY_URL
      else process.env.BONEZ_GATEWAY_URL = savedGw
      if (savedMcp === undefined) delete process.env.BONEZ_MCP_URL
      else process.env.BONEZ_MCP_URL = savedMcp
      if (savedData === undefined) delete process.env.BONEZ_SESSION_SYNC_DATA
      else process.env.BONEZ_SESSION_SYNC_DATA = savedData
    }

    // buildBundle: exact manifest field set, matching the desktop app's importer
    // (the desktop app's importer, verified by reading that file directly).
    const conversation = {
      agent: "claude-code",
      sessionId: "sess-1",
      title: "t",
      workspacePath: "/tmp/x",
      repo: "/tmp/x",
      createdAt: 1,
      updatedAt: 2,
      messages: [{ role: "user", text: "hi" }],
      sourcePath: "/tmp/x/sess-1.jsonl",
    }
    const { ndjson, gz } = mod.buildBundle({
      agent: "claude",
      scope: "repo",
      repos: ["/tmp/x"],
      conversation,
      scrubReport: { total: 0, byType: {} },
    })
    const lines = ndjson
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].type, "manifest")
    assert.equal(lines[1].type, "conversation")
    assert.deepEqual(
      Object.keys(lines[0]).sort(),
      [
        "agents",
        "artifactCount",
        "conversationCount",
        "extractedAt",
        "hostname",
        "messageCount",
        "platform",
        "repos",
        "scope",
        "scrubReport",
        "tool",
        "type",
      ].sort(),
    )
    assert.deepEqual(lines[0].agents, ["claude-code"])
    assert.equal(lines[0].scope, "repo")
    assert.equal(lines[0].conversationCount, 1)
    assert.equal(lines[0].messageCount, 1)
    // conversation line is `{type, ...conversation}` verbatim — camelCase, unmodified — because
    // the server's import pipeline maps FROM this exact camelCase shape.
    assert.equal(lines[1].sessionId, "sess-1")
    assert.equal(lines[1].sourcePath, "/tmp/x/sess-1.jsonl")
    assert.ok(gz.length > 0)
  })
})

// ---------------------------------------------------------------------------- install / status / disable

describe("install / status / disable / enable", () => {
  test("round-trips config without exposing any API key characters in status", async () => {
    const dataDir = freshDir("cfg")
    const res = await install(dataDir, ["--repo", "/tmp/some-repo"])
    assert.match(res.stdout, /installed and ENABLED/)
    assert.doesNotMatch(res.stdout, new RegExp(TEST_KEY)) // consent text must not print the raw key

    const status = await runCli(["status"], { env: { CLAUDE_PLUGIN_DATA: dataDir } })
    assert.equal(status.status, 0)
    assert.match(status.stdout, /sign-in:\s+API key configured/im)
    assert.doesNotMatch(status.stdout, new RegExp(TEST_KEY.slice(0, 10)))
    assert.match(status.stdout, /enabled/)
    assert.match(status.stdout, /\/tmp\/some-repo/)

    const disable = await runCli(["disable"], { env: { CLAUDE_PLUGIN_DATA: dataDir } })
    assert.equal(disable.status, 0)
    const statusAfterDisable = await runCli(["status"], { env: { CLAUDE_PLUGIN_DATA: dataDir } })
    assert.match(statusAfterDisable.stdout, /disabled/)

    const enable = await runCli(["enable"], { env: { CLAUDE_PLUGIN_DATA: dataDir } })
    assert.equal(enable.status, 0)
    const finalStatus = await runCli(["status"], { env: { CLAUDE_PLUGIN_DATA: dataDir } })
    assert.match(finalStatus.stdout, /^bonez session capture: enabled/)

    rmSync(dataDir, { recursive: true, force: true })
  })

  test("config.json is written mode 600", async () => {
    const dataDir = freshDir("perm")
    await install(dataDir)
    const mode = (statSync(join(dataDir, "config.json")).mode & 0o777).toString(8)
    assert.equal(mode, "600")
    rmSync(dataDir, { recursive: true, force: true })
  })
})

// ---------------------------------------------------------------------------- OAuth lane

describe("OAuth credential lane", () => {
  test("hasCredential / describeCredential — two lanes, and neither leaks the secret", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")

    assert.equal(mod.hasCredential(null), false)
    assert.equal(mod.hasCredential({}), false)
    assert.equal(mod.hasCredential({ apiKey: TEST_KEY }), true)
    assert.equal(mod.hasCredential({ oauth: { refreshToken: "rt" } }), true)
    // An access token with no refresh token still counts as installed — it works until it
    // expires, and `describeCredential` is what says so out loud.
    assert.equal(mod.hasCredential({ oauth: { accessToken: "at" } }), true)

    // `status` output gets pasted into issues. The raw secret must never be in it.
    const keyLine = mod.describeCredential({ apiKey: TEST_KEY })
    assert.doesNotMatch(keyLine, new RegExp(TEST_KEY))
    const oauthLine = mod.describeCredential({
      oauth: { accessToken: "at-secret-value", refreshToken: "rt-secret-value", expiresAt: Date.now() + 600_000 },
    })
    assert.doesNotMatch(oauthLine, /at-secret-value|rt-secret-value/)
    assert.match(oauthLine, /OAuth/)
    assert.match(mod.describeCredential({ oauth: { accessToken: "x", expiresAt: Date.now() - 1 } }), /expired/)
    assert.match(mod.describeCredential({ oauth: { accessToken: "x", expiresAt: Date.now() + 600_000 } }),
                 /no refresh token/)
  })

  test("discoverAuthServer walks gateway metadata -> AS metadata, hardcoding nothing", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    const as = await startStubOAuth()
    try {
      const found = await mod.discoverAuthServer(as.url)
      assert.equal(found.deviceEndpoint, `${as.url}/oauth/device/code`)
      assert.equal(found.tokenEndpoint, `${as.url}/oauth/token`)
      assert.equal(found.resource, `${as.url}/mcp`)
      // Both documents were actually read — the endpoints came from discovery, not a constant.
      assert.equal(as.calls.prm, 1)
      assert.equal(as.calls.oidc, 1)
    } finally {
      await as.close()
    }
  })

  test("discoverAuthServer says which document failed, not just that something did", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    await assert.rejects(
      () => mod.discoverAuthServer("http://127.0.0.1:1"),
      (err) => /OAuth metadata|fetch failed|ECONNREFUSED/.test(err.message),
    )
  })

  test("resolveBearer: an API key wins and costs no round trip", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    const as = await startStubOAuth()
    try {
      const bearer = await mod.resolveBearer({ apiKey: TEST_KEY, oauth: { refreshToken: "rt" } }, as.url)
      assert.equal(bearer, TEST_KEY)
      assert.equal(as.calls.token.length, 0)
      assert.equal(as.calls.prm, 0)
    } finally {
      await as.close()
    }
  })

  test("resolveBearer: a still-valid access token is reused as-is", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    const as = await startStubOAuth()
    try {
      const cfg = { oauth: { gateway: as.url, accessToken: "at-live", refreshToken: "rt", expiresAt: Date.now() + 30 * 60_000 } }
      const { writeCredential, clearCredential } = await import("../bin/lib/credential.mjs")
      writeCredential({ server: as.url, token: "at-live", refresh_token: "rt", expires_at: new Date(cfg.oauth.expiresAt).toISOString() })
      try {
        assert.equal(await mod.resolveBearer(cfg, as.url), "at-live")
      } finally {
        clearCredential()
      }
      assert.equal(as.calls.token.length, 0)
    } finally {
      await as.close()
    }
  })

  test("resolveBearer: an expiring token refreshes, and the new one is persisted", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs?oauth-refresh")
    const dataDir = freshDir("oauth-refresh")
    const as = await startStubOAuth({ rotateRefreshToken: "rt-2" })
    const savedDataDir = process.env.CLAUDE_PLUGIN_DATA
    process.env.CLAUDE_PLUGIN_DATA = dataDir
    process.env.BONEZ_CREDENTIALS_FILE = join(dataDir, "credentials.json")
    try {
      // Inside TOKEN_SKEW_MS of expiry, so it must refresh rather than hand back a token that
      // would expire mid-upload.
      const cfg = { enabled: true, scope: "global", repos: [],
                    oauth: { accessToken: "at-stale", refreshToken: "rt-1", expiresAt: Date.now() + 30_000,
                             clientId: "serverCliClient" } }
      cfg.oauth.gateway = as.url
      writeFileSync(join(dataDir, "config.json"), JSON.stringify(cfg))
      const bearer = await mod.resolveBearer(mod.loadConfig(), as.url)
      assert.equal(bearer, "at-refreshed-1")
      assert.equal(as.calls.token[0].grant_type, "refresh_token")
      assert.equal(as.calls.token[0].refresh_token, "rt-1")
      // The refresh token belongs to the client the sign-in used (the one the gateway named).
      assert.equal(as.calls.token[0].client_id, "serverCliClient")

      const written = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"))
      const credential = credentialIn(dataDir)
      assert.equal(credential.token, "at-refreshed-1")
      // Auth0 rotated the refresh token; the rotated one must be what we keep.
      assert.equal(credential.refresh_token, "rt-2")
      // Fields the refresh has no business touching survive it.
      assert.equal(credential.client_id, "serverCliClient")
      assert.equal(credential.session_saving, true)
      assert.equal(written.enabled, true)
      assert.equal(written.scope, "global")
      // The tokens live in the computer credential only.
      assert.equal(written.oauth, undefined)
    } finally {
      delete process.env.BONEZ_CREDENTIALS_FILE
      if (savedDataDir === undefined) delete process.env.CLAUDE_PLUGIN_DATA
      else process.env.CLAUDE_PLUGIN_DATA = savedDataDir
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test("resolveBearer: a non-rotating AS keeps the refresh token it already had", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs?oauth-norotate")
    const dataDir = freshDir("oauth-norotate")
    const as = await startStubOAuth({ rotateRefreshToken: null })
    const savedDataDir = process.env.CLAUDE_PLUGIN_DATA
    process.env.CLAUDE_PLUGIN_DATA = dataDir
    process.env.BONEZ_CREDENTIALS_FILE = join(dataDir, "credentials.json")
    try {
      const cfg = { oauth: { accessToken: "at-stale", refreshToken: "rt-keep", expiresAt: Date.now() - 1 } }
      cfg.oauth.gateway = as.url
      writeFileSync(join(dataDir, "config.json"), JSON.stringify(cfg))
      await mod.resolveBearer(mod.loadConfig(), as.url)
      const written = credentialIn(dataDir)
      // Storing null here would lock the user out of every future refresh silently.
      assert.equal(written.refresh_token, "rt-keep")
      // A sign-in from before the client was stored was made as this build's client, and refreshes as it.
      assert.equal(as.calls.token[0].client_id, process.env.BONEZ_OAUTH_CLIENT_ID ?? SHIPPED_CLIENT_ID)
      assert.equal(written.client_id, undefined)
    } finally {
      delete process.env.BONEZ_CREDENTIALS_FILE
      if (savedDataDir === undefined) delete process.env.CLAUDE_PLUGIN_DATA
      else process.env.CLAUDE_PLUGIN_DATA = savedDataDir
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test("resolveBearer: no credential, and an expired one with no refresh token, both say what to do", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    await assert.rejects(() => mod.resolveBearer({}, "http://127.0.0.1:1"), /login.*install|install.*login/s)
    await assert.rejects(
      () => mod.resolveBearer({ oauth: { accessToken: "at", expiresAt: Date.now() - 1 } }, "http://127.0.0.1:1"),
      /run `login` again/,
    )
  })

  test("login refuses cleanly when no OAuth client is configured in this build", async () => {
    const dataDir = freshDir("oauth-unconfigured")
    const res = await runCli(["login", "--global"], {
      env: {
        CLAUDE_PLUGIN_DATA: dataDir,
        // An EXPLICIT empty value means "this build has no client". The guard reads it with
        // `??` for exactly this reason: under `||` the empty string looks unset, falls back
        // to the shipped client id, and this test starts a REAL device flow against the real
        // Auth0 and polls it for fifteen minutes. That is how the bug was found.
        BONEZ_OAUTH_CLIENT_ID: "",
        // Belt to that braces: even if the guard regresses, discovery has nowhere to go, so
        // the test fails in a second instead of hanging. A test whose failure mode is a
        // 15-minute stall is a test nobody will run.
        BONEZ_GATEWAY_URL: "http://127.0.0.1:1",
      },
    })
    assert.equal(res.status, 1)
    // Points at the lane that DOES work rather than failing somewhere inside the device flow.
    assert.match(res.stderr, /install <bnz_\.\.\.key>/)
    assert.equal(existsSync(join(dataDir, "config.json")), false)
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("login: full device flow, polls through authorization_pending, stores no key", async () => {
    const dataDir = freshDir("oauth-login")
    const as = await startStubOAuth({ pendingPolls: 2 })
    try {
      const res = await runCli(["login", "--global"], {
        env: {
          CLAUDE_PLUGIN_DATA: dataDir,
          BONEZ_GATEWAY_URL: as.url,
          BONEZ_OAUTH_CLIENT_ID: "test-client",
          BONEZ_DEVICE_POLL_FLOOR_MS: "1",
        },
      })
      assert.equal(res.status, 0, res.stderr)
      // The user is told where to go and what happens next.
      assert.match(res.stdout, /\/activate\?user_code=WXYZ-1234/)
      assert.match(res.stdout, /installed and ENABLED/)
      assert.match(res.stdout, /for recall and session upload only/)

      // It asked for recall and upload (the computer credential's scopes), against the resource discovery named.
      assert.equal(as.calls.device[0].client_id, "test-client")
      assert.equal(as.calls.device[0].scope, "bonez:read bonez:memory bonez:sessions offline_access")
      assert.equal(as.calls.device[0].audience, `${as.url}/mcp`)

      // RFC 8628 §3.5: it kept polling instead of giving up on the first pending answer.
      assert.equal(as.calls.token.length, 3)
      assert.equal(as.calls.token[0].grant_type, "urn:ietf:params:oauth:grant-type:device_code")

      const cfg = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"))
      const credential = credentialIn(dataDir)
      assert.equal(credential.token, "at-1")
      assert.equal(credential.refresh_token, "rt-1")
      assert.deepEqual(credential.scopes, ["bonez:read", "bonez:memory", "bonez:sessions"])
      assert.equal(cfg.enabled, true)
      assert.equal(cfg.scope, "global")
      // The whole point: nothing pasted, nothing key-shaped on disk, and no token in config.json.
      assert.equal(cfg.apiKey, undefined)
      assert.equal(cfg.oauth, undefined)
      assert.doesNotMatch(readFileSync(join(dataDir, "config.json"), "utf8"), /bnz_|at-1|rt-1/)
      assert.doesNotMatch(readFileSync(join(dataDir, "credentials.json"), "utf8"), /bnz_/)
      assert.equal((statSync(join(dataDir, "credentials.json")).mode & 0o777).toString(8), "600")
    } finally {
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test("login refuses a credential with a fuse in it — no refresh token, no install", async () => {
    const dataDir = freshDir("oauth-norefresh")
    const as = await startStubOAuth({ refreshTokenOnLogin: null })
    try {
      const res = await runCli(["login", "--global"], {
        env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: as.url, BONEZ_OAUTH_CLIENT_ID: "test-client",
               BONEZ_DEVICE_POLL_FLOOR_MS: "1" },
      })
      assert.equal(res.status, 1)
      assert.match(res.stderr, /offline access/)
      // Capture would have died silently within the hour, in a background process nobody
      // watches. Nothing must be written.
      assert.equal(existsSync(join(dataDir, "config.json")), false)
    } finally {
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // A self-hosted or separate Bonez server whose sign-in uses a different Auth0 tenant names
  // its own CLI client in /auth/config. The shipped id means nothing to that tenant.
  test("login: a sign-in service that grants only some of the scopes asked for leaves the credential with those, and says what is missing", async () => {
    const dataDir = freshDir("oauth-partial-scopes")
    const as = await startStubOAuth({ grantedScope: "bonez:sessions offline_access" })
    try {
      const res = await runCli(["login", "--global"], {
        env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: as.url, BONEZ_OAUTH_CLIENT_ID: "test-client", BONEZ_DEVICE_POLL_FLOOR_MS: "1" },
      })
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(credentialIn(dataDir).scopes, ["bonez:sessions"])
      assert.match(res.stdout, /did not grant bonez:read, bonez:memory, so recall stays off/)
    } finally {
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test("login signs in as the client the gateway names, and stores it for the refreshes", async () => {
    const dataDir = freshDir("oauth-gateway-client")
    const as = await startStubOAuth({ cliClientId: "serverCliClient" })
    try {
      const res = await runCli(["login", "--global"], {
        env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: as.url, BONEZ_OAUTH_CLIENT_ID: undefined,
               BONEZ_DEVICE_POLL_FLOOR_MS: "1" },
      })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(as.calls.authConfig, 1)
      assert.equal(as.calls.device[0].client_id, "serverCliClient")
      assert.ok(as.calls.token.every((t) => t.client_id === "serverCliClient"))
      assert.equal(credentialIn(dataDir).client_id, "serverCliClient")
    } finally {
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  for (const [label, opts] of [
    ["names no client (a gateway from before the field)", {}],
    ["names a client for another authorization server", { cliClientId: "otherTenantCliClient", authDomain: "auth.other.example" }],
  ]) {
    test(`login keeps the shipped client when the gateway ${label}`, async () => {
      const dataDir = freshDir("oauth-shipped-client")
      const as = await startStubOAuth(opts)
      try {
        const res = await runCli(["login", "--global"], {
          env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: as.url, BONEZ_OAUTH_CLIENT_ID: undefined,
                 BONEZ_DEVICE_POLL_FLOOR_MS: "1" },
        })
        assert.equal(res.status, 0, res.stderr)
        assert.equal(as.calls.device[0].client_id, SHIPPED_CLIENT_ID)
      } finally {
        await as.close()
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  }

  test("login: BONEZ_OAUTH_CLIENT_ID still wins over the gateway's client", async () => {
    const dataDir = freshDir("oauth-env-client")
    const as = await startStubOAuth({ cliClientId: "serverCliClient" })
    try {
      const res = await runCli(["login", "--global"], {
        env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: as.url, BONEZ_OAUTH_CLIENT_ID: "test-client",
               BONEZ_DEVICE_POLL_FLOOR_MS: "1" },
      })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(as.calls.device[0].client_id, "test-client")
    } finally {
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test("logout removes both lanes and stops capture", async () => {
    const dataDir = freshDir("oauth-logout")
    const as = await startStubOAuth()
    try {
      await runCli(["login", "--global"], {
        env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: as.url, BONEZ_OAUTH_CLIENT_ID: "test-client",
               BONEZ_DEVICE_POLL_FLOOR_MS: "1" },
      })
      const res = await runCli(["logout"], { env: { CLAUDE_PLUGIN_DATA: dataDir } })
      assert.equal(res.status, 0)
      const cfg = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"))
      assert.equal(cfg.oauth, undefined)
      assert.equal(cfg.apiKey, undefined)
      assert.equal(cfg.enabled, false)
    } finally {
      await as.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------- _upload (direct)

describe("_upload — Claude Code leg against the stub gateway", () => {
  let dataDir
  let payloadFile

  before(async () => {
    dataDir = freshDir("claude-upload")
    await install(dataDir, ["--global"])
  })
  after(() => rmSync(dataDir, { recursive: true, force: true }))

  test("presign -> PUT -> complete happens with the right headers, agent, scope, and bundle bytes; secret is redacted", async () => {
    payloadFile = join(dataDir, "payload.json")
    writeFileSync(
      payloadFile,
      JSON.stringify({
        session_id: "claude-transcript",
        transcript_path: join(FIXTURES, "claude-transcript.jsonl"),
        cwd: "/tmp/bonez-session-sync-fixture-repo",
        hook_event_name: "SessionEnd",
        reason: "other",
      }),
    )
    const beforeCounts = { presign: gateway.calls.presign.length, put: gateway.calls.put.length, complete: gateway.calls.complete.length }

    const res = await runCli(["_upload", "claude", "session-end", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
    })
    assert.equal(res.status, 0)
    assert.equal(res.stdout, "")

    assert.equal(gateway.calls.presign.length, beforeCounts.presign + 1)
    assert.equal(gateway.calls.put.length, beforeCounts.put + 1)
    assert.equal(gateway.calls.complete.length, beforeCounts.complete + 1)

    const presignCall = gateway.calls.presign.at(-1)
    assert.equal(presignCall.headers.authorization, `Bearer ${TEST_KEY}`)
    assert.equal(presignCall.body.agent, "claude-code")
    assert.equal(presignCall.body.scope, "global")

    const putCall = gateway.calls.put.at(-1)
    assert.equal(putCall.headers["content-type"], "application/gzip")

    const completeCall = gateway.calls.complete.at(-1)
    assert.equal(completeCall.headers.authorization, `Bearer ${TEST_KEY}`)
    // Same upload_id flows presign response -> PUT url -> complete url.
    assert.equal(completeCall.uploadId, putCall.uploadId)

    const lines = ndjsonLinesFromGzip(putCall.body)
    assert.equal(lines.length, 2)
    const [manifest, conversation] = lines
    assert.equal(manifest.type, "manifest")
    assert.deepEqual(manifest.agents, ["claude-code"])
    assert.equal(manifest.scope, "global")
    assert.equal(conversation.type, "conversation")
    assert.equal(conversation.agent, "claude-code")
    assert.equal(conversation.sessionId, "claude-transcript")
    assert.equal(conversation.messages.length, 4)

    const raw = JSON.stringify(conversation)
    assert.ok(!raw.includes(FAKE_API_KEY))
    assert.match(raw, /\*\*\*\*/)
    assert.ok(manifest.scrubReport.total >= 1)

    const state = JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))
    assert.ok(state["claude-transcript"])
    assert.equal(state["claude-transcript"].messageCount, 4)
  })

  test("re-running immediately with unchanged content is a no-op (dedup)", async () => {
    const before = gateway.calls.presign.length
    const f = join(dataDir, "payload2.json")
    writeFileSync(f, JSON.stringify({ session_id: "claude-transcript", transcript_path: join(FIXTURES, "claude-transcript.jsonl") }))
    const res = await runCli(["_upload", "claude", "session-end", f], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before, "dedup should prevent a second presign call")

    const log = readFileSync(join(dataDir, "sync.log"), "utf8")
    assert.match(log, /skipped/)
  })

  test("a real content change past the debounce window re-uploads", async () => {
    const changedDir = freshDir("claude-upload-changed")
    await install(changedDir, ["--global"])
    const changedTranscript = join(changedDir, "transcript.jsonl")
    cpSync(join(FIXTURES, "claude-transcript.jsonl"), changedTranscript)
    const payloadFile2 = join(changedDir, "payload.json")
    writeFileSync(payloadFile2, JSON.stringify({ session_id: "changing-session", transcript_path: changedTranscript }))

    const first = await runCli(["_upload", "claude", "session-end", payloadFile2], {
      env: { CLAUDE_PLUGIN_DATA: changedDir, BONEZ_GATEWAY_URL: gateway.url, BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0" },
    })
    assert.equal(first.status, 0)
    const afterFirst = gateway.calls.presign.length

    // Append a new message so message count + content hash both change.
    writeFileSync(
      changedTranscript,
      `${readFileSync(changedTranscript, "utf8")}\n{"type":"user","timestamp":"2026-08-24T10:01:00.000Z","message":{"role":"user","content":"one more thing"}}\n`,
    )
    writeFileSync(payloadFile2, JSON.stringify({ session_id: "changing-session", transcript_path: changedTranscript }))
    const second = await runCli(["_upload", "claude", "session-end", payloadFile2], {
      env: { CLAUDE_PLUGIN_DATA: changedDir, BONEZ_GATEWAY_URL: gateway.url, BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0" },
    })
    assert.equal(second.status, 0)
    assert.equal(gateway.calls.presign.length, afterFirst + 1, "changed content past the debounce window must re-upload")

    rmSync(changedDir, { recursive: true, force: true })
  })
})

describe("_upload — Codex leg against the stub gateway", () => {
  test("SessionEnd: agent=codex in the manifest, github token redacted", async () => {
    const dataDir = freshDir("codex-upload")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(
      payloadFile,
      JSON.stringify({
        session_id: "codex-rollout",
        turn_id: "turn-1",
        cwd: "/tmp/bonez-session-sync-fixture-repo",
        transcript_path: join(FIXTURES, "codex-rollout.jsonl"),
      }),
    )
    const res = await runCli(["_upload", "codex", "session-end", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
    })
    assert.equal(res.status, 0)
    const putCall = gateway.calls.put.at(-1)
    const [manifest, conversation] = ndjsonLinesFromGzip(putCall.body)
    assert.deepEqual(manifest.agents, ["codex"])
    assert.equal(conversation.agent, "codex")
    const raw = JSON.stringify(conversation)
    assert.ok(!raw.includes(FAKE_GITHUB_TOKEN))
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("SessionStart: no transcript_path in payload — resolves from session_id and flushes ONE prior unsynced session, not the new one", async () => {
    const fakeHome = freshDir("codex-home")
    const day = join(fakeHome, ".codex", "sessions", "2026", "08", "24")
    mkdirSync(day, { recursive: true })
    const oldSessionId = "old-session-abc"
    const newSessionId = "new-session-xyz"
    cpSync(join(FIXTURES, "codex-rollout.jsonl"), join(day, `rollout-2026-08-24T10-00-00-${oldSessionId}.jsonl`))
    writeFileSync(
      join(day, `rollout-2026-08-24T11-00-00-${newSessionId}.jsonl`),
      `${readFileSync(join(FIXTURES, "codex-rollout.jsonl"), "utf8")}\n`,
    )
    // The new session's own file must be strictly newer so it isn't picked as the catch-up
    // target — cpSync above already gives the old file an earlier mtime in practice, but pin it
    // explicitly so the test doesn't depend on filesystem timing.
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(day, `rollout-2026-08-24T10-00-00-${oldSessionId}.jsonl`), past, past)

    const dataDir = freshDir("codex-start")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: newSessionId, cwd: "/tmp/x", source: "startup" }))

    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "codex", "session-start", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: fakeHome },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before + 1)

    const state = JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))
    // The local dedup key is the parsed conversation's own sessionId — for Codex that's the
    // whole `rollout-<timestamp>-<id>` filename stem (parseCodexFile's convention), not the
    // bare id alone.
    const oldStateKey = `rollout-2026-08-24T10-00-00-${oldSessionId}`
    assert.ok(state[oldStateKey], "the OLD (previous) session should have been caught up")
    assert.ok(
      !Object.keys(state).some((k) => k.includes(newSessionId)),
      "the NEW (just-starting) session must not be uploaded from its own SessionStart",
    )

    rmSync(fakeHome, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })
})

// ------------------------------------------------------------- codex: compressed, archived, new shapes

// Codex compresses rollouts older than seven days to `.jsonl.zst` and moves archived threads to
// $CODEX_HOME/archived_sessions/. The fixture has the line shapes Codex writes today, fake content.
describe("Codex: compressed and archived rollouts, and today's line shapes", () => {
  const ZSTD = typeof zlib.zstdCompressSync === "function"
  const UUID = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60"
  const ARCHIVED = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61"
  const LIVE = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a62"
  const v2 = () => readFileSync(join(FIXTURES, "codex-rollout-v2.jsonl"))
  const stamp = (path, ageMs) => {
    const t = new Date(Date.now() - ageMs)
    utimesSync(path, t, t)
  }
  // One compressed rollout under sessions/, one plain one under archived_sessions/, one plain recent one.
  const codexHome = () => {
    const home = freshDir("codex-zst")
    const sessions = join(home, ".codex", "sessions", "2026", "11", "10")
    const archived = join(home, ".codex", "archived_sessions")
    mkdirSync(sessions, { recursive: true })
    mkdirSync(archived, { recursive: true })
    const zst = join(sessions, `rollout-2026-11-10T09-00-00-${UUID}.jsonl.zst`)
    writeFileSync(zst, zlib.zstdCompressSync(v2()))
    stamp(zst, 9 * 86_400_000)
    const old = join(archived, `rollout-2026-11-12T09-00-00-${ARCHIVED}.jsonl`)
    writeFileSync(old, v2())
    stamp(old, 8 * 86_400_000)
    const live = join(home, ".codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T09-00-00-${LIVE}.jsonl`)
    mkdirSync(dirname(live), { recursive: true })
    writeFileSync(live, v2())
    stamp(live, 86_400_000)
    const dataDir = join(home, ".bonez", "session-sync")
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [], apiKey: TEST_KEY }))
    return { home, zst, old, live, env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_GATEWAY_URL: gateway.url } }
  }

  test("today's line shapes: the conversation and tool calls are kept, the rest is skipped without failing", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    const { Scrubber } = await import("../bin/vendor/agent-import.bundle.mjs")
    const { conversation } = mod.parseCodexRollout(join(FIXTURES, "codex-rollout-v2.jsonl"), new Scrubber(), [], "global")
    assert.equal(conversation.agent, "codex")
    assert.equal(conversation.workspacePath, "/tmp/bonez-session-sync-fixture-repo", "session_meta's cwd, not one inside world_state")
    assert.deepEqual(conversation.messages.map((m) => [m.role, m.tool]), [
      ["user", undefined], ["tool", "exec_command"], ["tool", "result"], ["tool", "apply_patch"], ["tool", "result"], ["assistant", undefined],
    ])
    // A tool output written as a list of content parts reads as its text, not as JSON.
    assert.equal(conversation.messages[2].text, "src/ledger.py:12:def refund_helper():\nProcess exited with code 0. Token in env: ****")
    const raw = JSON.stringify(conversation)
    assert.ok(!raw.includes(FAKE_API_KEY))
    for (const left of ["WORLD STATE TEXT", "DEVELOPER INSTRUCTIONS", "ITEM COMPLETED OUTPUT"]) assert.ok(!raw.includes(left), left)
    // event_msg lines still date the session.
    assert.equal(new Date(conversation.updatedAt).toISOString(), "2026-11-20T10:00:08.000Z")
    // Unparseable, null and array lines are skipped.
    assert.equal(mod.normalizeCodexLine("null"), null)
    assert.equal(mod.normalizeCodexLine("[1]"), null)
    assert.equal(mod.normalizeCodexLine('{"type":"mess'), null)
    assert.equal(mod.normalizeCodexLine('{"type":"world_state","payload":{}}'), null)
  })

  test("backfill finds compressed and archived rollouts and reads the compressed one", { skip: !ZSTD && "this Node has no zstd" }, async () => {
    const { home, zst, env } = codexHome()
    const dry = await runCli(["backfill", "--dry-run", "--agent=codex"], { env })
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /Sessions not yet uploaded at their current content: 3\n {2}Codex: 3/)
    assert.doesNotMatch(dry.stdout, /need/)
    // The uploaded conversation is read out of the .zst and keeps the rollout stem as its session id.
    const before = gateway.calls.put.length
    const payloadFile = join(home, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: UUID, cwd: "/tmp/x" }))
    const res = await runCli(["_upload", "codex", "session-end", payloadFile], { env })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.put.length, before + 1, readFileSync(join(home, ".bonez", "session-sync", "sync.log"), "utf8"))
    const [, conversation] = ndjsonLinesFromGzip(gateway.calls.put.at(-1).body)
    assert.equal(conversation.sessionId, `rollout-2026-11-10T09-00-00-${UUID}`)
    assert.equal(conversation.sourcePath, zst)
    assert.equal(conversation.messages.at(-1).text, "Renamed refund_helper to issue_refund in src/ledger.py.")
    rmSync(home, { recursive: true, force: true })
  })

  test("catch-up reaches an archived rollout", { skip: !ZSTD && "this Node has no zstd" }, async () => {
    const { home, live, env } = codexHome()
    rmSync(live)
    const before = gateway.calls.put.length
    const payloadFile = join(home, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: LIVE, cwd: "/tmp/x", source: "startup" }))
    assert.equal((await runCli(["_upload", "codex", "session-start", payloadFile], { env })).status, 0)
    assert.equal(gateway.calls.put.length, before + 1)
    const [, conversation] = ndjsonLinesFromGzip(gateway.calls.put.at(-1).body)
    assert.equal(conversation.sessionId, `rollout-2026-11-12T09-00-00-${ARCHIVED}`, "the newest other rollout is the archived one")
    rmSync(home, { recursive: true, force: true })
  })

  test("on a Node without zstd the compressed ones are left alone, and backfill and status say so once", { skip: !ZSTD && "this Node has no zstd" }, async () => {
    const { home, env } = codexHome()
    const old = { ...env, BONEZ_SESSION_SYNC_NO_ZSTD: "1" }
    const dry = await runCli(["backfill", "--dry-run"], { env: old })
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /Codex: 2\n/)
    assert.equal(dry.stdout.match(/1 older Codex session needs Node 22\.15 or later/g)?.length, 1, dry.stdout)
    const status = await runCli(["status"], { env: old })
    assert.match(status.stdout, /1 older Codex session needs Node 22\.15 or later/)
    assert.doesNotMatch((await runCli(["status"], { env })).stdout, /older Codex/)
    rmSync(home, { recursive: true, force: true })
  })
})

// ------------------------------------------------------------- cursor stop / concurrent chats

describe("Cursor `stop`: concurrent conversations each capture themselves", () => {
  // The reason `stop` is the primary trigger: it fires while the window is alive, once per
  // agent loop, INDEPENDENTLY PER CONVERSATION. sessionEnd cannot run at all on window_close,
  // and a start-side catch-up serialises everything through one slot. This is the behaviour
  // that has to hold, so it is asserted rather than assumed.
  function writeTranscript(dir, id, turns) {
    mkdirSync(dir, { recursive: true })
    const lines = []
    for (let i = 0; i < turns; i++) {
      lines.push(JSON.stringify({ role: "user", message: { content: [{ type: "text", text: `<user_query>${id} q${i}</user_query>` }] } }))
      lines.push(JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: `${id} a${i}` }] } }))
    }
    const f = join(dir, `${id}.jsonl`)
    writeFileSync(f, `${lines.join("\n")}\n`)
    return f
  }

  test("three chats open at once: each turn uploads its OWN conversation, none bleed", async () => {
    const home = freshDir("cursor-stop-concurrent")
    const dataDir = freshDir("cursor-stop-data")
    await install(dataDir, ["--global"])
    const root = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "tmp-bonez-session-sync-fixture-repo"
    const base = join(home, ".cursor", "projects", slug, "agent-transcripts")

    const chats = ["chat-alpha", "chat-beta", "chat-gamma"]
    const paths = {}
    for (const id of chats) paths[id] = writeTranscript(join(base, id), id, 2)

    const env = {
      CLAUDE_PLUGIN_DATA: dataDir,
      BONEZ_GATEWAY_URL: gateway.url,
      HOME: home,
      USERPROFILE: home,
      BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
    }

    // Interleave turns the way three open chats actually behave.
    for (const id of [...chats, ...chats]) {
      const payloadFile = join(dataDir, `p-${id}.json`)
      writeFileSync(
        payloadFile,
        JSON.stringify({
          hook_event_name: "stop",
          status: "completed",
          loop_count: 0,
          conversation_id: id,
          workspace_roots: [root],
          transcript_path: paths[id],
        }),
      )
      // grow the transcript between rounds so the content hash actually changes
      writeTranscript(join(base, id), id, 4)
      const res = await runCli(["_upload", "cursor", "turn-end", payloadFile], { env })
      assert.equal(res.status, 0)
    }

    const state = JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))
    for (const id of chats) {
      assert.ok(state[id], `${id} must have its own sync-state entry`)
      assert.equal(state[id].agent, "cursor")
    }

    // Every upload carried the right conversation — an id landing under another chat's
    // unit_key would silently merge two people's work into one :Convo node.
    //
    // Select by sessionId rather than by position: the stub gateway is shared with every
    // other test in this file and node:test runs suites concurrently, so "the last N PUTs"
    // is not this test's N PUTs.
    const uploaded = gateway.calls.put
      .map((c) => ndjsonLinesFromGzip(c.body)[1])
      .filter((conv) => chats.includes(conv.sessionId))
    assert.deepEqual(new Set(uploaded.map((c) => c.sessionId)), new Set(chats), "each chat must upload under its own id")
    for (const conv of uploaded) {
      for (const m of conv.messages) {
        if (m.text) assert.ok(m.text.includes(conv.sessionId), "a message from another conversation leaked in")
      }
    }

    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("simultaneous uploaders do not clobber each other's sync-state", async () => {
    // The race this closes: three chats -> three detached uploaders -> each loads
    // sync-state, adds its entry, writes it back. Without a lock the last writer wins and
    // the others vanish, so those conversations look never-uploaded and get re-uploaded on
    // the next turn — defeating the debounce that makes per-turn `stop` affordable.
    // Measured before the fix: 3 concurrent uploads, 1 surviving entry.
    const home = freshDir("cursor-state-race")
    const dataDir = freshDir("cursor-state-race-data")
    await install(dataDir, ["--global"])
    const root = "/tmp/bonez-session-sync-fixture-repo"
    const base = join(home, ".cursor", "projects", "tmp-bonez-session-sync-fixture-repo", "agent-transcripts")

    const ids = ["race-1", "race-2", "race-3", "race-4", "race-5"]
    const env = {
      CLAUDE_PLUGIN_DATA: dataDir,
      BONEZ_GATEWAY_URL: gateway.url,
      HOME: home,
      USERPROFILE: home,
      BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
    }

    // Launch all five AT ONCE — sequential runs would never exhibit the bug.
    await Promise.all(
      ids.map((id) => {
        writeTranscript(join(base, id), id, 2)
        const payloadFile = join(dataDir, `race-${id}.json`)
        writeFileSync(
          payloadFile,
          JSON.stringify({
            hook_event_name: "stop",
            conversation_id: id,
            workspace_roots: [root],
            transcript_path: join(base, id, `${id}.jsonl`),
          }),
        )
        return runCli(["_upload", "cursor", "turn-end", payloadFile], { env })
      }),
    )

    const state = JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))
    const missing = ids.filter((id) => !state[id])
    assert.deepEqual(missing, [], `sync-state lost ${missing.length}/${ids.length} entries to a write race`)

    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("rapid turns in one chat collapse to a single upload — `stop` fires per turn, we don't", async () => {
    const home = freshDir("cursor-stop-debounce")
    const dataDir = freshDir("cursor-stop-debounce-data")
    await install(dataDir, ["--global"])
    const root = "/tmp/bonez-session-sync-fixture-repo"
    const base = join(home, ".cursor", "projects", "tmp-bonez-session-sync-fixture-repo", "agent-transcripts", "chatty")
    const f = writeTranscript(base, "chatty", 1)
    const payloadFile = join(dataDir, "p.json")
    // Default debounce (120s) — the point of this test.
    const env = { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home }

    const before = gateway.calls.presign.length
    for (let turn = 1; turn <= 5; turn++) {
      writeTranscript(base, "chatty", turn + 1) // genuinely different content each turn
      writeFileSync(
        payloadFile,
        JSON.stringify({ hook_event_name: "stop", conversation_id: "chatty", workspace_roots: [root], transcript_path: f }),
      )
      assert.equal((await runCli(["_upload", "cursor", "turn-end", payloadFile], { env })).status, 0)
    }
    assert.equal(
      gateway.calls.presign.length,
      before + 1,
      "five turns inside the debounce window must produce ONE upload, not five archives",
    )
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("the hook path itself accepts turn-end: fast, silent, exit 0", async () => {
    const dataDir = freshDir("cursor-stop-hook")
    await install(dataDir, ["--global"])
    const res = await runCli(["hook", "cursor", "turn-end"], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
      input: JSON.stringify({
        hook_event_name: "stop",
        conversation_id: "cursor-transcript",
        workspace_roots: ["/tmp/bonez-session-sync-fixture-repo"],
        transcript_path: join(FIXTURES, "cursor-transcript.jsonl"),
      }),
    })
    assert.equal(res.status, 0)
    // `stop` can return a followup_message that Cursor AUTO-SUBMITS as a user turn, so
    // anything printed here would be injected into the conversation.
    assert.equal(res.stdout, "", "a stop hook that prints would inject text into the chat")
    assert.equal(res.stderr, "")
    assert.equal(res.hookNetwork, "", "the hook did only local work: it made no network call of its own")
    await waitFor(() => {
      if (!existsSync(join(dataDir, "sync-state.json"))) return false
      try {
        return JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))["cursor-transcript"]
      } catch {
        return false
      }
    })
    rmSync(dataDir, { recursive: true, force: true })
  })
})

// ------------------------------------------------------------------- cursor sessionStart catch-up

describe("Cursor sessionStart catch-up (the path that survives window_close)", () => {
  // Cursor 3.18.25 tears down shell-exec before running sessionEnd hooks on window_close, so
  // every command hook in that batch fails with "MainThreadShellExec not initialized". Capture
  // therefore cannot depend on sessionEnd; it flushes from disk on the next start instead.
  function seedWorkspace(home, slug, ids) {
    for (const id of ids) {
      const dir = join(home, ".cursor", "projects", slug, "agent-transcripts", id)
      mkdirSync(dir, { recursive: true })
      cpSync(join(FIXTURES, "cursor-transcript.jsonl"), join(dir, `${id}.jsonl`))
    }
  }

  test("flushes EVERY stale conversation, not just one — concurrent chats all die together on window_close", async () => {
    const home = freshDir("cursor-concurrent")
    const root = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "tmp-bonez-session-sync-fixture-repo"
    seedWorkspace(home, slug, ["chat-a", "chat-b", "chat-c", "chat-d"])
    const dataDir = freshDir("cursor-concurrent-data")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ conversation_id: "the-new-one", workspace_roots: [root] }))

    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "cursor", "session-start", payloadFile], {
      env: {
        CLAUDE_PLUGIN_DATA: dataDir,
        BONEZ_GATEWAY_URL: gateway.url,
        HOME: home,
        USERPROFILE: home,
        BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
      },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before + 4, "all four stranded conversations must flush, not one")
    const state = JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))
    for (const id of ["chat-a", "chat-b", "chat-c", "chat-d"]) assert.ok(state[id], `${id} should have flushed`)
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("a conversation that GREW since its last upload is picked up again", async () => {
    const home = freshDir("cursor-grew")
    const root = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "tmp-bonez-session-sync-fixture-repo"
    seedWorkspace(home, slug, ["grown"])
    const f = join(home, ".cursor", "projects", slug, "agent-transcripts", "grown", "grown.jsonl")

    const dataDir = freshDir("cursor-grew-data")
    await install(dataDir, ["--global"])
    // Already uploaded an hour ago...
    writeFileSync(
      join(dataDir, "sync-state.json"),
      JSON.stringify({ grown: { agent: "cursor", messageCount: 2, contentHash: "stale", lastUploadedAt: Date.now() - 3_600_000 } }),
    )
    // ...and the user kept chatting in it since.
    const now = new Date()
    utimesSync(f, now, now)

    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ conversation_id: "another", workspace_roots: [root] }))
    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "cursor", "session-start", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 0)
    assert.equal(
      gateway.calls.presign.length,
      before + 1,
      "keying on 'have we ever uploaded this' would blacklist a growing conversation forever",
    )
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("flushes the PREVIOUS conversation, never the one just starting", async () => {
    const home = freshDir("cursor-catchup")
    const root = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "tmp-bonez-session-sync-fixture-repo" // every run of non-alphanumerics -> "-"
    seedWorkspace(home, slug, ["old-convo", "new-convo"])
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(home, ".cursor", "projects", slug, "agent-transcripts", "old-convo", "old-convo.jsonl"), past, past)

    const dataDir = freshDir("cursor-catchup-data")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(
      payloadFile,
      JSON.stringify({ hook_event_name: "sessionStart", conversation_id: "new-convo", workspace_roots: [root] }),
    )

    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "cursor", "session-start", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before + 1)

    const state = JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))
    assert.ok(state["old-convo"], "the previous conversation should have been flushed")
    assert.ok(!state["new-convo"], "the just-starting conversation must never be uploaded from its own start")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("already-synced conversations are skipped, so a start is a silent no-op once caught up", async () => {
    const home = freshDir("cursor-caughtup")
    const root = "/tmp/bonez-session-sync-fixture-repo"
    seedWorkspace(home, "tmp-bonez-session-sync-fixture-repo", ["only-convo"])
    const dataDir = freshDir("cursor-caughtup-data")
    await install(dataDir, ["--global"])
    writeFileSync(
      join(dataDir, "sync-state.json"),
      JSON.stringify({
        "only-convo": { agent: "cursor", messageCount: 6, contentHash: "x", lastUploadedAt: Date.now() + 60_000 },
      }),
    )
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ conversation_id: "brand-new", workspace_roots: [root] }))

    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "cursor", "session-start", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before, "nothing left to catch up — must not re-upload")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("the workspace slug is Cursor's own directory naming, not a guess", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    assert.equal(
      mod.cursorProjectSlug("/Users/alex/Projects/acme/web-app"),
      "Users-alex-Projects-acme-web-app",
      "must match the real directory Cursor wrote (observed in ~/.cursor/projects)",
    )
    assert.equal(mod.cursorProjectSlug("/tmp/repo/"), "tmp-repo")
    assert.equal(mod.cursorProjectSlug(""), null)
    assert.equal(mod.cursorProjectSlug(undefined), null)
    // Dots, spaces, underscores and other punctuation: each run is one "-", as in the directories Cursor wrote.
    assert.equal(
      mod.cursorProjectSlug("/Users/alex/Library/Application Support/Cursor/Workspaces/1771945206117/workspace.json"),
      "Users-alex-Library-Application-Support-Cursor-Workspaces-1771945206117-workspace-json",
    )
    assert.equal(
      mod.cursorProjectSlug("/Users/alex/.bonez/profiles/local/data/bonez/bonez-sessions/ses_10a8fbec1ffe2Uf8NN6aTdYCIe"),
      "Users-alex-bonez-profiles-local-data-bonez-bonez-sessions-ses-10a8fbec1ffe2Uf8NN6aTdYCIe",
    )
    assert.equal(mod.cursorProjectSlug("/Users/alex/Projects/bonez/sample_3"), "Users-alex-Projects-bonez-sample-3")
    assert.equal(mod.cursorProjectSlug("/Users/me/My Projects/app.v2 (copy)/"), "Users-me-My-Projects-app-v2-copy")
    assert.equal(mod.cursorProjectSlug("/"), null)
  })

  test("a sub-agent's transcript (<conversation>/subagents/<id>.jsonl) is never its own session: not at a start, not from a hook", async () => {
    const home = freshDir("cursor-subagent")
    const root = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "tmp-bonez-session-sync-fixture-repo"
    seedWorkspace(home, slug, ["lead-convo"])
    const sub = join(home, ".cursor", "projects", slug, "agent-transcripts", "lead-convo", "subagents", "sub-agent-1.jsonl")
    mkdirSync(dirname(sub), { recursive: true })
    cpSync(join(FIXTURES, "cursor-transcript.jsonl"), sub)
    const dataDir = freshDir("cursor-subagent-data")
    await install(dataDir, ["--global"])
    const env = { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home, BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0" }
    const run = async (name, payload) => {
      const payloadFile = join(dataDir, `${name}.json`)
      writeFileSync(payloadFile, JSON.stringify({ workspace_roots: [root], ...payload }))
      const res = await runCli(["_upload", "cursor", name, payloadFile], { env })
      assert.equal(res.status, 0, res.stderr)
    }
    const state = () => JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))

    // The start-side catch-up: the lead conversation only.
    let before = gateway.calls.presign.length
    await run("session-start", { hook_event_name: "sessionStart", conversation_id: "brand-new" })
    assert.equal(gateway.calls.presign.length, before + 1)
    assert.ok(state()["lead-convo"])
    assert.ok(!state()["sub-agent-1"])

    // A hook that names the sub-agent, by its transcript or by its id alone: nothing is sent.
    before = gateway.calls.presign.length
    await run("turn-end", { hook_event_name: "stop", status: "completed", conversation_id: "sub-agent-1", transcript_path: sub })
    await run("session-end", { hook_event_name: "sessionEnd", conversation_id: "sub-agent-1" })
    assert.equal(gateway.calls.presign.length, before)
    assert.ok(!state()["sub-agent-1"])
    assert.match(readFileSync(join(dataDir, "sync.log"), "utf8"), /session=sub-agent-1 agent=cursor skipped — a sub-agent transcript/)
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("the catch-up finds a workspace whose path has dots, spaces and underscores", async () => {
    const home = freshDir("cursor-dotted")
    const root = "/tmp/Bonez Fixtures/api.v2_x"
    seedWorkspace(home, "tmp-Bonez-Fixtures-api-v2-x", ["dotted-convo"])
    const dataDir = freshDir("cursor-dotted-data")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ hook_event_name: "sessionStart", conversation_id: "brand-new", workspace_roots: [root] }))
    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "cursor", "session-start", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gateway.calls.presign.length, before + 1)
    assert.ok(JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))["dotted-convo"])
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })
})

// ------------------------------------------------------------------- Claude catch-up + backfill

describe("Claude SessionStart catch-up", () => {
  // SessionEnd was the ONLY capture point on the Claude leg, so a crash, a kill, the hook's own
  // timeout — or the plugin sitting disabled for a week — lost the conversation with nothing to
  // notice it. Codex and Cursor both self-heal on their next start; these pin that Claude now
  // does too, and that it does so without re-uploading what is already current.
  function seedProjects(home, slug, ids) {
    const dir = join(home, ".claude", "projects", slug)
    mkdirSync(dir, { recursive: true })
    for (const id of ids) cpSync(join(FIXTURES, "claude-transcript.jsonl"), join(dir, `${id}.jsonl`))
    return dir
  }

  test("flushes a session whose SessionEnd never fired, and never the one just starting", async () => {
    const home = freshDir("claude-catchup")
    const cwd = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "-tmp-bonez-session-sync-fixture-repo"
    const dir = seedProjects(home, slug, ["crashed-session", "the-new-one"])
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(dir, "crashed-session.jsonl"), past, past)

    const dataDir = freshDir("claude-catchup-data")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ hook_event_name: "SessionStart", session_id: "the-new-one", cwd }))

    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "claude", "session-start", payloadFile], {
      env: {
        CLAUDE_PLUGIN_DATA: dataDir,
        BONEZ_GATEWAY_URL: gateway.url,
        HOME: home,
        USERPROFILE: home,
        BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
      },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before + 1, "exactly the stranded session should flush")
    const state = JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))
    assert.ok(state["crashed-session"], "the session that never got a SessionEnd must be recovered")
    assert.ok(!state["the-new-one"], "the session just starting is still being written — leave it alone")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("a session that GREW since its last upload is picked up again", async () => {
    const home = freshDir("claude-grew")
    const cwd = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "-tmp-bonez-session-sync-fixture-repo"
    const dir = seedProjects(home, slug, ["grown"])

    const dataDir = freshDir("claude-grew-data")
    await install(dataDir, ["--global"])
    writeFileSync(
      join(dataDir, "sync-state.json"),
      JSON.stringify({
        grown: { agent: "claude", messageCount: 2, contentHash: "stale", lastUploadedAt: Date.now() - 3_600_000 },
      }),
    )
    const now = new Date()
    utimesSync(join(dir, "grown.jsonl"), now, now)

    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: "another", cwd }))
    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "claude", "session-start", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 0)
    assert.equal(
      gateway.calls.presign.length,
      before + 1,
      "keying on 'have we ever uploaded this' would blacklist a growing session forever",
    )
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("already-synced sessions are skipped, so a start is a silent no-op once caught up", async () => {
    const home = freshDir("claude-caughtup")
    const cwd = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "-tmp-bonez-session-sync-fixture-repo"
    const dir = seedProjects(home, slug, ["already-done"])

    const dataDir = freshDir("claude-caughtup-data")
    await install(dataDir, ["--global"])
    writeFileSync(
      join(dataDir, "sync-state.json"),
      JSON.stringify({
        "already-done": { agent: "claude", messageCount: 4, contentHash: "x", lastUploadedAt: Date.now() + 60_000 },
      }),
    )
    utimesSync(join(dir, "already-done.jsonl"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))

    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: "fresh", cwd }))
    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "claude", "session-start", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before, "nothing stale — a start must not re-upload")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("the catch-up is capped, so a long backlog drains over several starts", async () => {
    const home = freshDir("claude-cap")
    const cwd = "/tmp/bonez-session-sync-fixture-repo"
    const slug = "-tmp-bonez-session-sync-fixture-repo"
    seedProjects(home, slug, Array.from({ length: 9 }, (_, i) => `stale-${i}`))

    const dataDir = freshDir("claude-cap-data")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: "current", cwd }))

    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "claude", "session-start", payloadFile], {
      env: {
        CLAUDE_PLUGIN_DATA: dataDir,
        BONEZ_GATEWAY_URL: gateway.url,
        HOME: home,
        USERPROFILE: home,
        BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
      },
    })
    assert.equal(res.status, 0)
    assert.equal(
      gateway.calls.presign.length - before,
      5,
      "CLAUDE_CATCHUP_MAX bounds one start; the rest drain on later starts",
    )
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("the project-directory slug is Claude Code's own naming, not a guess", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    // Derived against all 162 project directories on a real machine. "/" and "." alone matched
    // only 93 of them — "_" flattens to "-" as well, and missing that finds nothing silently.
    assert.equal(mod.claudeProjectSlug("/Users/alex/Projects/acme"), "-Users-alex-Projects-acme")
    assert.equal(
      mod.claudeProjectSlug("/Users/alex/Projects/my_tool_headless"),
      "-Users-alex-Projects-my-tool-headless",
      "underscores flatten to dashes too — observed in ~/.claude/projects",
    )
    assert.equal(
      mod.claudeProjectSlug("/Users/alex/Projects/acme/web-ui/.claude-worktrees/x"),
      "-Users-alex-Projects-acme-web-ui--claude-worktrees-x",
      "a dot-directory yields the doubled dash the real tree shows",
    )
    assert.equal(mod.claudeProjectSlug("/tmp/repo/"), "-tmp-repo")
    assert.equal(mod.claudeProjectSlug(""), null)
    assert.equal(mod.claudeProjectSlug(undefined), null)
  })
})

describe("backfill: the accumulated history a per-start drip can never reach", () => {
  test("sweeps every project directory, not just one workspace", async () => {
    const home = freshDir("claude-backfill")
    for (const [slug, id] of [
      ["-tmp-repo-one", "one-a"],
      ["-tmp-repo-two", "two-a"],
      ["-tmp-repo-three", "three-a"],
    ]) {
      const dir = join(home, ".claude", "projects", slug)
      mkdirSync(dir, { recursive: true })
      cpSync(join(FIXTURES, "claude-transcript.jsonl"), join(dir, `${id}.jsonl`))
    }

    const dataDir = freshDir("claude-backfill-data")
    await install(dataDir, ["--global"])
    const before = gateway.calls.presign.length
    const res = await runCli(["backfill"], {
      env: {
        CLAUDE_PLUGIN_DATA: dataDir,
        BONEZ_GATEWAY_URL: gateway.url,
        HOME: home,
        USERPROFILE: home,
        BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
      },
    })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gateway.calls.presign.length - before, 3, "all three workspaces' history must be swept")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("--dry-run reports the volume and uploads nothing", async () => {
    const home = freshDir("claude-backfill-dry")
    const dir = join(home, ".claude", "projects", "-tmp-repo")
    mkdirSync(dir, { recursive: true })
    for (const id of ["a", "b"]) cpSync(join(FIXTURES, "claude-transcript.jsonl"), join(dir, `${id}.jsonl`))

    const dataDir = freshDir("claude-backfill-dry-data")
    await install(dataDir, ["--global"])
    const before = gateway.calls.presign.length
    const res = await runCli(["backfill", "--dry-run"], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /2/, "must report how much it is about to publish")
    assert.equal(gateway.calls.presign.length, before, "--dry-run must not publish anything")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("--limit bounds a run, and re-running continues where it stopped", async () => {
    const home = freshDir("claude-backfill-resume")
    const dir = join(home, ".claude", "projects", "-tmp-repo")
    mkdirSync(dir, { recursive: true })
    for (const id of ["r1", "r2", "r3"]) cpSync(join(FIXTURES, "claude-transcript.jsonl"), join(dir, `${id}.jsonl`))

    const dataDir = freshDir("claude-backfill-resume-data")
    await install(dataDir, ["--global"])
    const env = {
      CLAUDE_PLUGIN_DATA: dataDir,
      BONEZ_GATEWAY_URL: gateway.url,
      HOME: home,
      USERPROFILE: home,
      BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
    }

    const before = gateway.calls.presign.length
    assert.equal((await runCli(["backfill", "--limit=2"], { env })).status, 0)
    assert.equal(gateway.calls.presign.length - before, 2, "--limit must bound the batch")

    // The interrupt-safety property: what already uploaded is recorded, so a second run picks
    // up only the remainder rather than starting over.
    assert.equal((await runCli(["backfill"], { env })).status, 0)
    assert.equal(gateway.calls.presign.length - before, 3, "the resumed run uploads only what was left")

    assert.equal((await runCli(["backfill"], { env })).status, 0)
    assert.equal(gateway.calls.presign.length - before, 3, "a third run has nothing left to do")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("backfill refuses to run when capture is not installed", async () => {
    const home = freshDir("claude-backfill-noinstall")
    const dataDir = freshDir("claude-backfill-noinstall-data")
    const res = await runCli(["backfill"], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.status, 1, "must not silently do nothing — publishing needs a credential")
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })
})

// ------------------------------------------------------------- the server the person configured

describe("session saving goes to the Bonez server the person configured, whoever runs it", () => {
  // Capture once served Bonez's own servers only. Sign-in, keys and uploads are all the configured server's
  // own (its protected-resource metadata names the authorization server, its pairing mints the key, its import
  // routes take the upload), so a workspace's own Bonez server is served the same way. What is checked: the
  // address is plain https, and a credential goes only to the server it came from.
  for (const [label, env] of [
    ["BONEZ_GATEWAY_URL", { BONEZ_GATEWAY_URL: "https://bonez.example.com" }],
    ["BONEZ_MCP_URL", { BONEZ_MCP_URL: "https://bonez.example.com/mcp" }],
    ["Claude plugin option", { CLAUDE_PLUGIN_OPTION_BONEZ_URL: "https://bonez.example.com", BONEZ_GATEWAY_URL: "https://gateway.bonez.io" }],
  ]) {
    test(`install takes a workspace's own server set via ${label}, and ties the key to it`, async () => {
      const dataDir = freshDir("own-install")
      const res = await runCli(["install", TEST_KEY, "--global"], { env: { CLAUDE_PLUGIN_DATA: dataDir, ...env } })
      assert.equal(res.status, 0, res.stderr)
      assert.match(res.stdout, /Where it goes: https:\/\/bonez\.example\.com /)
      assert.equal(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")).gateway, "https://bonez.example.com")
      rmSync(dataDir, { recursive: true, force: true })
    })
  }

  test("with no server set, the key is tied to Bonez's cloud, as before", async () => {
    const dataDir = freshDir("own-default")
    const home = freshDir("own-default-home")
    const res = await runCli(["install", TEST_KEY, "--global"], {
      env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: dataDir, BONEZ_SESSION_SYNC_DATA: "", BONEZ_GATEWAY_URL: "", BONEZ_MCP_URL: "", CLAUDE_PLUGIN_OPTION_BONEZ_URL: "" },
    })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")).gateway, "https://gateway.bonez.io")
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("an address that is not plain https is refused, before anything is written or sent", async () => {
    for (const url of [
      "http://bonez.example.com",
      "https://someone:secret@bonez.example.com",
      "https://bonez.example.com/some/path",
      "https://bonez.example.com/?next=elsewhere",
      "not a url",
    ]) {
      const dataDir = freshDir("own-refused")
      const res = await runCli(["install", TEST_KEY, "--global"], { env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: url } })
      assert.equal(res.status, 1, `${url} must be refused`)
      assert.match(res.stderr, /refusing `install`/)
      assert.doesNotMatch(res.stderr, /secret/, "the refusal never repeats a password from the address")
      assert.equal(existsSync(join(dataDir, "config.json")), false)
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test("`capture-server <url>` answers the installer: any plain https Bonez server, or this machine", async () => {
    for (const url of ["https://bonez.example.com", "https://bonez.example.com/", "https://gateway.bonez.io", "http://127.0.0.1:8080", "http://localhost:8080"]) {
      assert.equal((await runCli(["capture-server", url])).status, 0, url)
    }
    for (const url of ["http://bonez.example.com", "https://a:b@bonez.example.com", "https://bonez.example.com/x", "", "nope"]) {
      assert.equal((await runCli(["capture-server", url])).status, 1, url)
    }
    // install.sh finds the subcommand by grepping for this exact line.
    assert.match(readFileSync(SCRIPT, "utf8"), /^ {4}case "capture-server":$/m)
  })

  test("a credential goes only to the server it came from; one that does not say, only to Bonez's own", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    const key = (gateway) => ({ enabled: true, apiKey: TEST_KEY, ...(gateway && { gateway }) })
    const own = "https://bonez.example.com"
    assert.equal(mod.signInMismatch(key(own), own), undefined)
    assert.equal(mod.signInMismatch(key(own), "https://BONEZ.example.com:443"), undefined, "the same origin, spelled differently")
    assert.deepEqual(mod.signInMismatch(key(own), "https://gateway.bonez.io"), { signedIn: "bonez.example.com", target: "gateway.bonez.io" })
    assert.deepEqual(mod.signInMismatch(key("https://gateway.bonez.io"), own), { signedIn: "gateway.bonez.io", target: "bonez.example.com" })
    assert.ok(mod.signInMismatch(key(own), "https://bonez.example.com:8443"), "another port is another server")
    // From before keys named their server: capture then only ran against Bonez's own servers.
    for (const target of ["https://gateway.bonez.io", "https://qa.gateway.bonez.io", "http://127.0.0.1:9"]) {
      assert.equal(mod.signInMismatch(key(), target), undefined, target)
    }
    assert.ok(mod.signInMismatch(key(), own))
    const oauth = { enabled: true, oauth: { accessToken: "x", refreshToken: "y", gateway: own } }
    assert.equal(mod.signInMismatch(oauth, own), undefined)
    assert.ok(mod.signInMismatch(oauth, "https://gateway.bonez.io"))
    assert.equal(mod.signInMismatch({ enabled: true }, own), undefined, "no credential: nothing to send")
  })
})

test("off-server uploads require the workspace storage region and the exact named object", async () => {
  const { uploadDestinationAllowed: allowed } = await import("../bin/bonez-session-sync.mjs")
  const gateway = "https://workspace.example", bucket = "workspace-storage", key = "imports/org/user/test.gz"
  const url = `https://s3.eu-west-1.amazonaws.com/${bucket}/${key}`, p = { bucket, key, url, workspace_storage_region: "eu-west-1" }
  assert.ok(allowed(gateway, p))
  assert.ok(allowed(gateway, { ...p, url: `https://${bucket}.${new URL(url).hostname}/${key}` }))
  for (const change of [{ workspace_storage_region: undefined }, { workspace_storage_region: "us-east-1" }, { bucket: "other" }, { key: `${key}x` }, { url: `https://storage.example/${bucket}/${key}` }]) {
    assert.equal(allowed(gateway, { ...p, ...change }), false)
  }
})

describe("a workspace's own Bonez server: connect, live capture and backfill go there, and nowhere else", () => {
  // An https server under a name that is not Bonez's. The spawned CLI resolves that name to the stub here and
  // no other name at all, writing down any it tried: so "nowhere else" includes Bonez's own servers.
  const tls = makeByocTls()
  const skip = tls ? false : "needs openssl to make a throwaway certificate"
  let byoc
  let other
  before(async () => {
    if (!tls) return
    byoc = await startStubGateway({ tls })
    other = await startStubGateway()
  })
  after(async () => {
    await byoc?.close()
    await other?.close()
  })
  const sent = (gw) => gw.calls.pairings.length + gw.calls.pairingResult.length + gw.calls.presign.length + gw.calls.put.length +
    gw.calls.complete.length + gw.calls.start.length + gw.calls.events.length
  // What the installer leaves: Codex's and Cursor's hooks carry no server address of their own.
  const hookEnv = (home) => ({
    ...tls.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "", CODEX_HOME: join(home, ".codex"),
    BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0", BONEZ_GATEWAY_URL: "", BONEZ_MCP_URL: "", CLAUDE_PLUGIN_OPTION_BONEZ_URL: "",
  })
  const store = (home) => join(home, ".bonez", "session-sync")
  const put = (path, ageMs) => {
    mkdirSync(dirname(path), { recursive: true })
    cpSync(join(FIXTURES, "codex-rollout.jsonl"), path)
    const t = new Date(Date.now() - ageMs)
    utimesSync(path, t, t)
  }
  const rollout = (home, id, ageMs) =>
    put(join(home, ".codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T10-00-00-${id}.jsonl`), ageMs)

  // The installer's run against the workspace's server: pairing, the key, the last 14 days.
  async function connectToByoc() {
    for (const k of Object.keys(byoc.calls)) byoc.calls[k].length = 0
    byoc.answers.pairing = { create: 201, steps: ["claimed", "answered"], sessions: { on: true, backfill: true, key: "bnz_byoc_key_1" }, code: "K7QM-4XPA", secret: "s3cret-poll-token" }
    const home = freshDir("byoc")
    rollout(home, "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51", 2 * 86_400_000)
    rollout(home, "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a52", 3 * 86_400_000)
    tls.clearLookups()
    const res = await runCli(["connect", "--opener", "installer"], {
      env: { ...hookEnv(home), BONEZ_GATEWAY_URL: byoc.url, BONEZ_CONNECT_NO_OPEN: "1", BONEZ_CONNECT_POLL_MS: "50", BONEZ_CONNECT_TOOLS: "codex" },
    })
    assert.equal(res.status, 0, res.stderr)
    return home
  }

  test("connect pairs with the workspace's server, keeps the key for it, and adds the recent sessions there", { skip }, async () => {
    const before = sent(other)
    const home = await connectToByoc()
    assert.equal(byoc.calls.pairings.length, 1)
    const cfg = JSON.parse(readFileSync(join(store(home), "config.json"), "utf8"))
    assert.equal(credentialIn(home).token, "bnz_byoc_key_1")
    assert.equal(credentialIn(home).server, byoc.url)
    assert.equal(cfg.apiKey, undefined)
    assert.equal(cfg.gateway, byoc.url)
    assert.equal(JSON.parse(readFileSync(join(store(home), "server.json"), "utf8")).gateway, byoc.url)
    // Backfill: both sessions, each presign → PUT → complete on the workspace's server, with its key.
    assert.equal(byoc.calls.presign.length, 2)
    assert.ok(byoc.calls.presign.every((c) => c.headers.authorization === "Bearer bnz_byoc_key_1"))
    assert.equal(byoc.calls.put.length, 2)
    assert.equal(byoc.calls.complete.length, 2)
    // Redacted on this machine before it left.
    for (const p of byoc.calls.put) assert.ok(!gunzipSync(p.body).toString("utf8").includes(FAKE_GITHUB_TOKEN))
    assert.deepEqual(tls.lookups(), [], "no other server was even looked up")
    assert.equal(sent(other), before)
    rmSync(home, { recursive: true, force: true })
  })

  test("afterwards a hook with no server address of its own saves a session to the workspace's server", { skip }, async () => {
    const home = await connectToByoc()
    const before = byoc.calls.presign.length
    const id = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a53"
    rollout(home, id, 0)
    const payload = join(home, "payload.json")
    writeFileSync(payload, JSON.stringify({ session_id: id, turn_id: "t1", cwd: home, transcript_path: join(home, ".codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T10-00-00-${id}.jsonl`) }))
    tls.clearLookups()
    const res = await runCli(["_upload", "codex", "session-end", payload], { env: hookEnv(home) })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(byoc.calls.presign.length - before, 1)
    assert.equal(byoc.calls.presign.at(-1).headers.authorization, "Bearer bnz_byoc_key_1")
    assert.deepEqual(tls.lookups(), [], "the default (Bonez's cloud) was not even looked up")

    const st = await runCli(["status"], { env: hookEnv(home) })
    assert.match(st.stdout, new RegExp(`gateway: {2}${byoc.url.replaceAll(".", "\\.")} \\(from the Bonez server you installed from\\)`))
    rmSync(home, { recursive: true, force: true })
  })

  test("`backfill` sends to the workspace's server too", { skip }, async () => {
    const home = await connectToByoc()
    rollout(home, "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a54", 86_400_000)
    // Forget what was sent, so backfill has all three to do.
    rmSync(join(store(home), "sync-state.json"), { force: true })
    const before = byoc.calls.presign.length
    tls.clearLookups()
    const res = await runCli(["backfill", "--since-days=14"], { env: hookEnv(home) })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(byoc.calls.presign.length - before, 3)
    assert.deepEqual(tls.lookups(), [])
    rmSync(home, { recursive: true, force: true })
  })

  test("pointed at a server the key is not for, nothing is sent anywhere, Bonez's cloud included", { skip }, async () => {
    const home = await connectToByoc()
    const id = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a55"
    rollout(home, id, 0)
    // `_upload` takes its payload file away once read, so each run gets a fresh one.
    const payload = () => {
      const file = join(home, "payload.json")
      writeFileSync(file, JSON.stringify({ session_id: id, turn_id: "t1", cwd: home, transcript_path: join(home, ".codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T10-00-00-${id}.jsonl`) }))
      return file
    }
    const byocBefore = sent(byoc)
    const otherBefore = sent(other)
    tls.clearLookups()
    for (const env of [
      { BONEZ_GATEWAY_URL: other.url }, // another server named in the environment
      { CLAUDE_PLUGIN_OPTION_BONEZ_URL: "https://gateway.bonez.io" }, // Claude Code's default option
      { BONEZ_MCP_URL: "https://gateway.bonez.io/mcp" },
    ]) {
      const res = await runCli(["_upload", "codex", "session-end", payload()], { env: { ...hookEnv(home), ...env } })
      assert.equal(res.status, 0, res.stderr)
      const bf = await runCli(["backfill", "--since-days=14"], { env: { ...hookEnv(home), ...env } })
      assert.equal(bf.status, 1)
      assert.match(bf.stderr, /signed in to bonez\.byoc\.test:\d+, but the plugin's server address is .*, so nothing uploads/)
    }
    assert.equal(sent(other), otherBefore)
    assert.equal(sent(byoc), byocBefore, "nor to the key's own server, which was not the one named")
    assert.deepEqual(tls.lookups(), [], "Bonez's cloud was not even looked up")
    assert.match(readFileSync(join(store(home), "sync.log"), "utf8"), /not sent — signed in to bonez\.byoc\.test:\d+, but the server address is gateway\.bonez\.io/)
    rmSync(home, { recursive: true, force: true })
  })
})

// ------------------------------------------------------------------- credential store location

describe("credential store: one sign-in shared by all three clients", () => {
  // The bug this guards: the store used to be `CLAUDE_PLUGIN_DATA || <hardcoded ~/.claude
  // path>`. Cursor sets CLAUDE_PROJECT_DIR but NOT CLAUDE_PLUGIN_DATA, so it always took the
  // hardcoded branch — while Claude Code writes to `<plugin>-<marketplace>`, which is only
  // that same path when the marketplace happens to be named "bonez". Any other name and
  // Cursor silently found no credential and captured nothing, with no error anywhere.
  const statusDataDir = (out) => (/hook reads:\s*(.+?)(?: \(|$)/m.exec(out)?.[1] ?? "").trim()

  test("a fresh install with no legacy store lands in the agent-neutral location", async () => {
    const home = freshDir("store-fresh")
    const res = await runCli(["install", TEST_KEY, "--global"], {
      env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "" },
    })
    assert.equal(res.status, 0, res.stderr)
    const st = await runCli(["status"], {
      env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "" },
    })
    assert.match(statusDataDir(st.stdout), /\.bonez[\\/]session-sync$/)
    assert.doesNotMatch(st.stdout, /\.claude/, "a Cursor-only user must not get a ~/.claude directory")
    rmSync(home, { recursive: true, force: true })
  })

  test("an existing legacy store keeps working — a path change must never orphan a credential", async () => {
    const home = freshDir("store-legacy")
    const legacy = join(home, ".claude", "plugins", "data", "bonez-bonez")
    mkdirSync(legacy, { recursive: true })
    writeFileSync(
      join(legacy, "config.json"),
      JSON.stringify({ enabled: true, scope: "global", repos: [], apiKey: TEST_KEY, installedAt: "2026-08-25T00:00:00Z" }),
    )
    const env = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "" }

    // `status` migrates, then reports the NEW location — but the credential survives either way.
    const st = await runCli(["status"], { env })
    assert.match(st.stdout, /enabled/, "the legacy credential must still be found")
    assert.match(st.stdout, /Moved your session-capture credential/)
    assert.match(statusDataDir(st.stdout), /\.bonez[\\/]session-sync$/)

    // The legacy copy stays put: an older build of this script may still be reading it.
    assert.ok(existsSync(join(legacy, "config.json")), "legacy config must not be deleted")
    assert.ok(existsSync(join(home, ".bonez", "session-sync", "config.json")), "migrated copy must exist")
    rmSync(home, { recursive: true, force: true })
  })

  test("the actual bug: Claude Code writes under a non-'bonez' marketplace, Cursor still finds it", async () => {
    const home = freshDir("store-split")
    // Claude Code's data dir is <plugin>-<marketplace>; here the marketplace is "acme".
    const claudeDir = join(home, ".claude", "plugins", "data", "bonez-acme")
    mkdirSync(claudeDir, { recursive: true })
    const claudeEnv = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: claudeDir, BONEZ_SESSION_SYNC_DATA: "" }
    assert.equal((await runCli(["install", TEST_KEY, "--global"], { env: claudeEnv })).status, 0)

    // Cursor's environment: no CLAUDE_PLUGIN_DATA at all.
    const cursorEnv = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "" }
    const st = await runCli(["status"], { env: cursorEnv })
    assert.match(st.stdout, /enabled/, "Cursor must find the credential Claude Code wrote — this is the regression")
    rmSync(home, { recursive: true, force: true })
  })

  test("CLAUDE_PLUGIN_DATA still wins when set, so existing Claude Code installs are untouched", async () => {
    const home = freshDir("store-override")
    const explicit = join(home, "explicit-store")
    const env = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: explicit, BONEZ_SESSION_SYNC_DATA: "" }
    assert.equal((await runCli(["install", TEST_KEY, "--global"], { env })).status, 0)
    const st = await runCli(["status"], { env })
    assert.equal(statusDataDir(st.stdout), explicit)
    rmSync(home, { recursive: true, force: true })
  })
})

// ---------------------------------------------------------------------------- cursor leg

describe("_upload — Cursor leg against the stub gateway", () => {
  test("sessionEnd: agent=cursor in the manifest, roles read off the OUTER record, secret redacted", async () => {
    const dataDir = freshDir("cursor-upload")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(
      payloadFile,
      JSON.stringify({
        hook_event_name: "sessionEnd",
        conversation_id: "cursor-transcript",
        session_id: "some-other-session-id",
        reason: "completed",
        workspace_roots: ["/tmp/bonez-session-sync-fixture-repo"],
        transcript_path: join(FIXTURES, "cursor-transcript.jsonl"),
      }),
    )
    const res = await runCli(["_upload", "cursor", "session-end", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
    })
    assert.equal(res.status, 0)

    const putCall = gateway.calls.put.at(-1)
    const [manifest, conversation] = ndjsonLinesFromGzip(putCall.body)
    assert.deepEqual(manifest.agents, ["cursor"])
    assert.equal(conversation.agent, "cursor")

    // The presign call must declare the same agent — the gateway validates it against its own
    // allow-list, so a mismatch here is refused with a 400.
    assert.equal(gateway.calls.presign.at(-1).body.agent, "cursor")

    // The whole reason parseClaudeFile can't be reused: Cursor puts `role` on the outer record,
    // so a Claude-shaped read labels EVERY message "user". Assert the real split.
    const roles = conversation.messages.map((m) => m.role)
    assert.ok(roles.includes("user"), "user turns preserved")
    assert.ok(roles.includes("assistant"), "assistant turns must NOT collapse into 'user'")
    assert.ok(roles.includes("tool"), "tool_use blocks become tool messages")

    // tool_use and tool_result both land, and the result is linked to its call.
    const call = conversation.messages.find((m) => m.tool === "Grep")
    assert.ok(call, "the tool_use block became a tool message")
    assert.equal(call.toolCallId, "toolu_01")
    const result = conversation.messages.find((m) => m.tool === "result")
    assert.ok(result, "the tool_result block became a result message")
    assert.equal(result.toolResultFor, "toolu_01")

    // Envelope fields Cursor's records omit, recovered from the payload and the file.
    assert.equal(conversation.workspacePath, "/tmp/bonez-session-sync-fixture-repo")
    assert.equal(conversation.title, "Why does the checkout retry twice?")
    assert.ok(conversation.createdAt, "createdAt stands in from the file's birthtime")
    assert.ok(conversation.updatedAt, "updatedAt stands in from the file's mtime")

    // unit_key: the CONVERSATION id, not sessionEnd's session_id — that's what the transcript
    // is filed under and what survives a resume.
    assert.equal(conversation.sessionId, "cursor-transcript")

    const raw = JSON.stringify(conversation)
    assert.ok(!raw.includes(FAKE_GITHUB_TOKEN))
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("no transcript_path in the payload: falls back to CURSOR_TRANSCRIPT_PATH, then to a walk of ~/.cursor/projects", async () => {
    const fakeHome = freshDir("cursor-home")
    const convoId = "cursor-transcript"
    const dir = join(fakeHome, ".cursor", "projects", "Users-someone-repo", "agent-transcripts", convoId)
    mkdirSync(dir, { recursive: true })
    cpSync(join(FIXTURES, "cursor-transcript.jsonl"), join(dir, `${convoId}.jsonl`))

    const dataDir = freshDir("cursor-walk")
    await install(dataDir, ["--global"])
    const payloadFile = join(dataDir, "payload.json")
    // transcript_path deliberately absent — Cursor documents it as nullable.
    writeFileSync(payloadFile, JSON.stringify({ hook_event_name: "sessionEnd", conversation_id: convoId }))

    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "cursor", "session-end", payloadFile], {
      env: {
        CLAUDE_PLUGIN_DATA: dataDir,
        BONEZ_GATEWAY_URL: gateway.url,
        HOME: fakeHome,
        CURSOR_PROJECT_DIR: "/tmp/bonez-session-sync-fixture-repo",
      },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before + 1, "resolved the transcript from disk and uploaded")

    const [, conversation] = ndjsonLinesFromGzip(gateway.calls.put.at(-1).body)
    // CURSOR_PROJECT_DIR is the documented always-present fallback for the workspace root.
    assert.equal(conversation.workspacePath, "/tmp/bonez-session-sync-fixture-repo")

    rmSync(fakeHome, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("repo scope: a Cursor conversation outside the allow-listed repos is not uploaded", async () => {
    const dataDir = freshDir("cursor-scope")
    // Scope to a repo the payload's workspace root is NOT under.
    await install(dataDir, ["--repo", "/tmp/some-other-repo"])
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(
      payloadFile,
      JSON.stringify({
        hook_event_name: "sessionEnd",
        conversation_id: "cursor-transcript",
        workspace_roots: ["/tmp/not-the-allow-listed-one"],
        transcript_path: join(FIXTURES, "cursor-transcript.jsonl"),
      }),
    )
    const before = gateway.calls.presign.length
    const res = await runCli(["_upload", "cursor", "session-end", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
    })
    assert.equal(res.status, 0)
    assert.equal(gateway.calls.presign.length, before, "out-of-scope conversation must not upload")
    rmSync(dataDir, { recursive: true, force: true })
  })
})

// ---------------------------------------------------------------------------- real transcript

describe("real transcript from ~/.cursor/projects/", () => {
  test("a genuine Cursor transcript parses with a real role split and a non-empty title", async () => {
    const projects = join(process.env.HOME, ".cursor", "projects")
    let found
    try {
      for (const d of readdirSync(projects, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const at = join(projects, d.name, "agent-transcripts")
        if (!existsSync(at)) continue
        for (const c of readdirSync(at, { withFileTypes: true })) {
          if (!c.isDirectory()) continue
          const f = join(at, c.name, `${c.name}.jsonl`)
          // Skip the degenerate giants: Cursor inlines whole websearch payloads into a single
          // record, and some transcripts run to tens of MB. Nothing here needs a big one.
          if (existsSync(f) && statSync(f).size > 2_000 && statSync(f).size < 2_000_000) {
            found = f
            break
          }
        }
        if (found) break
      }
    } catch {
      /* no ~/.cursor at all on this machine */
    }
    if (!found) {
      // Not a failure: CI runners have no Cursor history. The fixture-based tests above are the
      // real contract; this one is an extra check against the format actually on disk today.
      return
    }

    const mod = await import("../bin/bonez-session-sync.mjs")
    const { Scrubber } = await import("../bin/vendor/agent-import.bundle.mjs")
    const conv = mod.parseCursorFile(found, new Scrubber(), [], "global", "/tmp/whatever")
    assert.ok(conv, `parseCursorFile returned null for a real transcript: ${found}`)
    assert.equal(conv.agent, "cursor")
    assert.ok(conv.messages.length > 0)
    const roles = new Set(conv.messages.map((m) => m.role))
    assert.ok(roles.has("assistant"), `every role collapsed to ${[...roles]} — the outer-record role read regressed`)
    assert.ok(conv.sessionId && conv.sessionId !== found, "sessionId is the conversation id, not the path")
  })
})

describe("real transcript from ~/.claude/projects/", () => {
  test("a genuine transcript, copied and salted with a planted secret, uploads with the secret redacted", async () => {
    const projectsDir = join(process.env.HOME, ".claude", "projects")
    let glob = []
    try {
      glob = readdirSync(projectsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .flatMap((d) => {
          const dir = join(projectsDir, d.name)
          try {
            return readdirSync(dir)
              .filter((f) => f.endsWith(".jsonl"))
              .map((f) => join(dir, f))
          } catch {
            return []
          }
        })
    } catch {
      glob = []
    }
    // Environment-dependent: skip gracefully if this machine has no real Claude Code history.
    if (glob.length === 0) {
      console.log("  (skipped — no ~/.claude/projects/**/*.jsonl found on this machine)")
      return
    }
    const real = glob.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]

    const dataDir = freshDir("real-transcript")
    await install(dataDir, ["--global"])
    const copy = join(dataDir, "real-copy.jsonl")
    cpSync(real, copy)
    const secret = ["sk", "live", "ZZZZYYYYXXXXWWWWVVVVUUUU"].join("_")
    writeFileSync(
      copy,
      `${readFileSync(copy, "utf8")}\n{"type":"user","timestamp":"2026-08-24T12:00:00.000Z","message":{"role":"user","content":"planted for the test — do not use: ${secret}"}}\n`,
    )
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: "real-transcript-copy", transcript_path: copy }))

    const res = await runCli(["_upload", "claude", "session-end", payloadFile], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
    })
    assert.equal(res.status, 0)
    const putCall = gateway.calls.put.at(-1)
    const [, conversation] = ndjsonLinesFromGzip(putCall.body)
    const raw = JSON.stringify(conversation)
    assert.doesNotMatch(raw, new RegExp(secret))
    assert.ok(conversation.messages.length > 0)

    rmSync(dataDir, { recursive: true, force: true })
  })
})

// ---------------------------------------------------------------------------- hook fast path

describe("hook — wall time and invisibility", () => {
  test("hook claude session-end: fast, silent, exit 0, and really spawns the background upload", async () => {
    const dataDir = freshDir("hook-claude")
    await install(dataDir, ["--global"])
    const res = await runCli(["hook", "claude", "session-end"], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
      input: JSON.stringify({
        session_id: "hook-fast-path",
        transcript_path: join(FIXTURES, "claude-transcript.jsonl"),
        cwd: "/tmp/bonez-session-sync-fixture-repo",
        hook_event_name: "SessionEnd",
        reason: "other",
      }),
    })
    assert.equal(res.status, 0)
    assert.equal(res.stdout, "")
    assert.equal(res.stderr, "")
    assert.equal(res.hookNetwork, "", "the hook did only local work: it made no network call of its own")

    // The local dedup key is the parsed conversation's own sessionId — for Claude that's the
    // transcript FILE's basename (here, the fixture's "claude-transcript"), which happens to
    // differ from the "hook-fast-path" id this payload uses (a real hook's transcript_path and
    // session_id always agree; this fixture is reused as-is across tests for its content, not
    // its filename).
    await waitFor(() => {
      // The background writer is a separate process; a poll can catch sync-state.json between
      // its open() and write() (a torn read), so a parse failure here means "not ready yet",
      // not "broken" — keep polling instead of throwing.
      if (!existsSync(join(dataDir, "sync-state.json"))) return false
      try {
        return JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))["claude-transcript"]
      } catch {
        return false
      }
    })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("hook cursor session-end: fast, silent, exit 0, and really spawns the background upload", async () => {
    const dataDir = freshDir("hook-cursor")
    await install(dataDir, ["--global"])
    const res = await runCli(["hook", "cursor", "session-end"], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
      input: JSON.stringify({
        hook_event_name: "sessionEnd",
        conversation_id: "cursor-transcript",
        session_id: "cursor-session-id",
        reason: "completed",
        duration_ms: 45000,
        workspace_roots: ["/tmp/bonez-session-sync-fixture-repo"],
        transcript_path: join(FIXTURES, "cursor-transcript.jsonl"),
      }),
    })
    assert.equal(res.status, 0)
    assert.equal(res.stdout, "")
    assert.equal(res.stderr, "")
    assert.equal(res.hookNetwork, "", "the hook did only local work: it made no network call of its own")

    await waitFor(() => {
      if (!existsSync(join(dataDir, "sync-state.json"))) return false
      try {
        return JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8"))["cursor-transcript"]
      } catch {
        return false
      }
    })
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("hook codex session-end: fast, silent, exit 0", async () => {
    const dataDir = freshDir("hook-codex")
    await install(dataDir, ["--global"])
    const res = await runCli(["hook", "codex", "session-end"], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url },
      input: JSON.stringify({
        session_id: "hook-fast-path-codex",
        turn_id: "t1",
        cwd: "/tmp/x",
        transcript_path: join(FIXTURES, "codex-rollout.jsonl"),
      }),
    })
    assert.equal(res.status, 0)
    assert.equal(res.stdout, "")
    assert.equal(res.stderr, "")
    assert.equal(res.hookNetwork, "", "the hook did only local work: it made no network call of its own")
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("never prints, never fails, regardless of what goes wrong", async () => {
    const dataDir = freshDir("hook-invisible")

    // Not installed at all.
    let res = await runCli(["hook", "claude", "session-end"], { env: { CLAUDE_PLUGIN_DATA: dataDir }, input: "{}" })
    assert.deepEqual([res.status, res.stdout, res.stderr], [0, "", ""])

    await install(dataDir, ["--global"])

    // Garbage stdin.
    res = await runCli(["hook", "claude", "session-end"], { env: { CLAUDE_PLUGIN_DATA: dataDir }, input: "not json at all {{{" })
    assert.deepEqual([res.status, res.stdout, res.stderr], [0, "", ""])

    // No stdin at all.
    res = await runCli(["hook", "claude", "session-end"], { env: { CLAUDE_PLUGIN_DATA: dataDir }, input: "" })
    assert.deepEqual([res.status, res.stdout, res.stderr], [0, "", ""])

    // Kill switch.
    res = await runCli(["hook", "claude", "session-end"], {
      env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_SESSION_SYNC: "0" },
      input: JSON.stringify({ session_id: "x", transcript_path: join(FIXTURES, "claude-transcript.jsonl") }),
    })
    assert.deepEqual([res.status, res.stdout, res.stderr], [0, "", ""])

    // Unknown agent/event.
    res = await runCli(["hook", "not-an-agent", "session-end"], { env: { CLAUDE_PLUGIN_DATA: dataDir }, input: "{}" })
    assert.deepEqual([res.status, res.stdout, res.stderr], [0, "", ""])

    rmSync(dataDir, { recursive: true, force: true })
  })
})

test("an empty host data directory uses the configured shared store, while a host opt-out wins", async () => {
  const home = freshDir("shared-login")
  const host = join(home, "empty-host")
  const shared = join(home, ".bonez", "session-sync")
  mkdirSync(host, { recursive: true })
  const env = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: host, BONEZ_SESSION_SYNC_DATA: "" }
  try {
    assert.equal((await runCli(["install", TEST_KEY, "--global"], {
      env: { ...env, CLAUDE_PLUGIN_DATA: "" },
    })).status, 0)
    assert.ok((await runCli(["status"], { env })).stdout.includes(shared))
    writeFileSync(join(host, "config.json"), JSON.stringify({ enabled: false }))
    assert.match((await runCli(["status"], { env })).stdout, /disabled/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------- live session

describe("live session: start once, then repository-relative reads and edits", () => {
  // A Git checkout whose origin is acme/api, with two files in it and one file outside it.
  const makeRepo = (origin = "https://github.com/acme/api.git") => {
    const repo = freshDir("live-repo")
    for (const args of [["init", "-q"], ["remote", "add", "origin", origin]]) {
      assert.equal(spawnSync("git", args, { cwd: repo }).status, 0)
    }
    mkdirSync(join(repo, "src"))
    writeFileSync(join(repo, "src", "a.py"), "a = 1\n")
    writeFileSync(join(repo, "src", "b.py"), "b = 1\n")
    const outside = join(freshDir("live-outside"), "notes.txt")
    writeFileSync(outside, "private\n")
    return { repo, outside }
  }
  const forId = (route, id) => gateway.calls[route].filter((c) => c.headers["x-bonez-session"] === id)
  const logOf = (dataDir) => (existsSync(join(dataDir, "sync.log")) ? readFileSync(join(dataDir, "sync.log"), "utf8") : "")
  const hook = (dataDir, agent, event, payload) =>
    runCli(["hook", agent, event], { env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url }, input: JSON.stringify(payload) })
  // The start worker has finished once its catch-up line is logged (announce runs before it).
  const started = (dataDir, agent) => waitFor(() => logOf(dataDir).includes(`upload: ${agent} session-start`))
  // The drain worker has finished once its lock is gone and nothing is left spooled.
  const drained = (dataDir, id) => waitFor(() => !existsSync(join(dataDir, "presence", `${id}.lock`)) &&
    !existsSync(join(dataDir, "presence", `${id}.ndjson`)))

  test("claude: one start with the header, the repository and no title; a read and an edit; nothing for a file outside", async () => {
    const { repo, outside } = makeRepo()
    const dataDir = freshDir("live-claude")
    await install(dataDir, ["--repo", repo])
    const id = "live-claude-1"
    const start = { hook_event_name: "SessionStart", session_id: id, cwd: repo, source: "startup" }
    await hook(dataDir, "claude", "session-start", start)
    await started(dataDir, "claude")
    await hook(dataDir, "claude", "session-start", { ...start, source: "resume" })
    await waitFor(() => logOf(dataDir).split("upload: claude session-start").length === 3)

    const starts = forId("start", id)
    assert.equal(starts.length, 1)
    assert.deepEqual(starts[0].body, { surface: "claude-code", repo: "acme/api" })
    assert.equal(starts[0].headers.authorization, `Bearer ${TEST_KEY}`)

    const touch = (tool_name, file_path) =>
      hook(dataDir, "claude", "tool-use", { hook_event_name: "PostToolUse", session_id: id, cwd: repo, tool_name, tool_input: { file_path, content: "SECRET" } })
    symlinkSync(outside, join(repo, "src", "link.txt"))
    const escapes = [["Read", outside], ["Read", join(repo, "src", "link.txt")], ["Edit", "src/../../escape.py"], ["Read", join(repo, "..", "x.py")]]
    for (const [tool, file] of [["Read", join(repo, "src", "a.py")], ["Edit", "src/b.py"], ...escapes]) {
      const res = await touch(tool, file)
      assert.equal(res.status, 0)
      assert.equal(res.stdout, "")
      assert.equal(res.stderr, "")
      assert.equal(res.hookNetwork, "", "the hook did only local work: it made no network call of its own")
    }
    await waitFor(() => forId("events", id).length)
    await drained(dataDir, id)
    const events = forId("events", id).flatMap((c) => c.body.events)
    assert.deepEqual(events.map((e) => [e.tool, e.args]), [["read", { path: "acme/api/src/a.py" }], ["edit", { path: "acme/api/src/b.py" }]])
    assert.ok(events.every((e) => !Number.isNaN(Date.parse(e.at))))
    assert.doesNotMatch(JSON.stringify(forId("events", id)), /SECRET|private|notes\.txt/)
  })

  test("cursor: start with surface cursor and the conversation id; a relative edit resolves against the workspace", async () => {
    const { repo } = makeRepo()
    const dataDir = freshDir("live-cursor")
    await install(dataDir, ["--global"])
    const id = "live-cursor-convo"
    await hook(dataDir, "cursor", "session-start", { hook_event_name: "sessionStart", conversation_id: id, session_id: "other", workspace_roots: [repo] })
    await started(dataDir, "cursor")
    assert.deepEqual(forId("start", id).map((c) => c.body), [{ surface: "cursor", repo: "acme/api" }])
    await hook(dataDir, "cursor", "tool-use", { hook_event_name: "postToolUse", conversation_id: id, workspace_roots: [repo], tool_name: "Write", tool_input: { file_path: "src/a.py" } })
    await waitFor(() => forId("events", id).length)
    assert.deepEqual(forId("events", id)[0].body.events.map((e) => [e.tool, e.args.path]), [["write", "acme/api/src/a.py"]])
  })

  test("capture off, or the repository out of scope: nothing is sent", async () => {
    const { repo } = makeRepo()
    const off = freshDir("live-off")
    await install(off, ["--global"])
    assert.equal((await runCli(["disable"], { env: { CLAUDE_PLUGIN_DATA: off } })).status, 0)
    const elsewhere = freshDir("live-scope")
    await install(elsewhere, ["--repo", freshDir("live-other-repo")])

    for (const [dataDir, id] of [[off, "live-off-1"], [elsewhere, "live-scope-1"]]) {
      await hook(dataDir, "claude", "session-start", { hook_event_name: "SessionStart", session_id: id, cwd: repo })
      await hook(dataDir, "claude", "tool-use", { hook_event_name: "PostToolUse", session_id: id, cwd: repo, tool_name: "Edit", tool_input: { file_path: join(repo, "src", "a.py") } })
    }
    await started(elsewhere, "claude") // the disabled install never spawns a worker at all
    await new Promise((r) => setTimeout(r, 1500)) // longer than a drain's batch wait
    for (const id of ["live-off-1", "live-scope-1"]) {
      assert.equal(forId("start", id).length, 0, id)
      assert.equal(forId("events", id).length, 0, id)
    }
    assert.ok(!existsSync(join(off, "presence")) && !existsSync(join(elsewhere, "presence")))
  })

  test("a 403 on start (an older gateway) stops every further call for that session", async () => {
    const { repo } = makeRepo()
    const dataDir = freshDir("live-403")
    await install(dataDir, ["--global"])
    const id = "live-403-1"
    gateway.answers.start = 403
    try {
      await hook(dataDir, "claude", "session-start", { hook_event_name: "SessionStart", session_id: id, cwd: repo })
      await started(dataDir, "claude")
    } finally {
      gateway.answers.start = 200
    }
    assert.equal(forId("start", id).length, 1)
    assert.match(logOf(dataDir), /presence: start session=live-403-1 agent=claude failed — HTTP 403/)
    await hook(dataDir, "claude", "tool-use", { hook_event_name: "PostToolUse", session_id: id, cwd: repo, tool_name: "Read", tool_input: { file_path: join(repo, "src", "a.py") } })
    await hook(dataDir, "claude", "session-start", { hook_event_name: "SessionStart", session_id: id, cwd: repo, source: "resume" })
    await waitFor(() => logOf(dataDir).split("upload: claude session-start").length === 3)
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(forId("start", id).length, 1)
    assert.equal(forId("events", id).length, 0)
  })

  const recall = (dataDir, host, payload) => {
    const r = spawnSync(process.execPath, [join(REPO_ROOT, "bin", "bonez-recall-hook.mjs"), host], {
      encoding: "utf8", input: JSON.stringify(payload),
      env: { ...process.env, HOME: SANDBOX_HOME, USERPROFILE: SANDBOX_HOME, BONEZ_SESSION_SYNC_DATA: dataDir },
    })
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    return host === "cursor" ? out.additional_context : out.hookSpecificOutput.additionalContext
  }

  test("outside a Git checkout: global scope announces with no repository; repo scope does not, and says why", async () => {
    const folder = freshDir("live-workspace-root") // a folder of several repositories, not one itself
    writeFileSync(join(folder, "notes.md"), "x\n")
    const global = freshDir("live-noscope-global")
    await install(global, ["--global"])
    const id = "live-norepo-1"
    await hook(global, "claude", "session-start", { hook_event_name: "SessionStart", session_id: id, cwd: folder })
    await started(global, "claude")
    assert.deepEqual(forId("start", id).map((c) => c.body), [{ surface: "claude-code" }])
    assert.deepEqual(JSON.parse(readFileSync(join(global, "presence", `${id}.json`), "utf8")), { repo: null })
    // No repository to be relative to, so file touches are not sent.
    await hook(global, "claude", "tool-use", { hook_event_name: "PostToolUse", session_id: id, cwd: folder, tool_name: "Edit", tool_input: { file_path: join(folder, "notes.md") } })
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(forId("events", id).length, 0)

    const scoped = freshDir("live-noscope-repo")
    await install(scoped, ["--repo", freshDir("live-listed-repo")])
    await hook(scoped, "claude", "session-start", { hook_event_name: "SessionStart", session_id: "live-norepo-2", cwd: folder })
    await started(scoped, "claude")
    assert.equal(forId("start", "live-norepo-2").length, 0)
    assert.match(logOf(scoped), /presence: start session=live-norepo-2 agent=claude not announced — the folder is outside the capture scope/)
  })

  test("recall text names the session only once its start succeeded; otherwise it is unchanged", async () => {
    const { repo } = makeRepo()
    const dataDir = freshDir("live-recall")
    await install(dataDir, ["--global"])
    const cases = [
      ["claude", { hook_event_name: "SessionStart", session_id: "live-recall-1", cwd: repo }],
      ["claude", { hook_event_name: "PostToolUse", session_id: "live-recall-1", cwd: repo, tool_name: "Read", tool_input: { file_path: join(repo, "src", "a.py") } }],
      ["cursor", { hook_event_name: "postToolUse", conversation_id: "live-recall-1", workspace_roots: [repo], tool_name: "Edit", tool_input: { file_path: join(repo, "src", "a.py") } }],
    ]
    const before = cases.map(([host, payload]) => recall(dataDir, host, payload))
    for (const text of before) assert.doesNotMatch(text, /live-recall-1|"dedupe_key"/)
    gateway.answers.start = 403
    try {
      await hook(dataDir, "claude", "session-start", cases[0][1])
      await started(dataDir, "claude")
    } finally {
      gateway.answers.start = 200
    }
    assert.deepEqual(cases.map(([host, payload]) => recall(dataDir, host, payload)), before, "a refused start keeps the text")

    rmSync(join(dataDir, "presence"), { recursive: true, force: true })
    await hook(dataDir, "claude", "session-start", { ...cases[0][1], source: "resume" })
    await waitFor(() => existsSync(join(dataDir, "presence", "live-recall-1.json")))
    const note = ' This session\'s id is "live-recall-1". Pass "dedupe_key": "live-recall-1" to every recall_memories call. An Active sessions row or session_activity that carries this id is this session itself, not overlapping work.'
    // The seed call the session start asks for carries the id too; file guidance names no call, so it only gains the note.
    const named = (t) => t.replace('"message":"<the task in one sentence>"}', '"message":"<the task in one sentence>","dedupe_key":"live-recall-1"}')
    assert.match(named(before[0]), /"repo":"acme\/api","message":"<the task in one sentence>","dedupe_key":"live-recall-1"\} once/)
    assert.deepEqual(cases.map(([host, payload]) => recall(dataDir, host, payload)), before.map((t) => named(t) + note))
    // A Codex session is known by its rollout stem; a payload with no rollout names no session.
    const codex = { hook_event_name: "SessionStart", session_id: "live-recall-1", cwd: repo }
    assert.doesNotMatch(recall(dataDir, "codex", codex), /live-recall-1/)
  })

  test("codex: announced under its rollout stem, the id its upload is filed under; apply_patch touches the files it names", async () => {
    const { repo, outside } = makeRepo()
    const dataDir = freshDir("live-codex")
    await install(dataDir, ["--global"])
    const home = freshDir("live-codex-home")
    const uuid = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a70"
    const id = `rollout-2026-11-24T09-00-00-${uuid}`
    const rollout = join(home, ".codex", "sessions", "2026", "11", "24", `${id}.jsonl`)
    mkdirSync(dirname(rollout), { recursive: true })
    cpSync(join(FIXTURES, "codex-rollout-v2.jsonl"), rollout)
    const env = { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, HOME: home, USERPROFILE: home, BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0" }
    const codexHook = (event, payload) =>
      runCli(["hook", "codex", event], { env, input: JSON.stringify({ session_id: uuid, transcript_path: rollout, cwd: repo, ...payload }) })

    await codexHook("session-start", { hook_event_name: "SessionStart", source: "startup" })
    await started(dataDir, "codex")
    assert.deepEqual(forId("start", id).map((c) => c.body), [{ surface: "codex", repo: "acme/api" }])
    assert.equal(forId("start", uuid).length, 0, "never under the bare UUID, which no upload uses")

    const patch = [
      "*** Begin Patch", "*** Update File: src/a.py", "@@", "-a = 1", "+a = 2", "*** Add File: src/c.py", "+c = 1",
      "*** Delete File: src/b.py", `*** Update File: ${outside}`, "@@", "-private", "+x", "*** End Patch", "",
    ].join("\n")
    const res = await codexHook("tool-use", { hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { command: patch } })
    assert.equal(res.stdout, "")
    assert.equal(res.hookNetwork, "", "the hook did only local work: it made no network call of its own")
    await waitFor(() => forId("events", id).length)
    await drained(dataDir, id)
    assert.deepEqual(forId("events", id).flatMap((c) => c.body.events).map((e) => [e.tool, e.args.path]),
      [["edit", "acme/api/src/a.py"], ["write", "acme/api/src/c.py"]])

    // The recall hook gives the patch's first file as the ref, and names the session by the same id.
    const out = spawnSync(process.execPath, [join(REPO_ROOT, "bin", "bonez-recall-hook.mjs"), "codex"], {
      encoding: "utf8", env: { ...process.env, HOME: SANDBOX_HOME, USERPROFILE: SANDBOX_HOME, BONEZ_SESSION_SYNC_DATA: dataDir },
      input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: uuid, transcript_path: rollout, cwd: repo, tool_name: "apply_patch", tool_input: { command: patch } }),
    })
    const context = JSON.parse(out.stdout).hookSpecificOutput.additionalContext
    assert.match(context, /File ref \(data\): "acme\/api\/src\/a\.py"/)
    assert.ok(context.includes(`Pass "dedupe_key": "${id}" to every recall_memories call.`), context)

    // The end uploads under that same id, forgets the presence, and sync-state keys it by the UUID.
    const puts = gateway.calls.put.length
    await codexHook("session-end", { hook_event_name: "SessionEnd", reason: "other" })
    assert.ok(!existsSync(join(dataDir, "presence", `${id}.json`)))
    await waitFor(() => gateway.calls.put.length > puts)
    const [, conversation] = ndjsonLinesFromGzip(gateway.calls.put.at(-1).body)
    assert.equal(conversation.sessionId, id)
    const state = () => (existsSync(join(dataDir, "sync-state.json")) ? JSON.parse(readFileSync(join(dataDir, "sync-state.json"), "utf8")) : {})
    await waitFor(() => state()[uuid])
    assert.deepEqual(Object.keys(state()), [uuid])
  })

  test("a 404 or 409 on events refuses the session: one failed call, not one per burst", async () => {
    for (const status of [404, 409]) {
      const { repo } = makeRepo()
      const dataDir = freshDir(`live-${status}`)
      await install(dataDir, ["--global"])
      const id = `live-events-${status}`
      await hook(dataDir, "claude", "session-start", { hook_event_name: "SessionStart", session_id: id, cwd: repo })
      await started(dataDir, "claude")
      gateway.answers.events = status
      try {
        const touch = () => hook(dataDir, "claude", "tool-use", { hook_event_name: "PostToolUse", session_id: id, cwd: repo, tool_name: "Edit", tool_input: { file_path: join(repo, "src", "a.py") } })
        await touch()
        await waitFor(() => forId("events", id).length)
        await drained(dataDir, id)
        await touch()
        await new Promise((r) => setTimeout(r, 1500))
      } finally {
        gateway.answers.events = 200
      }
      assert.equal(forId("events", id).length, 1, String(status))
      assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "presence", `${id}.json`), "utf8")), { refused: status })
    }
  })

  test("origin: an ssh URL with a port gives owner/name; a URL with credentials sends no repository", async () => {
    const dataDir = freshDir("live-origin")
    await install(dataDir, ["--global"])
    for (const [origin, id, want] of [
      ["ssh://git@git.example.com:2222/acme/api.git", "live-origin-port", [{ surface: "claude-code", repo: "acme/api" }]],
      ["https://github.com:8443/acme/api.git", "live-origin-https-port", [{ surface: "claude-code", repo: "acme/api" }]],
      // The credentials never leave; the session is announced with no repository.
      ["https://someone:tok@github.com/acme/api.git", "live-origin-creds", [{ surface: "claude-code" }]],
    ]) {
      const { repo } = makeRepo(origin)
      const lines = logOf(dataDir).split("upload: claude session-start").length
      await hook(dataDir, "claude", "session-start", { hook_event_name: "SessionStart", session_id: id, cwd: repo })
      await waitFor(() => logOf(dataDir).split("upload: claude session-start").length > lines)
      assert.deepEqual(forId("start", id).map((c) => c.body), want, origin)
    }
  })

  test("a server the key is not for gets neither call", async () => {
    const { repo } = makeRepo()
    const dataDir = freshDir("live-foreign")
    await install(dataDir, ["--global"])
    const fetchLog = join(dataDir, "fetch.log")
    writeFileSync(fetchLog, "")
    const env = {
      CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: "https://bonez.example.com",
      NODE_OPTIONS: `--import=${join(HERE, "lib", "record-fetch.mjs")}`, BONEZ_TEST_FETCH_LOG: fetchLog,
    }
    const id = "live-foreign-1"
    await runCli(["hook", "claude", "session-start"], { env, input: JSON.stringify({ hook_event_name: "SessionStart", session_id: id, cwd: repo }) })
    await started(dataDir, "claude")
    assert.ok(!existsSync(join(dataDir, "presence", `${id}.json`)))
    // An announced session whose gateway setting then changes: the drain worker refuses too.
    mkdirSync(join(dataDir, "presence"), { recursive: true })
    writeFileSync(join(dataDir, "presence", `${id}.json`), JSON.stringify({ repo: "acme/api", root: realpathSync(repo) }))
    await runCli(["hook", "claude", "tool-use"], { env, input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: id, cwd: repo, tool_name: "Edit", tool_input: { file_path: join(repo, "src", "a.py") } }) })
    await drained(dataDir, id)
    assert.equal(readFileSync(fetchLog, "utf8"), "")
  })

  test("the drain lock: one holder at a time, a stale one is taken over, two workers at once send each touch once", async () => {
    const dataDir = freshDir("live-lock")
    mkdirSync(join(dataDir, "presence"), { recursive: true })
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { utimesSync } from "node:fs"
      const { takePresenceLock } = await import(${JSON.stringify(SCRIPT)})
      const a = takePresenceLock("lk"), b = takePresenceLock("lk")
      const old = new Date(Date.now() - 120_000)
      utimesSync(${JSON.stringify(join(dataDir, "presence", "lk.lock"))}, old, old)
      console.log(JSON.stringify([a, b, takePresenceLock("lk")]))`], {
      encoding: "utf8", env: { ...process.env, HOME: SANDBOX_HOME, BONEZ_SESSION_SYNC_DATA: dataDir },
    })
    assert.deepEqual(JSON.parse(probe.stdout), [true, false, true], probe.stderr)

    await install(dataDir, ["--global"])
    const id = "live-lock-2"
    writeFileSync(join(dataDir, "presence", `${id}.json`), JSON.stringify({ repo: "acme/api", root: "/nowhere" }))
    const at = new Date().toISOString()
    writeFileSync(join(dataDir, "presence", `${id}.ndjson`),
      ["a", "b", "c"].map((f) => JSON.stringify({ tool: "edit", args: { path: `acme/api/${f}.py` }, at })).join("\n") + "\n")
    const env = { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url }
    await Promise.all([runCli(["_presence", id], { env }), runCli(["_presence", id], { env })])
    assert.deepEqual(forId("events", id).flatMap((c) => c.body.events.map((e) => e.args.path)).sort(),
      ["acme/api/a.py", "acme/api/b.py", "acme/api/c.py"])
  })

  test("session end forgets the session; session start sweeps presence files older than three days", async () => {
    const { repo } = makeRepo()
    const dataDir = freshDir("live-end")
    await install(dataDir, ["--global"])
    const id = "live-end-1"
    await hook(dataDir, "claude", "session-start", { hook_event_name: "SessionStart", session_id: id, cwd: repo })
    await waitFor(() => existsSync(join(dataDir, "presence", `${id}.json`)))
    const old = join(dataDir, "presence", "crashed-long-ago.json")
    writeFileSync(old, "{}")
    utimesSync(old, new Date(Date.now() - 4 * 86_400_000), new Date(Date.now() - 4 * 86_400_000))
    await hook(dataDir, "claude", "session-end", { hook_event_name: "SessionEnd", session_id: id, cwd: repo, transcript_path: join(FIXTURES, "claude-transcript.jsonl") })
    assert.ok(!existsSync(join(dataDir, "presence", `${id}.json`)))
    await hook(dataDir, "claude", "session-start", { hook_event_name: "SessionStart", session_id: "live-end-2", cwd: repo })
    await waitFor(() => existsSync(join(dataDir, "presence", "live-end-2.json")))
    assert.ok(!existsSync(old))
  })
})

// ---------------------------------------------------------------------------- capture says when it is off

describe("capture says when it is set up but not working", () => {
  const PERSON = /^\{"systemMessage":"Bonez session capture .*Run `node \\".*bonez-session-sync\.mjs\\" status` for details\."\}$/
  const homeWith = (prefix) => {
    const home = freshDir(prefix)
    return { home, env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "", BONEZ_GATEWAY_URL: gateway.url } }
  }
  const start = (env, cwd = "/tmp/bonez-capture-health") =>
    runCli(["hook", "claude", "session-start"], { env, input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "now", cwd, source: "startup" }) })
  const store = (home) => join(home, ".bonez", "session-sync")
  const readJsonOr = (path) => JSON.parse(readFileSync(path, "utf8"))
  const installed = async (home, env, extra = {}) => {
    mkdirSync(store(home), { recursive: true })
    writeFileSync(join(store(home), "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [], apiKey: TEST_KEY, installedAt: "2026-08-01T00:00:00Z", ...extra }))
  }

  test("a rejected computer sign-in never falls back to legacy OAuth; reconnect keeps repo opt-in", async () => {
    const { home, env } = homeWith("mixed-signins")
    const denied = await startStubOAuth({ denyWith: "unauthorized" })
    const login = await startStubOAuth({ pendingPolls: 0 })
    try {
      env.BONEZ_GATEWAY_URL = denied.url
      const settings = { enabled: true, scope: "repo", repos: [home] }
      mkdirSync(store(home), { recursive: true })
      const config = join(store(home), "config.json")
      const file = join(home, ".bonez", "credentials.json")
      writeFileSync(config, JSON.stringify({ ...settings, oauth: { gateway: denied.url, clientId: "old-client", accessToken: "old-access", refreshToken: "old-refresh" } }))
      writeFileSync(file, JSON.stringify({ version: 1, server: denied.url, client_id: "shared-client", token: "shared-access", refresh_token: "shared-refresh",
        expires_at: new Date(0).toISOString(), scopes: ["bonez:sessions"], session_saving: true }))
      const results = await Promise.all([1, 2, 3].map(() => runCli(["status"], { env })))
      assert.deepEqual(readJsonOr(config), settings)
      assert.equal(denied.calls.token.length, 1)
      assert.equal(denied.calls.token[0].client_id, "shared-client")
      assert.equal(denied.calls.token[0].refresh_token, "shared-refresh")
      assert.equal(readJsonOr(file).reconnect_required, true)
      for (const r of results) assert.doesNotMatch(r.stdout + r.stderr, /old-refresh|shared-refresh|shared-access/)
      assert.match((await runCli(["status"], { env })).stdout, /Reconnect.*login/)
      assert.match((await start(env, home)).stdout, /login.*reconnect/)
      assert.equal((await start(env, home)).stdout, "")
      assert.equal(denied.calls.token.length, 1)
      env.BONEZ_GATEWAY_URL = login.url
      env.BONEZ_DEVICE_POLL_FLOOR_MS = "1"
      const result = await runCli(["login"], { env })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(readJsonOr(file).reconnect_required, undefined)
      assert.equal(readJsonOr(file).session_saving, true)
      assert.deepEqual(readJsonOr(config).repos, [home])
      assert.equal(readJsonOr(config).scope, "repo")
    } finally {
      await denied.close()
      await login.close()
    }
  })

  test("a disabled computer sign-in stays off through migration and bare login", async () => {
    const { home, env } = homeWith("disabled-migration")
    const login = await startStubOAuth({ pendingPolls: 0 })
    try {
      env.BONEZ_GATEWAY_URL = login.url
      env.BONEZ_DEVICE_POLL_FLOOR_MS = "1"
      await installed(home, env, { scope: "repo", repos: [home] })
      const file = join(home, ".bonez", "credentials.json")
      writeFileSync(file, JSON.stringify({ version: 1, server: login.url, token: "shared-access", scopes: ["bonez:sessions"], session_saving: false }))
      assert.equal((await start(env, home)).stdout, "")
      assert.equal(readJsonOr(join(store(home), "config.json")).apiKey, undefined)
      assert.equal(readJsonOr(file).token, "shared-access")
      const result = await runCli(["login"], { env })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(readJsonOr(file).session_saving, false)
      assert.equal(readJsonOr(join(store(home), "config.json")).enabled, false)
    } finally {
      await login.close()
    }
  })

  test("status gives the same answer under the hook's environment and from a plain shell", async () => {
    const outputs = []
    for (const where of ["hook", "shell"]) {
      const { home, env } = homeWith(`status-${where}`)
      const hostDir = join(home, ".claude", "plugins", "data", "bonez-acme")
      const older = join(home, ".claude", "plugins", "data", "bonez-bonez")
      mkdirSync(hostDir, { recursive: true })
      mkdirSync(older, { recursive: true })
      writeFileSync(join(older, "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [], apiKey: TEST_KEY, installedAt: "2026-08-01T00:00:00Z" }))
      const hookEnv = { ...env, CLAUDE_PLUGIN_DATA: hostDir }
      await start(hookEnv) // the Claude Code hook writes down its folder
      const st = await runCli(["status"], { env: where === "hook" ? hookEnv : env })
      assert.equal(st.status, 0, st.stderr)
      outputs.push(st.stdout.replaceAll(home, "<home>"))
    }
    assert.equal(outputs[0], outputs[1])
    assert.match(outputs[0], /bonez session capture: enabled/)
    assert.match(outputs[0], /hook reads: <home>\/\.bonez\/session-sync \(settings found through the fallback; the Claude Code folder <home>\/\.claude\/plugins\/data\/bonez-acme has none\)/)
    assert.match(outputs[0], /last upload attempt: none recorded/)
    assert.match(outputs[0], /last successful upload: never/)
  })

  test("a failing call logs its cause, step and host, and no credential", async () => {
    const { home, env } = homeWith("cause")
    await installed(home, env, { apiKey: undefined, oauth: { accessToken: "at-SECRET-1", refreshToken: "rt-SECRET-2", expiresAt: Date.now() - 1 } })
    const payloadFile = join(home, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: "s", transcript_path: join(FIXTURES, "claude-transcript.jsonl"), cwd: "/tmp/x" }))
    const closed = await new Promise((r) => { const srv = createServer().listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => r(port)) }) })
    const res = await runCli(["_upload", "claude", "session-end", payloadFile], { env: { ...env, BONEZ_GATEWAY_URL: `http://127.0.0.1:${closed}` } })
    assert.equal(res.stdout, "")
    const log = readFileSync(join(store(home), "sync.log"), "utf8")
    assert.match(log, new RegExp(`token refresh to 127\\.0\\.0\\.1:${closed} failed — ECONNREFUSED: connect ECONNREFUSED 127\\.0\\.0\\.1:${closed}`))
    assert.doesNotMatch(log, /SECRET/)
    const st = await runCli(["status"], { env })
    assert.match(st.stdout, new RegExp(`last upload attempt: .* — failed: token refresh to 127\\.0\\.0\\.1:${closed}: ECONNREFUSED`))
    assert.doesNotMatch(st.stdout, /SECRET/)

    const mod = await import("../bin/bonez-session-sync.mjs")
    const tls = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }) })
    assert.deepEqual(mod.describeFailure("token refresh", "gateway.bonez.io", tls), {
      step: "token refresh", host: "gateway.bonez.io", short: "certificate check failed",
      detail: "UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate",
    })
  })

  test("three failed attempts: one line for the person, none on the second session that day", async () => {
    const { home, env } = homeWith("failing")
    await installed(home, env)
    writeFileSync(join(store(home), "sync-state.json"), JSON.stringify({ old: { lastUploadedAt: Date.parse("2026-09-01T10:00:00Z") } }))
    const failed = { ok: false, step: "token refresh", host: "gateway.bonez.io", detail: "x", short: "certificate check failed" }
    writeFileSync(join(store(home), "health.json"), JSON.stringify({ attempts: [failed, failed, failed].map((a, i) => ({ at: i, ...a })) }))
    const first = await start(env)
    assert.match(first.stdout, PERSON)
    assert.match(JSON.parse(first.stdout).systemMessage, /^Bonez session capture has not uploaded since 1 Sep \(certificate check failed\)\. Run /)
    assert.equal((await start(env)).stdout, "")
  })

  test("nothing uploaded for three days and the last attempt failed: one line, then none that day", async () => {
    const { home, env } = homeWith("stale")
    await installed(home, env)
    writeFileSync(join(store(home), "sync-state.json"), JSON.stringify({ old: { lastUploadedAt: Date.now() - 5 * 86_400_000 } }))
    writeFileSync(join(store(home), "health.json"), JSON.stringify({ attempts: [{ at: Date.now() - 4 * 86_400_000, ok: true }, { at: Date.now(), ok: false, short: "server not found" }] }))
    const first = await start(env)
    assert.match(first.stdout, PERSON)
    assert.match(JSON.parse(first.stdout).systemMessage, /has not uploaded since .*, though sessions ran after that \(server not found\)\./)
    assert.equal((await start(env)).stdout, "")
  })

  test("no false warning: an empty session and one still open in another window are not missed uploads", async () => {
    const { home, env } = homeWith("quiet-weekend")
    await installed(home, env)
    const cwd = join(home, "work", "api")
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(store(home), "sync-state.json"), JSON.stringify({ old: { lastUploadedAt: Date.now() - 5 * 86_400_000 } }))
    writeFileSync(join(store(home), "health.json"), JSON.stringify({ attempts: [{ at: Date.now() - 5 * 86_400_000, ok: true }] }))
    const project = join(home, ".claude", "projects", cwd.replace(/[/._]/g, "-"))
    mkdirSync(project, { recursive: true })
    const day = new Date(Date.now() - 86_400_000)
    // Opened and closed with nothing said: the uploader skips it on purpose.
    writeFileSync(join(project, "empty.jsonl"), "")
    utimesSync(join(project, "empty.jsonl"), day, day)
    // Still open in another window: real messages, but its end has not come yet.
    cpSync(join(FIXTURES, "claude-transcript.jsonl"), join(project, "still-open.jsonl"))
    utimesSync(join(project, "still-open.jsonl"), day, day)
    assert.equal((await start(env, cwd)).stdout, "")
    // The catch-up this start ran handled both without a failed attempt, so the next start is quiet too.
    await waitFor(() => existsSync(join(store(home), "sync.log")) && /claude session-start/.test(readFileSync(join(store(home), "sync.log"), "utf8")))
    await waitFor(() => /still-open|claude-transcript/.test(readFileSync(join(store(home), "sync.log"), "utf8")))
    assert.equal((await start(env, cwd)).stdout, "")
    assert.ok((readJsonOr(join(store(home), "health.json")).attempts ?? []).every((a) => a.ok))
  })

  test("the notice takes the uploader's lock, so an attempt recorded meanwhile is kept", async () => {
    const { home, env } = homeWith("lock")
    await installed(home, env)
    const failed = { ok: false, short: "server not found" }
    writeFileSync(join(store(home), "health.json"), JSON.stringify({ attempts: [failed, failed, failed] }))
    const lock = join(store(home), "sync-state.json.lock")
    writeFileSync(lock, "")
    const hookRun = start(env)
    await new Promise((r) => setTimeout(r, 150))
    // The uploader, holding the lock, records one more attempt, then lets go.
    writeFileSync(join(store(home), "health.json"), JSON.stringify({ attempts: [failed, failed, { ...failed, at: 42 }] }))
    rmSync(lock)
    const res = await hookRun
    assert.match(res.stdout, PERSON)
    const health = readJsonOr(join(store(home), "health.json"))
    assert.equal(health.attempts.at(-1).at, 42, "the attempt written under the lock survives")
    assert.ok(health.notified.failing)
  })

  test("the hook writes down its folder only for someone who set capture up", async () => {
    const { home, env } = homeWith("no-capture")
    const hostDir = join(home, ".claude", "plugins", "data", "bonez-bonez")
    mkdirSync(hostDir, { recursive: true })
    // (The stub gateway runs no device flow, so the capture offer has no link and stays silent.)
    assert.equal((await start({ ...env, CLAUDE_PLUGIN_DATA: hostDir })).stdout, "")
    assert.ok(!existsSync(join(home, ".bonez", "session-sync", "hook-folder.json")), "no folder written down for a person without capture")
    writeFileSync(join(hostDir, "config.json"), JSON.stringify({ enabled: false }))
    await start({ ...env, CLAUDE_PLUGIN_DATA: hostDir })
    // It also writes down the server address it uses, with where that came from.
    assert.deepEqual(readJsonOr(join(home, ".bonez", "session-sync", "hook-folder.json")),
      { claude: hostDir, gateway: gateway.url, gatewaySource: "BONEZ_GATEWAY_URL" })
  })

  test("settings in an older folder the hook does not read: one line, then none that day", async () => {
    const { home, env } = homeWith("stranded")
    const hostDir = join(home, ".claude", "plugins", "data", "bonez-acme")
    const older = join(home, ".claude", "plugins", "data", "bonez-bonez")
    mkdirSync(hostDir, { recursive: true })
    mkdirSync(older, { recursive: true })
    writeFileSync(join(older, "config.json"), JSON.stringify({ enabled: true, scope: "global", apiKey: TEST_KEY }))
    const hookEnv = { ...env, CLAUDE_PLUGIN_DATA: hostDir }
    const first = await start(hookEnv)
    assert.match(first.stdout, PERSON)
    assert.match(JSON.parse(first.stdout).systemMessage, /settings are in an older folder this plugin no longer reads/)
    assert.equal((await start(hookEnv)).stdout, "")
  })

  test("a healthy setup, a disabled one, and Cursor or Codex print nothing", async () => {
    const { home, env } = homeWith("healthy")
    await installed(home, env)
    writeFileSync(join(store(home), "sync-state.json"), JSON.stringify({ s: { lastUploadedAt: Date.now() } }))
    writeFileSync(join(store(home), "health.json"), JSON.stringify({ attempts: [{ at: Date.now(), ok: true }] }))
    const res = await start(env)
    assert.equal(res.stdout, "")
    assert.equal(res.hookNetwork, "", "the hook did only local work: it made no network call of its own")

    const failed = { ok: false, short: "server not found" }
    writeFileSync(join(store(home), "health.json"), JSON.stringify({ attempts: [failed, failed, failed] }))
    for (const agent of ["cursor", "codex"]) {
      const r = await runCli(["hook", agent, "session-start"], { env, input: JSON.stringify({ hook_event_name: "sessionStart", session_id: "c", conversation_id: "c" }) })
      assert.equal(r.stdout, "", agent)
    }
    assert.equal((await runCli(["disable"], { env })).status, 0)
    assert.equal((await start(env)).stdout, "")
  })
})

// ---------------------------------------------------------------------------- sub-agents and order

describe("catch-up: never a sub-agent transcript, and newest first", () => {
  const line = (sidechain, text) => JSON.stringify({ type: "user", isSidechain: sidechain, cwd: "/tmp/x", message: { role: "user", content: text } })
  const writeAt = (path, body, ageMin) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
    const t = new Date(Date.now() - ageMin * 60_000)
    utimesSync(path, t, t)
  }

  test("sub-agent and still-running transcripts are not candidates; the quiet ones come newest first", async () => {
    const mod = await import("../bin/bonez-session-sync.mjs")
    const root = freshDir("catchup-order")
    writeAt(join(root, "old.jsonl"), `${line(false, "old work")}\n`, 600)
    writeAt(join(root, "new.jsonl"), `${line(false, "new work")}\n`, 15)
    // Written a minute ago: probably still running, so not a candidate yet.
    writeAt(join(root, "live.jsonl"), `${line(false, "still running")}\n`, 1)
    writeAt(join(root, "middle.jsonl"), `${JSON.stringify({ type: "summary", summary: "s" })}\n${line(false, "middle")}\n`, 60)
    // Where Claude Code files a sub-agent's transcript, and what it marks on its lines.
    writeAt(join(root, "new", "subagents", "agent-a1.jsonl"), `${line(true, "brief from the lead agent")}\n`, 20)
    // The marker alone is enough, wherever the file is.
    writeAt(join(root, "agent-b2.jsonl"), `${line(true, "brief from the lead agent")}\n`, 25)
    // A message that merely quotes the key is not a sub-agent.
    writeAt(join(root, "quotes.jsonl"), `${line(false, 'it said "isSidechain":true')}\n`, 30)

    const ids = mod.staleTranscriptTargets(root, { excludeId: null, state: {}, cap: 0 }).map((t) => t.sessionId)
    assert.deepEqual(ids, ["new", "quotes", "middle", "old"])
    assert.deepEqual(mod.staleTranscriptTargets(root, { excludeId: null, state: {}, cap: 2 }).map((t) => t.sessionId), ["new", "quotes"])
  })

  test("the live path never uploads a sub-agent transcript either", async () => {
    const dataDir = freshDir("live-subagent")
    await install(dataDir, ["--global"])
    const sub = join(freshDir("subagent-tx"), "lead", "subagents", "agent-c3.jsonl")
    writeAt(sub, `${line(true, "brief")}\n`, 1)
    const payloadFile = join(dataDir, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: "agent-c3", transcript_path: sub, cwd: "/tmp/x" }))
    const before = gateway.calls.presign.length
    await runCli(["_upload", "claude", "session-end", payloadFile], { env: { CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url } })
    assert.equal(gateway.calls.presign.length, before)
    assert.match(readFileSync(join(dataDir, "sync.log"), "utf8"), /skipped — a sub-agent transcript/)
  })
})

// ---------------------------------------------------------------------------- one refresh per catch-up

describe("an expired sign-in is refreshed once, and the new token is used from then on", () => {
  const setup = async (prefix, workspaces) => {
    const home = freshDir(prefix)
    const dataDir = join(home, "data")
    mkdirSync(dataDir, { recursive: true })
    // An expired OAuth sign-in, as `login` stores it.
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [],
      oauth: { accessToken: "at-old", refreshToken: "rt-1", expiresAt: Date.now() - 1 } }))
    const cwds = []
    for (const [w, count] of workspaces) {
      const cwd = join(home, "work", w)
      mkdirSync(cwd, { recursive: true })
      const project = join(home, ".claude", "projects", cwd.replace(/[/._]/g, "-"))
      mkdirSync(project, { recursive: true })
      for (let i = 0; i < count; i++) cpSync(join(FIXTURES, "claude-transcript.jsonl"), join(project, `${w}-stale-${i}.jsonl`))
      cwds.push(cwd)
    }
    return { home, dataDir, cwds }
  }
  const startIn = (home, dataDir, cwd, id) => runCli(["hook", "claude", "session-start"], {
    env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: dataDir, BONEZ_GATEWAY_URL: gateway.url, BONEZ_OAUTH_CLIENT_ID: "test-client" },
    input: JSON.stringify({ hook_event_name: "SessionStart", session_id: id, cwd }),
  })
  const presignsSince = (n) => gateway.calls.presign.slice(n)

  test("a catch-up of three stale transcripts refreshes once; all three uploads carry the new token", async () => {
    const as = await startStubOAuth({ rotateRefreshToken: "rt-2" })
    gateway.answers.authServer = as.url
    const before = gateway.calls.presign.length
    try {
      const { home, dataDir, cwds } = await setup("refresh-once", [["api", 3]])
      await startIn(home, dataDir, cwds[0], "now")
      await waitFor(() => presignsSince(before).length >= 3 && existsSync(join(dataDir, "sync.log")) &&
        (readFileSync(join(dataDir, "sync.log"), "utf8").match(/upload: session=.* OK$/gm) ?? []).length >= 3, { timeoutMs: 8000 })
      const refreshes = as.calls.token.filter((t) => t.grant_type === "refresh_token")
      assert.deepEqual(refreshes.map((t) => t.refresh_token), ["rt-1"], "one refresh, and no refresh token presented twice")
      assert.deepEqual(presignsSince(before).map((c) => c.headers.authorization), Array(3).fill("Bearer at-refreshed-1"))
      const stored = credentialIn(dataDir)
      assert.equal(stored.token, "at-refreshed-1")
      assert.equal(stored.refresh_token, "rt-2")
    } finally {
      gateway.answers.authServer = null
      await as.close()
    }
  })

  test("two sessions starting together still refresh once", async () => {
    const as = await startStubOAuth({ rotateRefreshToken: "rt-2" })
    gateway.answers.authServer = as.url
    const before = gateway.calls.presign.length
    try {
      const { home, dataDir, cwds } = await setup("refresh-together", [["one", 1], ["two", 1]])
      await Promise.all([startIn(home, dataDir, cwds[0], "a"), startIn(home, dataDir, cwds[1], "b")])
      await waitFor(() => (existsSync(join(dataDir, "sync.log")) &&
        (readFileSync(join(dataDir, "sync.log"), "utf8").match(/upload: session=.* OK$/gm) ?? []).length >= 2), { timeoutMs: 8000 })
      assert.equal(as.calls.token.filter((t) => t.grant_type === "refresh_token").length, 1)
      assert.deepEqual(presignsSince(before).map((c) => c.headers.authorization), Array(2).fill("Bearer at-refreshed-1"))
    } finally {
      gateway.answers.authServer = null
      await as.close()
    }
  })
})

// ---------------------------------------------------------------------------- sign-in for another gateway

describe("a sign-in issued by one gateway is never sent to another", () => {
  test("nothing is sent; the log, the notice and status name both hosts", async () => {
    const home = freshDir("mismatch")
    const dataDir = join(home, "data")
    mkdirSync(dataDir, { recursive: true })
    // Shaped like the gateway's access token: its MCP audience names the gateway that issued it.
    const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url")
    const token = [b64({ alg: "RS256" }), b64({ aud: ["https://gateway.bonez.io/mcp", "https://example.auth0.com/userinfo"] }), "SIGNATUREPART"].join(".")
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [],
      oauth: { accessToken: token, refreshToken: "rt-1", expiresAt: Date.now() + 3_600_000 } }))
    const cwd = join(home, "work", "api")
    mkdirSync(cwd, { recursive: true })
    const project = join(home, ".claude", "projects", cwd.replace(/[/._]/g, "-"))
    mkdirSync(project, { recursive: true })
    cpSync(join(FIXTURES, "claude-transcript.jsonl"), join(project, "stale.jsonl"))
    // The plugin's server address option points elsewhere (the stub gateway on loopback).
    const env = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_PLUGIN_OPTION_BONEZ_URL: gateway.url }
    const target = new URL(gateway.url).host
    const before = { presign: gateway.calls.presign.length, start: gateway.calls.start.length }
    const res = await runCli(["hook", "claude", "session-start"], { env, input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "mm-1", cwd }) })
    const notice = JSON.parse(res.stdout).systemMessage
    assert.ok(notice.startsWith(`Bonez session capture is signed in to gateway.bonez.io, but the plugin's server address is ${target}, so nothing uploads. Sign in again (`), notice)
    assert.doesNotMatch(notice, /rt-1|SIGNATUREPART|eyJ/)
    const log = () => (existsSync(join(dataDir, "sync.log")) ? readFileSync(join(dataDir, "sync.log"), "utf8") : "")
    await waitFor(() => /upload: session=stale agent=claude not sent/.test(log()))
    assert.match(log(), new RegExp(`not sent — signed in to gateway\\.bonez\\.io, but the server address is ${target.replace(".", "\\.")} \\(from the plugin's server address option\\)`))
    assert.match(log(), /start session=mm-1 agent=claude not announced — signed in to gateway\.bonez\.io/)
    assert.doesNotMatch(log(), /rt-1|eyJ/)
    assert.equal(gateway.calls.presign.length, before.presign)
    assert.equal(gateway.calls.start.length, before.start)
    // A hand-run status, without the option in its environment, still says what the hook uses.
    const st = await runCli(["status"], { env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: dataDir } })
    assert.match(st.stdout, /gateway: {2}https:\/\/gateway\.bonez\.io \(from the server session saving was set up with\)/)
    assert.match(st.stdout, new RegExp(`the Claude Code hook uses: ${gateway.url.replaceAll(".", "\\.")} \\(from the plugin's server address option\\)`))
    assert.match(st.stdout, new RegExp(`sign-in: {2}issued by gateway\\.bonez\\.io, not ${target.replace(".", "\\.")}`))
  })
})

describe("capture offer: one click turns capture on", () => {
  // The offer is what later starts show, once the setup page was opened (see the connect tests).
  const offerEnv = (as, extra = {}) => {
    const home = freshDir("offer")
    mkdirSync(join(home, ".bonez", "session-sync"), { recursive: true })
    writeFileSync(join(home, ".bonez", "session-sync", "optin.json"), JSON.stringify({ connectOpenedAt: 1 }))
    return {
      home,
      env: {
        HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "",
        BONEZ_GATEWAY_URL: as.url, BONEZ_OAUTH_CLIENT_ID: "test-client", BONEZ_DEVICE_POLL_FLOOR_MS: "50",
        BONEZ_CAPTURE_OFFER: "", ...extra,
      },
    }
  }
  const store = (home) => join(home, ".bonez", "session-sync")
  const optin = (home) => (existsSync(join(store(home), "optin.json")) ? JSON.parse(readFileSync(join(store(home), "optin.json"), "utf8")) : {})
  const start = (agent, env) =>
    runCli(["hook", agent, "session-start"], { env, input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "offer-1", cwd: "/tmp/offer", source: "startup" }) })

  test("never set up: one line with the approval link, then capture is on once approved, said once", async () => {
    // Approval after 40 polls of 50ms: late enough that the second start below is still "pending".
    const as = await startStubOAuth({ pendingPolls: 40 })
    try {
      const { home, env } = offerEnv(as)
      const first = await start("claude", env)
      assert.ok(first.ms < 4500, `hook took ${first.ms}ms`)
      const msg = JSON.parse(first.stdout).systemMessage
      assert.match(msg, /^Bonez can save your coding sessions to your team's Bonez/)
      assert.ok(msg.includes(`${as.url}/activate?user_code=WXYZ-1234`), msg)
      assert.match(msg, /Never: \/bonez:capture off$/)
      assert.equal(as.calls.device[0].scope, "bonez:read bonez:memory bonez:sessions offline_access")
      // The same day: nothing more.
      assert.equal((await start("claude", env)).stdout, "")
      // The person approves (the stub approves after two polls); the worker saves a global config.
      await waitFor(() => existsSync(join(store(home), "config.json")), { timeoutMs: 8000 })
      const cfg = JSON.parse(readFileSync(join(store(home), "config.json"), "utf8"))
      assert.equal(cfg.enabled, true)
      assert.equal(cfg.scope, "global")
      assert.equal(cfg.via, "offer")
      assert.equal(credentialIn(home).refresh_token, "rt-1")
      assert.equal(cfg.oauth, undefined)
      assert.equal(cfg.apiKey, undefined)
      assert.equal((statSync(join(store(home), "config.json")).mode & 0o777).toString(8), "600")
      const on = await start("claude", env)
      assert.match(JSON.parse(on.stdout).systemMessage, /^Bonez session capture is on: .* \/bonez:capture backfill$/)
      assert.equal((await start("claude", env)).stdout, "")
      assert.equal(as.calls.device.length, 1)
    } finally {
      await as.close()
    }
  })

  test("a link still pending is shown again on a later day, not a new one", async () => {
    const as = await startStubOAuth({ pendingPolls: 10_000 })
    try {
      const { home, env } = offerEnv(as)
      await start("claude", env)
      const state = optin(home)
      writeFileSync(join(store(home), "optin.json"), JSON.stringify({ ...state, lastShownAt: Date.now() - 21 * 3_600_000 }))
      const again = await start("claude", env)
      assert.ok(JSON.parse(again.stdout).systemMessage.includes("/activate?user_code=WXYZ-1234"))
      assert.equal(as.calls.device.length, 1)
      assert.equal(optin(home).shown, 2)
    } finally {
      await as.close()
    }
  })

  test("after three offers it waits a week", async () => {
    const as = await startStubOAuth({ pendingPolls: 10_000 })
    try {
      const { home, env } = offerEnv(as)
      mkdirSync(store(home), { recursive: true })
      writeFileSync(join(store(home), "optin.json"), JSON.stringify({ connectOpenedAt: 1, shown: 3, lastShownAt: Date.now() - 2 * 86_400_000 }))
      assert.equal((await start("claude", env)).stdout, "")
      writeFileSync(join(store(home), "optin.json"), JSON.stringify({ connectOpenedAt: 1, shown: 3, lastShownAt: Date.now() - 8 * 86_400_000 }))
      assert.match(JSON.parse((await start("claude", env)).stdout).systemMessage, /Turn it on with one click/)
    } finally {
      await as.close()
    }
  })

  test("decline: off, and never asked again; `on` withdraws the no and prints the link", async () => {
    const as = await startStubOAuth({ pendingPolls: 10_000 })
    try {
      const { home, env } = offerEnv(as)
      const no = await runCli(["decline"], { env })
      assert.match(no.stdout, /will not ask again/)
      writeFileSync(join(store(home), "optin.json"), JSON.stringify({ ...optin(home), lastShownAt: 0 }))
      assert.equal((await start("claude", env)).stdout, "")
      assert.equal(as.calls.device.length, 0)
      const on = await runCli(["on"], { env })
      assert.equal(on.status, 0, on.stderr)
      assert.ok(on.stdout.includes(`${as.url}/activate?user_code=WXYZ-1234`), on.stdout)
      assert.equal(optin(home).declinedAt, undefined)
    } finally {
      await as.close()
    }
  })

  test("Codex gets a systemMessage, Cursor asks its agent to relay the line", async () => {
    const as = await startStubOAuth({ pendingPolls: 10_000 })
    try {
      const codex = JSON.parse((await start("codex", offerEnv(as).env)).stdout)
      // Codex re-asks for hook approval after every plugin update, so its lines say so.
      assert.match(codex.systemMessage, /Turn it on with one click: .*Never: node ".*bonez-session-sync\.mjs" decline After each Bonez update, Codex turns its hooks off until you approve them again: run \/hooks \(or Review hooks in the app\) and approve Bonez\.$/)
      const cursor = JSON.parse((await start("cursor", offerEnv(as).env)).stdout)
      assert.match(cursor.additional_context, /^Tell the user this once, .*"Bonez can save your coding sessions.*\/bonez-capture off"$/)
      assert.doesNotMatch(cursor.additional_context, /\/hooks/)
    } finally {
      await as.close()
    }
  })

  test("no offer with BONEZ_CAPTURE_OFFER=0, for an address capture does not use, or once set up by hand", async () => {
    const as = await startStubOAuth({ pendingPolls: 10_000 })
    try {
      assert.equal((await start("claude", offerEnv(as, { BONEZ_CAPTURE_OFFER: "0" }).env)).stdout, "")
      assert.equal((await start("claude", offerEnv(as, { BONEZ_GATEWAY_URL: "http://bonez.example.com" }).env)).stdout, "")
      const { home, env } = offerEnv(as)
      mkdirSync(store(home), { recursive: true })
      writeFileSync(join(store(home), "config.json"), JSON.stringify({ enabled: false, scope: "global", repos: [], apiKey: TEST_KEY }))
      assert.equal((await start("claude", env)).stdout, "")
      assert.equal(as.calls.device.length, 0)
    } finally {
      await as.close()
    }
  })
})

describe("backfill covers Claude Code, Codex and Cursor", () => {
  test("dry run lists each harness's sessions newest first, by the id their own hooks upload under", async () => {
    const home = freshDir("backfill-all")
    const dataDir = join(home, ".bonez", "session-sync")
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [], apiKey: TEST_KEY }))
    const put = (path, fixture, ageMs) => {
      mkdirSync(dirname(path), { recursive: true })
      cpSync(join(FIXTURES, fixture), path)
      const t = new Date(Date.now() - ageMs)
      utimesSync(path, t, t)
    }
    const uuid = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"
    put(join(home, ".claude", "projects", "-work-api", "claude-old.jsonl"), "claude-transcript.jsonl", 3 * 86_400_000)
    put(join(home, ".codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T10-00-00-${uuid}.jsonl`), "codex-rollout.jsonl", 2 * 86_400_000)
    put(join(home, ".cursor", "projects", "work-api", "agent-transcripts", "cur-1", "cur-1.jsonl"), "cursor-transcript.jsonl", 86_400_000)
    put(join(home, ".cursor", "projects", "work-api", "other", "not-a-chat.jsonl"), "cursor-transcript.jsonl", 3_600_000)
    // A Cursor sub-agent's transcript belongs to its conversation: never a session of its own.
    put(join(home, ".cursor", "projects", "work-api", "agent-transcripts", "cur-1", "subagents", "cur-sub-1.jsonl"), "cursor-transcript.jsonl", 2 * 3_600_000)
    const env = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_GATEWAY_URL: gateway.url, CODEX_HOME: join(home, ".codex") }
    const dry = await runCli(["backfill", "--dry-run"], { env })
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /Sessions not yet uploaded at their current content: 3/)
    const order = [...dry.stdout.matchAll(/^ {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}(\S+(?: \S+)?) +(\S+)$/gm)].map((m) => [m[1].trim(), m[2]])
    assert.deepEqual(order, [["Cursor", "cur-1"], ["Codex", uuid], ["Claude Code", "claude-old"]])
    assert.doesNotMatch(dry.stdout, /not-a-chat/)
    assert.doesNotMatch(dry.stdout, /cur-sub-1/)
    const only = await runCli(["backfill", "--dry-run", "--agent=codex"], { env })
    assert.match(only.stdout, /Sessions not yet uploaded at their current content: 1\n {2}Codex: 1/)
    const bad = await runCli(["backfill", "--agent=vim"], { env })
    assert.equal(bad.status, 1)
    const recent = await runCli(["backfill", "--dry-run", "--since-days=2"], { env })
    assert.match(recent.stdout, /Sessions not yet uploaded at their current content: 1\n {2}Cursor: 1/)
    assert.equal((await runCli(["backfill", "--since-days=0"], { env })).status, 1)
  })

  // Uploads used to key a Codex session by its rollout stem while backfill used the UUID, so a session sent once
  // was listed, counted and sent again.
  test("a Codex session is one sync-state entry, keyed by its UUID; an older plugin's stem key is moved on read", async () => {
    const home = freshDir("backfill-codex-id")
    const dataDir = join(home, ".bonez", "session-sync")
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ enabled: true, scope: "global", repos: [], apiKey: TEST_KEY }))
    const uuid = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a71"
    const stem = `rollout-2026-11-20T10-00-00-${uuid}`
    const rollout = join(home, ".codex", "sessions", "2026", "11", "20", `${stem}.jsonl`)
    mkdirSync(dirname(rollout), { recursive: true })
    cpSync(join(FIXTURES, "codex-rollout.jsonl"), rollout)
    const t = new Date(Date.now() - 2 * 86_400_000)
    utimesSync(rollout, t, t)
    const env = { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_GATEWAY_URL: gateway.url, BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0" }
    const statePath = join(dataDir, "sync-state.json")

    const sent = await runCli(["backfill", "--agent=codex"], { env })
    assert.ok(sent.stdout.includes(`[1/1] ${uuid} … ok\n\nDone: 1/1 uploaded`), sent.stdout)
    const entry = JSON.parse(readFileSync(statePath, "utf8"))[uuid]
    assert.ok(entry?.contentHash)

    // What an older plugin wrote: the same upload under the stem, next to another tool's entry.
    writeFileSync(statePath, JSON.stringify({ [stem]: entry, "claude-1": { agent: "claude", lastUploadedAt: 1 } }))
    assert.match((await runCli(["backfill", "--dry-run", "--agent=codex"], { env })).stdout, /Nothing to backfill/)
    assert.match((await runCli(["status"], { env })).stdout, /sessions synced: 2\n/)
    // The same session from its hook is unchanged, so nothing is sent, and the stem key is gone for good.
    const puts = gateway.calls.put.length
    const payloadFile = join(home, "payload.json")
    writeFileSync(payloadFile, JSON.stringify({ session_id: uuid, transcript_path: rollout, cwd: "/tmp/x" }))
    assert.equal((await runCli(["_upload", "codex", "session-end", payloadFile], { env })).status, 0)
    assert.equal(gateway.calls.put.length, puts)
    assert.match(readFileSync(join(dataDir, "sync.log"), "utf8"), new RegExp(`session=${uuid} agent=codex skipped — unchanged since last upload`))
    // A backfill that sends nothing says so, rather than counting it as uploaded.
    utimesSync(rollout, new Date(), new Date())
    const again = await runCli(["backfill", "--agent=codex"], { env })
    assert.match(again.stdout, /skipped \(see the log\)\n\nDone: 0\/1 uploaded/)
    // The next write saves the moved key: one entry for the session.
    writeFileSync(rollout, `${readFileSync(rollout, "utf8")}{"timestamp":"2026-11-20T12:00:00.000Z","payload":{"role":"user","content":"One more thing."}}\n`)
    assert.ok((await runCli(["backfill", "--agent=codex"], { env })).stdout.includes("Done: 1/1 uploaded"))
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(statePath, "utf8"))).sort(), ["claude-1", uuid].sort())
    rmSync(home, { recursive: true, force: true })
  })
})

describe("connect: the setup page in the browser and this machine share a pairing", () => {
  let gw
  before(async () => {
    gw = await startStubGateway()
  })
  after(async () => {
    await gw.close()
  })
  // A fresh pairing script and call record per test.
  const reset = (pairing) => {
    for (const k of Object.keys(gw.calls)) gw.calls[k].length = 0
    gw.answers.pairing = { create: 201, steps: ["waiting"], sessions: null, code: "K7QM-4XPA", secret: "s3cret-poll-token", ...pairing }
    gw.answers.pairingProgress = 200
  }
  const connectEnv = (extra = {}) => {
    const home = freshDir("connect")
    return {
      home,
      env: {
        HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "", BONEZ_SESSION_SYNC_DATA: "", CODEX_HOME: join(home, ".codex"),
        BONEZ_GATEWAY_URL: gw.url, BONEZ_CONNECT_NO_OPEN: "1", BONEZ_CONNECT_POLL_MS: "50",
        BONEZ_CONNECT_TOOLS: "claude-code,codex,vim", BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0", ...extra,
      },
    }
  }
  const store = (home) => join(home, ".bonez", "session-sync")
  const readStore = (home, f) => (existsSync(join(store(home), f)) ? JSON.parse(readFileSync(join(store(home), f), "utf8")) : undefined)
  const put = (path, fixture, ageMs) => {
    mkdirSync(dirname(path), { recursive: true })
    cpSync(join(FIXTURES, fixture), path)
    const t = new Date(Date.now() - ageMs)
    utimesSync(path, t, t)
  }
  const history = (home) => {
    put(join(home, ".claude", "projects", "-work-api", "claude-recent.jsonl"), "claude-transcript.jsonl", 2 * 86_400_000)
    put(join(home, ".codex", "sessions", "2026", "11", "20", "rollout-2026-11-20T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl"), "codex-rollout.jsonl", 3 * 86_400_000)
    put(join(home, ".cursor", "projects", "work-api", "agent-transcripts", "cur-old", "cur-old.jsonl"), "cursor-transcript.jsonl", 20 * 86_400_000)
  }
  const pairUrl = () => `${gw.url}/connect?pair=K7QM-4XPA`

  test("Codex signed in by the installer is reported signed in here, before it ever calls Bonez (lab, 24 Nov)", async () => {
    const { home, env } = connectEnv()
    delete env.BONEZ_CONNECT_TOOLS
    mkdirSync(join(home, ".codex"), { recursive: true })
    const bin = join(home, "bin")
    mkdirSync(bin)
    const list = (url) => `Name   Url   Bearer Token Env Var  Status   Auth\nbonez  ${url}  -  enabled  OAuth\n`
    const fake = (url) => writeFileSync(join(bin, "codex"), `#!/bin/sh\nprintf '%s' '${list(url)}'\n`, { mode: 0o755 })
    const tools = async () => {
      reset({ steps: ["answered"], sessions: { on: false, backfill: false } })
      await runCli(["connect", "--opener", "installer"], { env: { ...env, PATH: bin } })
      return gw.calls.pairings[0].body.tools.filter((t) => t.id === "codex")
    }
    fake(`${gw.url}/mcp`)
    assert.deepEqual(await tools(), [{ id: "codex", installed: true, signed_in_here: true }])
    // Signed in to another Bonez server: not this one.
    fake("https://gateway.bonez.io/mcp")
    assert.deepEqual(await tools(), [{ id: "codex", installed: true }])
  })

  test("answer on + backfill: the key is saved and the last 14 days are uploaded", async () => {
    reset({ steps: ["waiting", "claimed", "answered"], sessions: { on: true, backfill: true, key: "bnz_connect_key_1" } })
    const { home, env } = connectEnv()
    history(home)
    const res = await runCli(["connect", "--opener", "claude-code"], { env })
    assert.equal(res.status, 0, res.stderr)
    const created = gw.calls.pairings[0].body
    assert.equal(created.opener, "claude-code")
    assert.deepEqual(created.tools, [{ id: "claude-code", installed: true }, { id: "codex", installed: true }])
    assert.equal(created.recent_sessions, 2)
    assert.equal(typeof created.host, "string")
    // pluginVersion() falls back to package.json when no plugin manifest sits two folders above its own
    // script (tests/credential.test.mjs: "the plugin version"); this test runs the SOURCE script
    // (SCRIPT, at the repo's own bin/), so that fallback is what reports here.
    assert.equal(created.plugin_version, JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version)
    assert.deepEqual(gw.calls.pairingResult[0], { code: "K7QM-4XPA", secret: "s3cret-poll-token" })
    assert.equal(gw.calls.pairingResult.length, 3)
    // No terminal: plain lines, no escape code, no spinner.
    assert.doesNotMatch(res.stdout, /\x1b/)
    assert.deepEqual(res.stdout.trim().split("\n").map((l) => l.trim()), [
      "Finish in your browser",
      "1  Open the Bonez page below and sign in",
      pairUrl(),
      "2  Sign in to Bonez in each tool when it asks",
      "3  Choose whether Bonez saves your sessions",
      "",
      "Keep this terminal open.",
      "It finishes setup when you answer in the browser.",
      "Closing it is safe: it finishes the next time you use a coding tool.",
      "",
      "· Waiting for you in the browser…",
      "✓ Signed in to Bonez in the browser",
      "✓ Session saving is on",
      "✓ Added 2 recent sessions  from the last 14 days",
      "",
      "All set. You can close this terminal and the setup page.",
    ])
    // Collected: nothing is left for a session start to pick up.
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)
    const cfg = readStore(home, "config.json")
    assert.equal(cfg.enabled, true)
    assert.equal(cfg.scope, "global")
    assert.deepEqual(cfg.repos, [])
    assert.equal(credentialIn(home).token, "bnz_connect_key_1")
    assert.equal(cfg.apiKey, undefined)
    assert.equal(cfg.via, "connect")
    // The key is only good on the gateway it was paired with, so the config names it: a Codex or Cursor hook
    // has no plugin option saying which server, and must not send it to the default.
    assert.equal(cfg.gateway, gw.url)
    const st = await runCli(["status"], { env: { HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: "" } })
    assert.match(st.stdout, new RegExp(`gateway: {2}${gw.url.replaceAll(".", "\\.")}`))
    assert.ok(cfg.installedAt)
    assert.equal((statSync(join(store(home), "config.json")).mode & 0o777).toString(8), "600")
    assert.equal(gw.calls.presign.length, 2)
    assert.ok(gw.calls.presign.every((c) => c.headers.authorization === "Bearer bnz_connect_key_1"))
    assert.deepEqual(gw.calls.presign.map((c) => c.body.agent).sort(), ["claude-code", "codex"])
    const optin = readStore(home, "optin.json")
    assert.ok(optin.connectOpenedAt && optin.enabledAt && optin.announcedAt)
  })

  test("the backfill reports its progress to the setup page: throttled, never backwards, and once more at the end", async () => {
    reset({ steps: ["answered"], sessions: { on: true, backfill: true, key: "bnz_connect_progress_1" } })
    const { home, env } = connectEnv()
    history(home)
    // A long throttle: the first report, then only the last one.
    let res = await runCli(["connect"], { env: { ...env, BONEZ_CONNECT_PROGRESS_MS: "60000" } })
    assert.equal(res.status, 0, res.stderr)
    const pair = "K7QM-4XPA.s3cret-poll-token"
    assert.deepEqual(gw.calls.pairingProgress.map((c) => c.body), [{ pair, found: 2, sent: 0 }, { pair, found: 2, sent: 2, done: true }])

    // No throttle: one report at a time (never two in flight), counts that only go up, the last one complete.
    reset({ steps: ["answered"], sessions: { on: true, backfill: true, key: "bnz_connect_progress_2" } })
    const again = connectEnv()
    history(again.home)
    res = await runCli(["connect"], { env: { ...again.env, BONEZ_CONNECT_PROGRESS_MS: "0" } })
    assert.equal(res.status, 0, res.stderr)
    const sent = gw.calls.pairingProgress.map((c) => c.body.sent)
    assert.ok(sent.length >= 2 && sent.length <= 4, `${sent.length} reports`)
    assert.deepEqual(sent, [...sent].sort((a, b) => a - b))
    assert.deepEqual(gw.calls.pairingProgress.at(-1).body, { pair, found: 2, sent: 2, done: true })
    // Only the last report says it is done.
    assert.deepEqual(gw.calls.pairingProgress.slice(0, -1).filter((c) => "done" in c.body), [])
  })

  test("a server without the progress route (404) is not asked again; a failed report is logged and the backfill goes on", async () => {
    reset({ steps: ["answered"], sessions: { on: true, backfill: true, key: "bnz_connect_progress_3" } })
    gw.answers.pairingProgress = 404
    let { home, env } = connectEnv()
    history(home)
    let res = await runCli(["connect"], { env: { ...env, BONEZ_CONNECT_PROGRESS_MS: "0" } })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.pairingProgress.length, 1)
    assert.equal(gw.calls.presign.length, 2)
    assert.doesNotMatch(readFileSync(join(store(home), "sync.log"), "utf8"), /progress not reported/)

    reset({ steps: ["answered"], sessions: { on: true, backfill: true, key: "bnz_connect_progress_4" } })
    gw.answers.pairingProgress = 500
    ;({ home, env } = connectEnv())
    history(home)
    res = await runCli(["connect"], { env: { ...env, BONEZ_CONNECT_PROGRESS_MS: "60000" } })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /✓ Added 2 recent sessions/)
    assert.equal(gw.calls.presign.length, 2)
    assert.match(readFileSync(join(store(home), "sync.log"), "utf8"), /connect: backfill progress not reported — HTTP 500/)
  })

  test("answer off: nothing saved, nothing sent", async () => {
    reset({ steps: ["claimed", "answered"], sessions: { on: false, backfill: false, key: null } })
    const { home, env } = connectEnv()
    history(home)
    const res = await runCli(["connect", "--no-open"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.pairings[0].body.opener, "installer")
    assert.match(res.stdout, /– Session saving stays off/)
    assert.equal(readStore(home, "config.json"), undefined)
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)
    assert.equal(gw.calls.presign.length, 0)
  })

  test("answer off, with the key the server now gives: this computer recalls, nothing is saved or sent", async () => {
    reset({ steps: ["claimed", "answered"], sessions: { on: false, backfill: false, key: "bnz_connect_key_off", org: "org_acme", scopes: ["bonez:read", "bonez:memory"] } })
    const { home, env } = connectEnv()
    history(home)
    const res = await runCli(["connect", "--no-open"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /– Session saving stays off/)
    assert.doesNotMatch(res.stdout, /Session saving is on/)
    assert.match(readFileSync(join(store(home), "sync.log"), "utf8"), /connect: Session saving stays off; Bonez is connected for recall/)
    const credential = credentialIn(home)
    assert.equal(credential.token, "bnz_connect_key_off")
    assert.equal(credential.org, "org_acme")
    assert.deepEqual(credential.scopes, ["bonez:read", "bonez:memory"])
    assert.equal(credential.session_saving, false)
    assert.equal(credential.server, gw.url)
    assert.equal(readStore(home, "config.json").apiKey, undefined)
    assert.equal(gw.calls.presign.length, 0)
    // A later session start does not offer capture again, and nothing uploads.
    const start = await runCli(["hook", "claude", "session-start"], { env: { ...env, BONEZ_CAPTURE_OFFER: "" }, input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "off-1", cwd: home }) })
    assert.equal(start.stdout, "")
    const st = await runCli(["status"], { env })
    assert.match(st.stdout, /capture: disabled/)
    assert.match(st.stdout, /recall: {3}on/)
    assert.match(st.stdout, /saving: {3}off/)
  })

  test("answer on: the credential holds recall and upload, and the organization the page named", async () => {
    reset({ steps: ["answered"], sessions: { on: true, backfill: false, key: "bnz_connect_key_all", org: "org_acme", scopes: ["bonez:read", "bonez:memory", "bonez:sessions"] } })
    const { home, env } = connectEnv()
    history(home)
    const res = await runCli(["connect"], { env })
    assert.equal(res.status, 0, res.stderr)
    const credential = credentialIn(home)
    assert.deepEqual([credential.token, credential.org, credential.scopes, credential.session_saving], ["bnz_connect_key_all", "org_acme", ["bonez:read", "bonez:memory", "bonez:sessions"], true])
    assert.equal((statSync(join(home, ".bonez", "credentials.json")).mode & 0o777).toString(8), "600")
    const st = await runCli(["status"], { env })
    assert.match(st.stdout, /saving: {3}on/)
  })

  test("on without backfill saves the key and sends nothing", async () => {
    reset({ steps: ["answered"], sessions: { on: true, backfill: false, key: "bnz_connect_key_2" } })
    const { home, env } = connectEnv()
    history(home)
    const res = await runCli(["connect"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(credentialIn(home).token, "bnz_connect_key_2")
    assert.equal(gw.calls.presign.length, 0)
    assert.doesNotMatch(res.stdout, /Adding/)
  })

  test("an expired link, an unknown pairing, a server without the route, or an address that is not https: one line, non-zero", async () => {
    reset({ steps: ["waiting", "expired"] })
    let { home, env } = connectEnv()
    let res = await runCli(["connect"], { env })
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "The setup link expired. Run this again to get a new one.")
    assert.equal(readStore(home, "config.json"), undefined)

    // The stub hands out one secret and checks another: the poll is a 404.
    reset({ issuedSecret: "not-the-one-it-checks" })
    ;({ env } = connectEnv())
    res = await runCli(["connect"], { env })
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "The setup link is no longer valid. Run this again to get a new one.")

    reset({ create: 404 })
    ;({ env } = connectEnv())
    res = await runCli(["connect"], { env })
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "Could not start the Bonez setup: this Bonez server does not offer the setup page yet.")

    reset()
    ;({ env } = connectEnv({ BONEZ_GATEWAY_URL: "http://bonez.example.com" }))
    res = await runCli(["connect"], { env })
    assert.equal(res.status, 1)
    assert.match(res.stderr, /refusing `connect`/)
    assert.equal(gw.calls.pairings.length, 0)
  })

  test("--detach returns at once; the child finishes in the background and writes only to sync.log", async () => {
    reset({ steps: ["waiting", "answered"], sessions: { on: true, backfill: false, key: "bnz_connect_key_3" } })
    const { home, env } = connectEnv()
    const res = await runCli(["connect", "--detach", "--opener", "codex"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, "")
    assert.ok(res.ms < 2000, `connect --detach took ${res.ms}ms`)
    await waitFor(() => readStore(home, "config.json"), { timeoutMs: 8000 })
    assert.equal(credentialIn(home).token, "bnz_connect_key_3")
    assert.equal(gw.calls.pairings[0].body.opener, "codex")
    await waitFor(() => readFileSync(join(store(home), "sync.log"), "utf8").includes("connect: All set."), { timeoutMs: 4000 })
    const log = readFileSync(join(store(home), "sync.log"), "utf8")
    assert.ok(log.includes(`connect: Open this page in your browser to finish setting up Bonez: ${pairUrl()}`), log)
    assert.ok(log.includes("connect: Session saving is on."), log)
    assert.ok(!log.includes("bnz_connect_key_3"), "the key is never logged")
  })

  test("BONEZ_PAIR (the Settings page's command): joins that pairing, opens nothing, then saves the key", async () => {
    reset({ steps: ["claimed", "answered"], sessions: { on: true, backfill: true, key: "bnz_connect_key_4" } })
    const { home, env } = connectEnv({ BONEZ_CONNECT_NO_OPEN: "", BONEZ_PAIR: "K7QM-4XPA.s3cret-poll-token" })
    history(home)
    const res = await runCli(["connect", "--opener", "installer"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.pairings.length, 0, "no pairing of its own")
    const joined = gw.calls.pairingJoin[0].body
    assert.equal(joined.pair, "K7QM-4XPA.s3cret-poll-token")
    assert.equal(joined.opener, "installer")
    assert.deepEqual(joined.tools, [{ id: "claude-code", installed: true }, { id: "codex", installed: true }])
    assert.equal(joined.recent_sessions, 2)
    assert.deepEqual(gw.calls.pairingResult[0], { code: "K7QM-4XPA", secret: "s3cret-poll-token" })
    const lines = res.stdout.trim().split("\n").map((l) => l.trim())
    assert.equal(lines[1], "1  Continue in the Bonez page you started from")
    assert.deepEqual(lines.slice(-5), [
      "· Waiting for you in the browser…",
      "✓ Session saving is on",
      "✓ Added 2 recent sessions  from the last 14 days",
      "",
      "All set. You can close this terminal and the setup page.",
    ])
    assert.doesNotMatch(res.stdout, /Signed in to Bonez/, "the page was signed in already")
    assert.doesNotMatch(res.stdout, /http/, "no link to open: the page is open already")
    assert.equal(credentialIn(home).token, "bnz_connect_key_4")
    assert.ok(readStore(home, "optin.json").connectOpenedAt)
  })

  test("--pair works like BONEZ_PAIR; a wrong, expired or malformed pair is one line, non-zero", async () => {
    reset({ steps: ["answered"], sessions: { on: false, backfill: false, key: null } })
    let { env } = connectEnv()
    let res = await runCli(["connect", "--pair", "k7qm4xpa.s3cret-poll-token"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.pairingJoin[0].body.pair, "K7QM-4XPA.s3cret-poll-token")
    assert.match(res.stdout, /Session saving stays off/)

    reset()
    ;({ env } = connectEnv({ BONEZ_PAIR: "K7QM-4XPA.not-the-secret-at-all" }))
    res = await runCli(["connect"], { env })
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "The setup command is no longer valid. Copy a new one from the Bonez page.")

    reset({ join: 410 })
    ;({ env } = connectEnv({ BONEZ_PAIR: "K7QM-4XPA.s3cret-poll-token" }))
    res = await runCli(["connect"], { env })
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "The setup command expired. Copy a new one from the Bonez page.")

    reset()
    ;({ env } = connectEnv({ BONEZ_PAIR: "nonsense" }))
    res = await runCli(["connect"], { env })
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "The setup command is incomplete. Copy it again from the Bonez page.")
    assert.equal(gw.calls.pairingJoin.length, 0)
    assert.equal(gw.calls.pairings.length, 0)
  })

  test("a hook's background connect ignores a BONEZ_PAIR left in the environment", async () => {
    reset({ steps: ["waiting", "answered"], sessions: { on: false, backfill: false, key: null } })
    const { home, env } = connectEnv({ BONEZ_PAIR: "K7QM-4XPA.s3cret-poll-token" })
    const res = await runCli(["connect", "--detach", "--opener", "codex"], { env })
    assert.equal(res.status, 0, res.stderr)
    await waitFor(() => existsSync(join(store(home), "sync.log")) && readFileSync(join(store(home), "sync.log"), "utf8").includes("stays off"), { timeoutMs: 8000 })
    assert.equal(gw.calls.pairings.length, 1)
    assert.equal(gw.calls.pairingJoin.length, 0)
  })

  test("session start with nothing set up opens the page once and says so; later starts do not", async () => {
    reset({ steps: ["waiting", "answered"], sessions: { on: false, backfill: false, key: null } })
    const { home, env } = connectEnv({ BONEZ_CAPTURE_OFFER: "", BONEZ_OAUTH_CLIENT_ID: "" })
    const start = (agent) =>
      runCli(["hook", agent, "session-start"], { env, input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "c-1", cwd: "/tmp/c" }) })
    const first = await start("claude")
    assert.ok(first.ms < 4500, `hook took ${first.ms}ms`)
    assert.equal(
      JSON.parse(first.stdout).systemMessage,
      `Bonez opened a setup page in your browser to finish connecting. If it did not open: ${pairUrl()}`,
    )
    assert.equal(gw.calls.pairings.length, 1)
    assert.equal(gw.calls.pairings[0].body.opener, "claude-code")
    assert.ok(readStore(home, "optin.json").connectOpenedAt)
    await waitFor(() => gw.calls.pairingResult.length >= 2, { timeoutMs: 4000 })
    assert.equal((await start("claude")).stdout, "")
    assert.equal((await start("cursor")).stdout, "")
    assert.equal(gw.calls.pairings.length, 1)
  })

  test("the hook says nothing when the server has no setup page, or with BONEZ_CAPTURE_OFFER=0", async () => {
    reset({ create: 404 })
    const { home, env } = connectEnv({ BONEZ_CAPTURE_OFFER: "", BONEZ_OAUTH_CLIENT_ID: "" })
    const input = JSON.stringify({ hook_event_name: "SessionStart", session_id: "c-2", cwd: "/tmp/c" })
    const res = await runCli(["hook", "codex", "session-start"], { env, input })
    assert.equal(res.stdout, "")
    assert.ok(readStore(home, "optin.json").connectOpenedAt)
    const off = connectEnv({ BONEZ_CAPTURE_OFFER: "0" })
    assert.equal((await runCli(["hook", "claude", "session-start"], { env: off.env, input })).stdout, "")
    assert.equal(readStore(off.home, "optin.json"), undefined)
    assert.equal(gw.calls.pairings.length, 1)
  })

  test("at most the 200 newest sessions of the last 14 days: what the page is told and what is added", async () => {
    reset({ steps: ["answered"], sessions: { on: true, backfill: false, key: "bnz_connect_cap_1" } })
    let { home, env } = connectEnv()
    for (let i = 0; i < 205; i++) put(join(home, ".claude", "projects", "-work-api", `cap-${i}.jsonl`), "claude-transcript.jsonl", 86_400_000 + i * 60_000)
    let res = await runCli(["connect"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.pairings[0].body.recent_sessions, 200)

    // The same cap on what is added (made small here, so the test need not upload 200): the newest first.
    reset({ steps: ["answered"], sessions: { on: true, backfill: true, key: "bnz_connect_cap_2" } })
    ;({ home, env } = connectEnv({ BONEZ_CONNECT_BACKFILL_MAX: "1" }))
    history(home)
    res = await runCli(["connect"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.pairings[0].body.recent_sessions, 1)
    assert.equal(gw.calls.presign.length, 1)
    assert.equal(gw.calls.presign[0].body.agent, "claude-code", "the newest of the two")
    assert.match(res.stdout, /✓ Added 1 recent session  from the last 14 days/)
  })

  test("tool sign-ins the gateway reports are shown as they arrive", async () => {
    reset({
      steps: ["claimed", "answered"],
      tools: [{ id: "codex", signed_in: true }, { id: "cursor", signed_in: false }],
      sessions: { on: true, backfill: false, key: "bnz_connect_key_6" },
    })
    const { env } = connectEnv()
    const res = await runCli(["connect"], { env })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /✓ Codex signed in/)
    assert.doesNotMatch(res.stdout, /Cursor signed in/)
  })

  // ---- the terminal closes before the answer: the setup still finishes

  const startInput = JSON.stringify({ hook_event_name: "SessionStart", session_id: "c-9", cwd: "/tmp/c" })
  const startConnect = (env) => {
    const child = spawn(process.execPath, [SCRIPT, "connect"], {
      cwd: REPO_ROOT,
      env: { ...process.env, BONEZ_SESSION_SYNC_QUIET_MS: "0", BONEZ_CAPTURE_OFFER: "0", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.resume()
    child.stderr.resume()
    return { child, closed: new Promise((r) => child.on("close", r)) }
  }
  const helperPid = async (home) => waitFor(() => readStore(home, "connect-progress.json")?.pid, { timeoutMs: 8000 })
  const writePending = (home, fields) => {
    mkdirSync(store(home), { recursive: true })
    writeFileSync(join(store(home), "pending-connect.json"), JSON.stringify({
      code: "K7QM-4XPA", secret: "s3cret-poll-token", gateway: gw.url, expiresAt: Date.now() + 25 * 60_000, ...fields,
    }), { mode: 0o600 })
  }

  test("the pairing is written down at once, and the helper finishes alone when the window closes", async () => {
    reset({ steps: ["waiting"], sessions: { on: true, backfill: false, key: "bnz_connect_key_7" } })
    const { home, env } = connectEnv()
    const { child, closed } = startConnect(env)
    const pid = await helperPid(home)
    const pending = readStore(home, "pending-connect.json")
    assert.deepEqual([pending.code, pending.secret, pending.gateway], ["K7QM-4XPA", "s3cret-poll-token", gw.url])
    assert.equal((statSync(join(store(home), "pending-connect.json")).mode & 0o777).toString(8), "600")
    assert.notEqual(pid, child.pid, "the waiting runs in a process of its own")
    child.kill("SIGHUP") // the terminal window closes
    await closed
    gw.answers.pairing.steps = ["answered"] // then the person answers in the browser
    await waitFor(() => readStore(home, "config.json"), { timeoutMs: 8000 })
    assert.equal(credentialIn(home).token, "bnz_connect_key_7")
    assert.equal(readStore(home, "config.json").via, "connect")
    await waitFor(() => readStore(home, "connect-progress.json")?.finished)
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)
  })

  test("terminal and helper both gone before the answer: the next session start collects the key and adds the sessions", async () => {
    reset({ steps: ["waiting"], sessions: { on: true, backfill: true, key: "bnz_connect_key_8" } })
    const { home, env } = connectEnv()
    history(home)
    const { child, closed } = startConnect(env)
    const pid = await helperPid(home)
    child.kill("SIGHUP")
    process.kill(pid, "SIGKILL") // a restart, say: nothing is waiting any more
    await closed
    gw.answers.pairing.steps = ["answered"]
    const before = gw.calls.pairingResult.length

    const res = await runCli(["hook", "claude", "session-start"], { env, input: startInput })
    assert.ok(res.ms < 4500, `hook took ${res.ms}ms`)
    assert.equal(gw.calls.pairingResult.length, before + 1, "one request")
    const cfg = readStore(home, "config.json")
    assert.deepEqual([credentialIn(home).token, cfg.scope, cfg.via, cfg.gateway, cfg.enabled], ["bnz_connect_key_8", "global", "connect", gw.url, true])
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)
    // Nobody saw the answer arrive, so this start says it, once.
    assert.match(JSON.parse(res.stdout).systemMessage, /^Bonez is saving your sessions on this computer now.*being added in the background\.$/)
    await waitFor(() => gw.calls.presign.length === 2, { timeoutMs: 8000 })
    assert.ok(gw.calls.presign.every((c) => c.headers.authorization === "Bearer bnz_connect_key_8"))
    // The background worker tells the setup page too, then forgets the pairing it was handed.
    await waitFor(() => gw.calls.pairingProgress.at(-1)?.body.done === true, { timeoutMs: 8000 })
    assert.deepEqual(gw.calls.pairingProgress.at(-1).body, { pair: "K7QM-4XPA.s3cret-poll-token", found: 2, sent: 2, done: true })
    await waitFor(() => !existsSync(join(store(home), "backfill-pairing.json")), { timeoutMs: 4000 })
    assert.equal((await runCli(["hook", "claude", "session-start"], { env, input: startInput })).stdout, "")
  })

  test("a pending pairing still waiting, with nobody polling: the start says nothing and a helper takes it up", async () => {
    reset({ steps: ["claimed"], sessions: { on: true, backfill: false, key: "bnz_connect_key_9" } })
    const { home, env } = connectEnv()
    writePending(home)
    const res = await runCli(["hook", "codex", "session-start"], { env, input: startInput })
    assert.equal(res.stdout, "")
    assert.ok(readStore(home, "pending-connect.json"))
    await helperPid(home)
    gw.answers.pairing.steps = ["answered"]
    await waitFor(() => readStore(home, "config.json"), { timeoutMs: 8000 })
    assert.equal(credentialIn(home).token, "bnz_connect_key_9")
  })

  test("an expired, unknown or long-gone pending pairing is cleared and nothing is saved", async () => {
    reset({ steps: ["expired"] })
    let { home, env } = connectEnv()
    writePending(home, { expiresAt: Date.now() - 60_000 })
    let res = await runCli(["hook", "claude", "session-start"], { env, input: startInput })
    assert.equal(res.stdout, "")
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)
    assert.equal(readStore(home, "config.json"), undefined)

    reset({ issuedSecret: "x", secret: "the-server-forgot-it" })
    ;({ home, env } = connectEnv())
    writePending(home)
    res = await runCli(["hook", "cursor", "session-start"], { env, input: startInput })
    assert.equal(res.stdout, "")
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)

    reset({ steps: ["answered"], sessions: { on: true, backfill: false, key: "bnz_too_late" } })
    ;({ home, env } = connectEnv())
    writePending(home, { expiresAt: Date.now() - 9 * 86_400_000 })
    res = await runCli(["hook", "claude", "session-start"], { env, input: startInput })
    assert.equal(gw.calls.pairingResult.length, 0, "past the gateway's 7 days: not even asked")
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)
    assert.equal(readStore(home, "config.json"), undefined)
  })

  test("the session start stays silent and fast when the gateway is down or hangs, and keeps the pairing", async () => {
    const closed = await new Promise((r) => { const srv = createServer().listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => r(port)) }) })
    let { home, env } = connectEnv()
    writePending(home, { gateway: `http://127.0.0.1:${closed}` })
    let res = await runCli(["hook", "claude", "session-start"], { env, input: startInput })
    assert.equal(res.status, 0)
    assert.equal(res.stdout, "")
    assert.equal(res.stderr, "")
    assert.ok(res.ms < 2500, `hook took ${res.ms}ms`)
    assert.ok(readStore(home, "pending-connect.json"), "kept for the next start")

    const sockets = []
    const hang = await new Promise((r) => { const srv = createServer((s) => sockets.push(s)).listen(0, "127.0.0.1", () => r(srv)) })
    try {
      ;({ home, env } = connectEnv())
      writePending(home, { gateway: `http://127.0.0.1:${hang.address().port}` })
      res = await runCli(["hook", "codex", "session-start"], { env, input: startInput })
      assert.equal(res.stdout, "")
      assert.ok(res.ms < 3500, `hook took ${res.ms}ms against a gateway that never answers`)
      assert.ok(readStore(home, "pending-connect.json"))
    } finally {
      for (const s of sockets) s.destroy()
      hang.close()
    }
  })

  // install.sh's side of `install-ui`: one tab-separated event per line on stdin.
  const events = (...rows) => rows.map((r) => r.join("\t")).join("\n") + "\n"
  const installRows = [
    ["working", "Claude Code"],
    ["tool", "done", "Claude Code", "added", "Next: /mcp › bonez › Authenticate"],
    ["working", "Codex"],
    ["tool", "done", "Codex", "added", "Signed in"],
    ["tool", "skipped", "OpenCode", "not found", ""],
    ["claude-app", "https://claude.ai/customize/connectors?modal=add-custom-connector"],
  ]
  // A terminal as install.sh starts it, without one: BONEZ_FORCE_TTY draws the full screen into the pipe.
  const screenEnv = (extra = {}) => connectEnv({ BONEZ_FORCE_TTY: "1", TERM: "xterm-256color", TERM_PROGRAM: "", COLUMNS: "80", LINES: "40", ...extra })

  test("install-ui `end 0`: the tool rows and All set, on the full screen and in plain lines; no setup is started", async () => {
    reset()
    let { home, env } = screenEnv()
    let res = await runCli(["install-ui"], { env, input: events(...installRows, ["end", "0"]) })
    assert.equal(res.status, 0, res.stderr)
    const s = screenOf(res.stdout)
    assert.ok(s.entered && s.restored, "the screen is taken and given back")
    assert.ok(s.frame.includes("  ✓ Codex         added      Signed in"), s.frame.join("\n"))
    assert.ok(s.frame.includes("  All set. Bonez is in your coding tools."))
    assert.deepEqual(s.summary.filter(Boolean), [
      "  bonez  Connecting your coding tools",
      "  ✓ Claude Code   added      Next: /mcp › bonez › Authenticate",
      "  ✓ Codex         added      Signed in",
      "  – OpenCode      not found",
      "  · Optional: Claude app → claude.ai/customize/connectors",
      "  All set. Bonez is in your coding tools.",
    ])
    assert.equal(gw.calls.pairings.length + gw.calls.pairingJoin.length, 0, "no pairing")
    assert.equal(existsSync(join(store(home), "pending-connect.json")), false)

    // From the Settings page (BONEZ_PAIR) the page finishes it: the screen says to go back to it.
    ;({ env } = screenEnv({ BONEZ_PAIR: "K7QM-4XPA.s3cret-poll-token" }))
    res = await runCli(["install-ui"], { env, input: events(...installRows, ["end", "0"]) })
    assert.equal(res.status, 0, res.stderr)
    assert.ok(screenOf(res.stdout).summary.includes("    Go back to the Bonez page in your browser to finish."))
    assert.equal(gw.calls.pairingJoin.length, 0)

    // A pipe, CI or TERM=dumb: plain lines, no escape code, the same words.
    ;({ env } = connectEnv({ TERM: "dumb" }))
    res = await runCli(["install-ui"], { env, input: events(...installRows, ["end", "0"]) })
    assert.equal(res.status, 0, res.stderr)
    assert.doesNotMatch(res.stdout, /\x1b/)
    const plain = res.stdout.split("\n").filter(Boolean)
    assert.deepEqual(plain.slice(-5), [
      "  ✓ Claude Code   added      Next: /mcp › bonez › Authenticate",
      "  ✓ Codex         added      Signed in",
      "  – OpenCode      not found",
      "  · Optional: Claude app → claude.ai/customize/connectors",
      "  All set. Bonez is in your coding tools.",
    ])
    assert.ok(!res.stdout.includes("adding"), "no working row in plain lines")
  })

  test("install-ui `end 1` goes on to connect on the same screen, and finishes with the summary", async () => {
    reset({ steps: ["waiting", "claimed", "answered"], sessions: { on: true, backfill: true, key: "bnz_connect_key_ui" } })
    const { home, env } = screenEnv()
    history(home)
    const res = await runCli(["install-ui"], { env, input: events(...installRows, ["end", "1"]) })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.pairings.length, 1)
    assert.equal(gw.calls.pairings[0].body.opener, "installer")
    assert.equal(credentialIn(home).token, "bnz_connect_key_ui")
    const s = screenOf(res.stdout)
    assert.ok(s.entered && s.restored)
    assert.equal(res.stdout.split("\x1b[?1049h").length, 2, "one screen, from the first tool to the end")
    // The last frame: the tool rows, the panel, the events and All set, all on one screen.
    for (const l of ["  ✓ Codex         added      Signed in", "  ✓ Session saving is on", "  All set. You can close this terminal and the setup page."]) {
      assert.ok(s.frame.includes(l), s.frame.join("\n"))
    }
    assert.ok(s.frame.some((l) => l.includes("Finish in your browser")))
    assert.deepEqual(s.summary.filter(Boolean), [
      "  bonez  Connecting your coding tools",
      "  ✓ Claude Code   added      Next: /mcp › bonez › Authenticate",
      "  ✓ Codex         added      Signed in",
      "  – OpenCode      not found",
      "  · Optional: Claude app → claude.ai/customize/connectors",
      "  ✓ Signed in to Bonez in the browser",
      "  ✓ Session saving is on",
      "  ✓ Added 2 recent sessions  from the last 14 days",
      "  All set. You can close this terminal and the setup page.",
    ])
  })

  test("install-ui `fail`: the failure is on the screen, no setup starts, non-zero; a pipe closed early is a failure too", async () => {
    reset()
    let { env } = screenEnv()
    let res = await runCli(["install-ui"], {
      env,
      input: events(installRows[0], ["tool", "failed", "Cursor", "failed", ""], ["detail", "cursor: permission denied"], ["fail", "Bonez could not be added to Cursor."], ["end", "1"]),
    })
    assert.equal(res.status, 1)
    assert.equal(gw.calls.pairings.length, 0, "no connect after a failure")
    let s = screenOf(res.stdout)
    assert.ok(s.restored)
    assert.ok(s.summary.includes("  ✗ Cursor        failed"))
    assert.ok(s.summary.includes("    cursor: permission denied"), "a failed tool keeps its details")
    assert.ok(s.summary.includes("  ✗ Bonez could not be added to Cursor."))
    assert.ok(!s.summary.some((l) => l.includes("All set")))

    // install.sh died: the pipe closes with no `end`.
    ;({ env } = screenEnv())
    res = await runCli(["install-ui"], { env, input: events(installRows[0], installRows[1]) })
    assert.equal(res.status, 1)
    s = screenOf(res.stdout)
    assert.ok(s.restored)
    assert.ok(s.summary.includes("  ✗ The installer stopped before it finished. Run it again."))

    // Plain: the failure is the bare words on stderr.
    ;({ env } = connectEnv({ TERM: "dumb" }))
    res = await runCli(["install-ui"], { env, input: events(["fail", "Bonez could not be added to Cursor."], ["end", "0"]) })
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "Bonez could not be added to Cursor.")
    assert.equal(gw.calls.pairings.length, 0)
  })

  test("install-ui `end 1` against an address that is not https, or a failed pairing: one ✗ line, the screen given back, non-zero", async () => {
    reset({ create: 404 })
    let { env } = screenEnv()
    let res = await runCli(["install-ui"], { env, input: events(...installRows, ["end", "1"]) })
    assert.equal(res.status, 1)
    let s = screenOf(res.stdout)
    assert.ok(s.restored)
    assert.ok(s.summary.includes("  ✗ Could not start the Bonez setup: this Bonez server does not offer the setup page yet."), s.summary.join("\n"))

    reset()
    ;({ env } = screenEnv({ BONEZ_GATEWAY_URL: "http://bonez.example.com" }))
    res = await runCli(["install-ui"], { env, input: events(...installRows, ["end", "1"]) })
    assert.equal(res.status, 1)
    s = screenOf(res.stdout)
    assert.ok(s.restored)
    assert.ok(s.summary.includes("  ✗ The Bonez server address is not a plain https address."), s.summary.join("\n"))
    assert.equal(gw.calls.pairings.length, 0)
  })

  test("install-ui on Ctrl-C: the screen is given back with what was done, exit 130", async () => {
    reset()
    const { env } = screenEnv()
    const child = spawn(process.execPath, [SCRIPT, "install-ui"], { cwd: REPO_ROOT, env: { ...process.env, ...env } })
    let stdout = ""
    child.stdout.on("data", (d) => (stdout += d))
    const closed = new Promise((r) => child.on("close", (status) => r(status)))
    child.stdin.write(events(...installRows.slice(0, 4)))
    await waitFor(() => stdout.includes("Signed in"), { timeoutMs: 5000 })
    child.kill("SIGINT")
    assert.equal(await closed, 130)
    const s = screenOf(stdout)
    assert.ok(s.restored, "the cursor and the normal screen are back")
    assert.ok(s.summary.includes("  ✓ Codex         added      Signed in"), s.summary.join("\n"))
  })

  test("install-ui keeps Codex's sign-in link through connect, and in the summary until the gateway says Codex signed in", async () => {
    const url = `https://auth.bonez.io/authorize?client_id=qFX0&state=${"s".repeat(240)}&end`
    const rows = [
      ["tool", "done", "Claude Code", "added", "Next: /mcp › bonez › Authenticate"],
      ["tool", "done", "Codex", "added", "Signing in, in your browser…"],
      ["detail", `Sign-in link: ${url}`],
      ["tool", "done", "Cursor", "added", "Next: reload, then MCPs › bonez › Authenticate"],
    ]
    for (const signedIn of [false, true]) {
      reset({
        steps: ["waiting", "claimed", "waiting", "answered"],
        ...(signedIn && { tools: [{ id: "codex", signed_in: true }] }),
        sessions: { on: true, backfill: false, key: "bnz_connect_key_link" },
      })
      const { env } = screenEnv({ LINES: "24" })
      const res = await runCli(["install-ui"], { env, input: events(...rows, ["end", "1"]) })
      assert.equal(res.status, 0, res.stderr)
      const s = screenOf(res.stdout)
      // On the screen while the browser step runs (the panel is up, the other tools folded), the link stays.
      const withPanel = s.frames.map((f) => unstyled(f)).filter((f) => f.includes("Finish in your browser"))
      assert.ok(withPanel.length > 0)
      assert.ok(withPanel[0].includes(`    Sign-in link: ${url}`), withPanel[0])
      for (const f of s.frames) assert.ok(drawnRows(f, 80) <= 24, unstyled(f))
      assert.equal(s.summary.includes(`    Sign-in link: ${url}`), !signedIn, s.summary.join("\n"))
      assert.equal(s.summary.includes("  ✓ Codex signed in"), signedIn)
      if (signedIn) assert.ok(!s.frame.some((l) => l.includes("Sign-in link")), "gone from the screen once signed in")
    }
  })

  test("--help lists install-ui and exits 0; the dispatcher keeps the lines install.sh greps for", async () => {
    const res = await runCli(["--help"])
    assert.equal(res.status, 0)
    assert.match(res.stdout, /bonez-session-sync\.mjs install-ui /)
    assert.match(res.stdout, /bonez-session-sync\.mjs connect /)
    assert.equal((await runCli(["no-such-command"])).status, 1)
    // install.sh's `can`: grep -Eq "case [\"']$1[\"']:" bin/bonez-session-sync.mjs
    const source = readFileSync(SCRIPT, "utf8")
    for (const sub of ["connect", "install-ui"]) assert.match(source, new RegExp(`case ["']${sub}["']:`))
  })

  test("--demo plays the installer with no network and no file", async () => {
    reset()
    for (const joining of [[], ["--joining"]]) {
      const { home, env } = connectEnv()
      const res = await runCli(["connect", "--demo", ...joining, "--speed=50"], { env })
      assert.equal(res.status, 0, res.stderr)
      assert.match(res.stdout, /Keep this terminal open/)
      assert.match(res.stdout, /All set\./)
      assert.doesNotMatch(res.stdout, /\x1b/)
      assert.deepEqual(readdirSync(home), [], "nothing written")
    }
    assert.equal(Object.values(gw.calls).reduce((n, c) => n + c.length, 0), 0, "nothing sent")
  })
})

describe("the installer's terminal view degrades cleanly", () => {
  const tty = (extra = {}) => {
    let out = ""
    return { stream: { isTTY: true, columns: 80, write: (s) => { out += s }, ...extra }, text: () => out }
  }
  test("a terminal gets colour marks and a spinner; NO_COLOR keeps the spinner without colour", async () => {
    const { createView, terminalCaps } = await import("../bin/lib/connect-tui.mjs")
    const t = tty()
    const view = createView({ out: t.stream, caps: terminalCaps({ stream: t.stream, env: { TERM: "xterm-256color" }, platform: "darwin" }) })
    view.waiting("Waiting for you in the browser…", Date.now() + 60_000)
    view.done("Session saving is on")
    view.end()
    assert.match(t.text(), /\x1b\[32m✓\x1b\[0m Session saving is on/, "the mark is green, the words are not")
    assert.match(t.text(), /\x1b\[33m⠋/)
    const n = tty()
    const plainColour = createView({ out: n.stream, caps: terminalCaps({ stream: n.stream, env: { TERM: "xterm", NO_COLOR: "" }, platform: "darwin" }) })
    plainColour.waiting("Waiting", 0)
    plainColour.done("Done")
    plainColour.end()
    assert.doesNotMatch(n.text(), /\x1b\[\d+m/)
    assert.match(n.text(), /⠋ Waiting/)
  })
  test("TERM=dumb, CI or a pipe: plain lines, no escape code; a Windows console gets ASCII marks", async () => {
    const { terminalCaps, createView } = await import("../bin/lib/connect-tui.mjs")
    for (const env of [{ TERM: "dumb" }, { TERM: "xterm", CI: "true" }]) {
      const t = tty()
      const view = createView({ out: t.stream, caps: terminalCaps({ stream: t.stream, env, platform: "darwin" }) })
      view.waiting("Waiting", Date.now() + 60_000)
      view.progress(1, 3)
      view.done("Done")
      view.close()
      assert.doesNotMatch(t.text(), /\x1b/)
      assert.equal(t.text(), "  · Waiting\n  ✓ Done\n")
    }
    assert.equal(terminalCaps({ stream: { isTTY: false }, env: {}, platform: "darwin" }).live, false)
    const win = terminalCaps({ stream: { isTTY: true }, env: { TERM: "xterm" }, platform: "win32" })
    assert.equal(win.links, false)
    assert.equal(win.unicode, false)
    assert.equal(terminalCaps({ stream: { isTTY: true }, env: { WT_SESSION: "1" }, platform: "win32" }).unicode, true)
  })
})

// The full screen as a test sees it: the frames drawn on the alternate screen, the last one, and the summary
// left in the scrollback once the screen is given back.
const ALT_ON = "\x1b[?1049h"
const ALT_OFF = "\x1b[?25h\x1b[?1049l"
function unstyled(s) {
  return s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "")
}
// Rows a frame takes on a terminal `cols` wide: a line longer than the width wraps.
function drawnRows(frame, cols) {
  return unstyled(frame).split("\n").reduce((n, l) => n + Math.max(1, Math.ceil([...l].length / cols)), 0)
}
function screenOf(text) {
  const at = text.lastIndexOf(ALT_OFF)
  const during = at < 0 ? text : text.slice(0, at)
  // Taking the screen clears it (`ESC[H ESC[2J`); every frame after that starts at the top left.
  const frames = during.split("\x1b[H").slice(2)
  return {
    entered: text.startsWith(ALT_ON),
    restored: at >= 0 && text.indexOf(ALT_OFF) === at,
    frames,
    frame: unstyled(frames.at(-1) ?? "").split("\n"),
    summary: at < 0 ? [] : unstyled(text.slice(at + ALT_OFF.length)).split("\n"),
  }
}

describe("the installer's screen: the Bonez mark, columns, the panel, links and the width", () => {
  // The screen installs process handlers while it is up (signals, exit, a crash); every test gives the screen back,
  // and with it every handler, so the test runner keeps only its own.
  const watched = ["exit", "SIGINT", "SIGTERM", "SIGHUP", "SIGWINCH", "uncaughtException", "unhandledRejection"]
  const listeners = () => Object.fromEntries(watched.map((e) => [e, process.listenerCount(e)]))
  let before0
  before(() => {
    before0 = listeners()
  })
  after(() => {
    assert.deepEqual(listeners(), before0, "a screen left process handlers installed")
  })

  const term = ({ columns = 80, rows = 40, env = { TERM: "xterm-256color" }, platform = "darwin" } = {}) => {
    let out = ""
    const stream = { isTTY: true, columns, rows, write: (s) => { out += s } }
    return { stream, env, platform, text: () => out }
  }
  const open = async (t) => {
    const { createView, terminalCaps } = await import("../bin/lib/connect-tui.mjs")
    return createView({ out: t.stream, caps: terminalCaps(t) })
  }

  test("it takes the alternate screen and gives it back with a summary; its handlers live only while it is up", async () => {
    const { activeView } = await import("../bin/lib/connect-tui.mjs")
    const t = term()
    const view = await open(t)
    assert.equal(t.text(), "", "nothing is drawn, and nothing installed, before the first change")
    assert.deepEqual(listeners(), before0)
    view.header()
    assert.equal(activeView(), view)
    assert.ok(watched.every((e) => process.listenerCount(e) === before0[e] + 1), "one handler per event while up")
    view.tool("done", "Claude Code", "added", "Next: /mcp › bonez › Authenticate")
    view.end()
    view.end() // a second end (the exit handler after an explicit one) does nothing
    assert.equal(activeView(), undefined)
    assert.deepEqual(listeners(), before0)
    const s = screenOf(t.text())
    assert.ok(s.entered && s.restored, "alternate screen on, then off, exactly once")
    assert.ok(t.text().includes("\x1b[?25l"), "the cursor is hidden while it draws")
    assert.deepEqual(s.summary.filter(Boolean), ["  bonez  Connecting your coding tools", "  ✓ Claude Code   added      Next: /mcp › bonez › Authenticate"])
    // A view that never drew takes nothing and gives nothing back.
    const quiet = term()
    ;(await open(quiet)).end()
    assert.equal(quiet.text(), "")
    assert.deepEqual(listeners(), before0)
  })

  test("the header is the drawn wordmark in ink with the dim line under it; ASCII gets the word", async () => {
    const { WORDMARK } = await import("../bin/lib/connect-tui.mjs")
    assert.equal(WORDMARK.length, 4)
    assert.ok(WORDMARK.every((row) => /^[ ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█]+$/.test(row) && [...row].length <= 40))
    const t = term()
    const view = await open(t)
    view.header()
    view.end()
    assert.deepEqual(screenOf(t.text()).frame.slice(0, 7), ["", ...WORDMARK.map((r) => `  ${r}`), "", "  Connecting your coding tools"])
    assert.ok(t.text().includes(`  ${WORDMARK[0]}\x1b[K`), "the wordmark is never coloured")
    const a = term({ platform: "win32" })
    const ascii = await open(a)
    ascii.header()
    ascii.end()
    assert.deepEqual(screenOf(a.text()).frame.filter(Boolean), ["  bonez  Connecting your coding tools"])
  })

  test("tool rows are columns that fit the width; a next step that does not fit goes under the state", async () => {
    const t = term()
    const view = await open(t)
    view.toolWorking("Claude Code")
    assert.ok(screenOf(t.text()).frame.includes("  · Claude Code   adding…"), "the tool being added has a yellow dot")
    view.tool("done", "Claude Code", "added", "Next: /mcp › bonez › Authenticate")
    view.tool("done", "Cursor", "added", "Next: a step far too long to share its line with the tool's name and state, so it wraps")
    view.end()
    const { frame, summary } = screenOf(t.text())
    for (const shown of [frame, summary]) {
      const at = shown.indexOf("  ✓ Claude Code   added      Next: /mcp › bonez › Authenticate")
      assert.ok(at > 0, shown.join("\n"))
      assert.equal(shown[at + 1], "  ✓ Cursor        added")
      assert.match(shown[at + 2], /^ {18}Next: a step far too long/)
    }
    assert.ok(!frame.some((l) => l.includes("adding…")), "the working row gives way to the result")
    assert.match(t.text(), /\x1b\[32m✓\x1b\[0m Claude Code/)
  })

  test("the Claude app is one dim line: a link where the terminal has links, a short place to go elsewhere", async () => {
    const { CLAUDE_CONNECTOR_DEMO_URL: url } = await import("../bin/lib/connect-tui.mjs")
    const it = term({ env: { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" } })
    const linked = await open(it)
    linked.claudeApp(url)
    linked.end()
    assert.ok(it.text().includes(`\x1b]8;;${url}\x1b\\Optional: add Bonez to the Claude app ↗\x1b]8;;\x1b\\`))
    assert.equal(screenOf(it.text()).frame.filter((l) => l.includes("Claude app")).length, 1)
    const ap = term({ env: { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" } })
    const unlinked = await open(ap)
    unlinked.claudeApp(url)
    unlinked.end()
    assert.doesNotMatch(ap.text(), /\x1b\]8/)
    assert.deepEqual(screenOf(ap.text()).frame.filter((l) => l.includes("Claude app")), ["  · Optional: Claude app → claude.ai/customize/connectors"])
    assert.ok(screenOf(ap.text()).summary.includes("  · Optional: Claude app → claude.ai/customize/connectors"))
  })

  test("the panel stays inside 80 columns, says where to continue, and keeps the waiting time under its edge", async () => {
    for (const [joining, first] of [[true, "1  Continue in the Bonez page you started from"], [false, "1  Sign in on the Bonez page that just opened"]]) {
      const t = term()
      const view = await open(t)
      view.header()
      view.tool("done", "Claude Code", "added", "Next: /mcp › bonez › Authenticate")
      view.finish({ joining, url: "https://app.bonez.io/settings/connect-tools?pair=K7QM-4XPA", opened: true })
      view.waiting("Waiting for you in the browser…", Date.now() + 29 * 60_000)
      view.end()
      const shown = screenOf(t.text()).frame
      assert.ok(shown.every((l) => [...l].length <= 80), shown.join("\n"))
      assert.ok(shown.some((l) => l.includes(first)))
      assert.ok(shown.some((l) => l.includes("Keep this terminal open.")))
      assert.equal(shown.some((l) => l.includes("pair=K7QM-4XPA")), !joining)
      assert.ok(shown.includes("  ✓ Claude Code   added      Next: /mcp › bonez › Authenticate"), shown.join("\n"))
      // One blank row of padding inside the top and bottom edges, no more.
      const top = shown.findIndex((l) => l.includes("╭"))
      const bottom = shown.findIndex((l) => l.includes("╰"))
      const blank = (l) => /^ *│ *│$/.test(l)
      assert.ok(blank(shown[top + 1]) && !blank(shown[top + 2]) && blank(shown[bottom - 1]) && !blank(shown[bottom - 2]))
      const edge = shown[bottom].length
      assert.equal(shown.find((l) => l.includes("min left")).length, edge, "the time ends under the panel's edge")
    }
  })

  test("a short terminal keeps the header and the live line; the middle gives way", async () => {
    const t = term({ rows: 14 })
    const view = await open(t)
    view.header()
    for (const name of ["Claude Code", "Codex", "Cursor", "OpenCode"]) view.tool("done", name, "added")
    view.finish({ joining: false, url: "https://app.bonez.io/settings/connect-tools?pair=K7QM-4XPA", opened: true })
    view.waiting("Waiting for you in the browser…", Date.now() + 29 * 60_000)
    for (let i = 0; i < 6; i++) view.done(`Tool ${i} signed in`)
    view.end()
    const { frames, summary } = screenOf(t.text())
    for (const f of frames) assert.ok(unstyled(f).split("\n").length <= 14, unstyled(f))
    const last = unstyled(frames.at(-1)).split("\n")
    assert.equal(last[1], "  bonez  Connecting your coding tools", "a one-line header")
    assert.ok(last.includes("  ✓ Claude Code, Codex, Cursor, OpenCode added"), "the tools fold into one line")
    assert.match(last.at(-1), /Waiting for you in the browser…/)
    // The scrollback keeps everything: every tool and every event.
    for (let i = 0; i < 6; i++) assert.ok(summary.includes(`  ✓ Tool ${i} signed in`))
    assert.ok(summary.includes("  ✓ OpenCode      added"))
  })

  // install.sh's Codex sign-in link: about 300 characters.
  const LONG_URL = `https://auth.bonez.io/authorize?response_type=code&client_id=qFX0abcdefghijklmnopqrstuvwxyz012345&redirect_uri=${encodeURIComponent("http://127.0.0.1:8787/callback")}&scope=${encodeURIComponent("openid offline_access bonez:read bonez:memory bonez:write")}&state=${"s".repeat(64)}&code_challenge=${"c".repeat(43)}&code_challenge_method=S256&end`
  const withCodexLink = (view) => {
    view.header()
    view.tool("done", "Claude Code", "added", "Next: /mcp › bonez › Authenticate")
    view.tool("done", "Codex", "added", "Signing in, in your browser…")
    view.detail(`Sign-in link: ${LONG_URL}`)
    view.tool("done", "Cursor", "added", "Next: reload, then MCPs › bonez › Authenticate")
    view.finish({ joining: false, url: "https://app.bonez.io/connect?pair=K7QM-4XPA", opened: true })
    view.waiting("Waiting for you in the browser…", Date.now() + 29 * 60_000)
  }

  test("a long sign-in link: one row with its middle cut where the terminal shows links, still opening the whole address", async () => {
    assert.ok(LONG_URL.length > 280)
    const t = term({ rows: 40, env: { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" } })
    const view = await open(t)
    withCodexLink(view)
    view.end()
    const { frames, frame, summary } = screenOf(t.text())
    for (const f of frames) {
      assert.ok(unstyled(f).split("\n").every((l) => [...l].length <= 79), "nothing reaches the last column")
      assert.ok(drawnRows(f, 80) <= 40)
    }
    const shown = frame.find((l) => l.includes("Sign-in link:"))
    assert.match(shown, /^ {4}Sign-in link: https:\/\/auth\.bonez\.io\/auth[^…]*…[^…]*code_challenge_method=S256&end$/)
    assert.equal([...shown].length, 79)
    assert.ok(t.text().includes(`\x1b]8;;${LONG_URL}\x1b\\`), "the link opens the whole address")
    assert.ok(summary.includes(`    Sign-in link: ${LONG_URL}`), "the scrollback keeps the whole address")
  })

  test("a long sign-in link where the terminal has no links: drawn whole over several rows, and the rows count", async () => {
    for (const rows of [40, 24, 14]) {
      const t = term({ rows, env: { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" } })
      const view = await open(t)
      withCodexLink(view)
      for (let i = 0; i < 5; i++) view.done(`Step ${i}`)
      view.end()
      const { frames, summary } = screenOf(t.text())
      for (const f of frames) assert.ok(drawnRows(f, 80) <= rows, `${drawnRows(f, 80)} rows on a ${rows}-row terminal:\n${unstyled(f)}`)
      if (rows >= 24) assert.ok(screenOf(t.text()).frame.includes(`    Sign-in link: ${LONG_URL}`), `rows ${rows}`)
      assert.match(unstyled(frames.at(-1)), /Waiting for you in the browser…/, "the live line stays")
      assert.ok(summary.includes(`    Sign-in link: ${LONG_URL}`))
    }
  })

  test("the Codex sign-in link stays when the tools fold, until Codex signs in; then it goes, from the summary too", async () => {
    const t = term({ rows: 24, env: { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" } })
    const view = await open(t)
    withCodexLink(view)
    let { frame } = screenOf(t.text())
    assert.ok(frame.includes("  ✓ Claude Code, Cursor added"), frame.join("\n"))
    assert.ok(frame.includes("  ✓ Codex         added      Signing in, in your browser…"), frame.join("\n"))
    assert.ok(frame.some((l) => l.startsWith("    Sign-in link: https://")))
    view.toolSignedIn("Codex")
    view.end()
    let summary
    ;({ frame, summary } = screenOf(t.text()))
    assert.ok(frame.includes("  ✓ Claude Code, Codex, Cursor added"), frame.join("\n"))
    assert.ok(!frame.some((l) => l.includes("Sign-in link")))
    assert.ok(frame.includes("  ✓ Codex signed in"))
    assert.ok(!summary.some((l) => l.includes("Sign-in link")), "signed in: the link is not left behind")
    assert.ok(summary.includes("  ✓ Codex signed in"))

    // A row sent again replaces the row and its details: install.sh can say Codex signed in itself.
    const again = term({ rows: 40 })
    const resent = await open(again)
    resent.tool("done", "Codex", "added", "Signing in, in your browser…")
    resent.detail(`Sign-in link: ${LONG_URL}`)
    resent.tool("done", "Cursor", "added")
    resent.tool("done", "Codex", "added", "Signed in")
    resent.detail("a note for Codex")
    resent.end()
    const s = screenOf(again.text())
    assert.deepEqual(s.frame.filter((l) => /Codex|Cursor|note|Sign-in/.test(l)), [
      "  ✓ Codex         added      Signed in",
      "    a note for Codex",
      "  ✓ Cursor        added",
    ])
  })

  test("a failure is a red ✗ on the screen and in the summary; Ctrl-C leaves what is left to do", async () => {
    const t = term()
    const view = await open(t)
    view.tool("done", "Codex", "added", "Signed in")
    view.tool("failed", "Cursor", "failed", undefined, ["cursor: permission denied", "Fix: chmod u+w ~/.cursor"])
    view.fail("Could not start the Bonez setup: could not reach gateway.bonez.io.")
    view.end()
    const { frame, summary } = screenOf(t.text())
    assert.match(t.text(), /\x1b\[31m✗\x1b\[0m Could not start/)
    for (const shown of [frame, summary]) {
      assert.ok(shown.includes("  ✗ Could not start the Bonez setup: could not reach gateway.bonez.io."), shown.join("\n"))
      assert.ok(shown.includes("    Fix: chmod u+w ~/.cursor"), "a failed tool keeps its own words")
    }

    const c = term()
    const waiting = await open(c)
    waiting.setLeaving("Setup goes on in the background and finishes when you answer in the browser:", "https://app.bonez.io/connect?pair=K7QM-4XPA")
    waiting.finish({ joining: false, url: "https://app.bonez.io/connect?pair=K7QM-4XPA", opened: true })
    waiting.waiting("Waiting for you in the browser…", Date.now() + 60_000)
    waiting.end({ interrupted: true })
    assert.deepEqual(screenOf(c.text()).summary.filter(Boolean).slice(-2), [
      "  · Setup goes on in the background and finishes when you answer in the browser:",
      "    https://app.bonez.io/connect?pair=K7QM-4XPA",
    ])
  })
})
