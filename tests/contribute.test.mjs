// Tests for contribute/bonez-contribute.mjs: the one-time uploader behind a team's share link.
//
// Every test builds a home folder with real git checkouts (ssh, https and fork remotes, one outside the team's
// repositories, one folder that is no checkout) and Claude Code, Codex and Cursor histories in them, then runs the
// program against a stub of the server's contribute routes (tests/lib/stub-contribute.mjs).
//
// Run: node --test tests/contribute.test.mjs   (or ./tests/test_contribute.sh)
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { gunzipSync } from "node:zlib"

import { startStubContribute } from "./lib/stub-contribute.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, "..")
const PROGRAM = join(REPO_ROOT, "contribute", "bonez-contribute.mjs")
// BONEZ_CONTRIBUTE_BIN: run a compiled binary instead of the script (the release workflow tests what it ships).
const BINARY = process.env.BONEZ_CONTRIBUTE_BIN && resolve(process.env.BONEZ_CONTRIBUTE_BIN)
process.env.BONEZ_CONTRIBUTE_NO_MAIN = "1"
const mod = await import("../contribute/bonez-contribute.mjs")
delete process.env.BONEZ_CONTRIBUTE_NO_MAIN

// Token-shaped secrets are put together at run time: a committed one, even fake, trips secret scanners.
const FAKE_GITHUB_TOKEN = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("_")
const FAKE_API_KEY = ["sk", "live", "ABCDEFGHIJKLMNOPQRSTUVWX"].join("_")
const DAY = 86_400_000

// Hosted Windows TEMP uses a DOS short name (RUNNER~1). Cursor slugs are built from the
// visible workspace path, which directory listings spell in full. Use the runner workspace temp.
const fresh = (prefix) => mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), `bonez-contribute-${prefix}-`))
const fixture = (name, cwd) =>
  readFileSync(join(HERE, "fixtures", name), "utf8")
    .replaceAll("{{FAKE_GITHUB_TOKEN}}", FAKE_GITHUB_TOKEN)
    .replaceAll("{{FAKE_API_KEY}}", FAKE_API_KEY)
    .replaceAll("/tmp/bonez-session-sync-fixture-repo", () => JSON.stringify(cwd ?? "").slice(1, -1))
const age = (path, ms) => {
  const t = new Date(Date.now() - ms)
  utimesSync(path, t, t)
}
const write = (path, text, ageMs = DAY) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  age(path, ageMs)
}
const gitInit = (dir, remotes) => {
  mkdirSync(dir, { recursive: true })
  execFileSync("git", ["init", "-q", dir])
  for (const [name, url] of Object.entries(remotes)) execFileSync("git", ["-C", dir, "remote", "add", name, url])
}
const slug = (p) => p.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "")

// The home folder: what each tool left on a developer's computer.
//   in the team's repositories (5): Claude in api (with an API key) and web, Codex in a fork whose upstream is
//   acme/api (with a GitHub token), Cursor in api (found through Cursor's workspace record) and web (found by
//   following its folder name on disk);
//   outside (4): Claude in another org's repo and in a folder that is no checkout, Codex in that folder, and a
//   Cursor chat whose folder no longer exists;
//   never counted: a Claude sub-agent transcript in api, and a Claude session in api from 40 days ago.
function makeHome() {
  const home = fresh("home")
  const work = join(home, "work")
  const api = join(work, "api")
  const web = join(work, "web")
  const fork = join(work, "api-fork")
  const other = join(work, "other")
  const scratch = join(work, "scratch")
  gitInit(api, { origin: "git@github.com:Acme/api.git" })
  gitInit(web, { origin: "https://github.com/acme/web" })
  gitInit(fork, { origin: "https://github.com/someone/api-fork.git", upstream: "ssh://git@github.com:22/acme/api.git" })
  gitInit(other, { origin: "https://github.com/other-org/thing.git" })
  mkdirSync(scratch, { recursive: true })

  const claude = (dir, id, cwd, ageMs) => write(join(home, ".claude", "projects", slug(dir), `${id}.jsonl`), fixture("claude-transcript.jsonl", cwd), ageMs)
  claude(api, "c-api", api)
  claude(web, "c-web", web, 2 * DAY)
  claude(other, "c-other", other)
  claude(scratch, "c-scratch", scratch)
  claude(api, "c-api-old", api, 40 * DAY)
  write(join(home, ".claude", "projects", slug(api), "c-api", "subagents", "agent-1.jsonl"), fixture("claude-transcript.jsonl", api))

  const codex = (uuid, cwd, ageMs = DAY) =>
    write(join(home, ".codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T10-00-00-${uuid}.jsonl`), fixture("codex-rollout.jsonl", cwd), ageMs)
  codex("0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51", fork, 3 * DAY)
  codex("0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a52", scratch)

  const cursor = (dir, id) => write(join(home, ".cursor", "projects", slug(dir), "agent-transcripts", id, `${id}.jsonl`), fixture("cursor-transcript.jsonl"))
  cursor(api, "cur-api")
  cursor(web, "cur-web")
  cursor(join(work, "deleted-long-ago"), "cur-gone")
  // Cursor's record in the fixture home; `web` is not in it.
  const config = process.platform === "win32" ? join(home, "AppData", "Roaming") : process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config")
  write(join(config, "Cursor", "User", "workspaceStorage", "a1", "workspace.json"), JSON.stringify({ folder: pathToFileURL(api).href }))

  const gitconfig = join(home, "gitconfig")
  writeFileSync(gitconfig, "[user]\n\temail = dev@acme.example\n")
  return { home, api, web, fork, gitconfig }
}

function listTree(dir) {
  const out = []
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else out.push(`${p} ${st.size} ${st.mtimeMs}`)
    }
  }
  walk(dir)
  return out.sort()
}

function run(args, { home, gitconfig, tmp, env = {} }) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(BINARY || process.execPath, BINARY ? args : [PROGRAM, ...args], {
      cwd: home,
      env: {
        ...process.env,
        HOME: home, USERPROFILE: home, CODEX_HOME: "", XDG_CONFIG_HOME: "", APPDATA: "", TMPDIR: tmp, TMP: tmp, TEMP: tmp,
        GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", BONEZ_SESSION_SYNC_QUIET_MS: "0", NODE_OPTIONS: "",
        // Never a real browser from a test; the one test about opening it turns this off and fakes the opener.
        BONEZ_CONTRIBUTE_NO_OPEN: "1", ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    child.on("error", reject)
    child.on("close", (status) => resolveRun({ status, stdout, stderr }))
    child.stdin.end()
  })
}

const bundle = (put) => {
  const [manifest, ...conversations] = gunzipSync(put.body).toString("utf8").trim().split("\n").map((l) => JSON.parse(l))
  return { manifest, conversations }
}

describe("contribute: one-time sharing of coding sessions through a team's link", () => {
  let gw
  let h
  let tmp
  const args = (...more) => ["--gateway", gw.url, "--token", gw.token, ...more]
  const opts = (env) => ({ home: h.home, gitconfig: h.gitconfig, tmp, env })

  before(async () => {
    gw = await startStubContribute()
  })
  after(async () => {
    await gw.close()
  })
  const setup = () => {
    gw.reset()
    h = makeHome()
    tmp = fresh("tmp")
  }

  test("--yes: the team's sessions, redacted, to the server only; nothing written on the computer", async () => {
    setup()
    const before = listTree(h.home)
    const log = join(tmp, "fetch.log")
    const res = await run(args("--yes"), opts({ NODE_OPTIONS: `--import=${pathToFileURL(join(HERE, "lib", "log-fetch.mjs")).href}`, BONEZ_TEST_FETCH_LOG: log }))
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /Found 5 sessions in 2 Acme repositories \(last 30 days\)\. 4 others stay on your computer\./)
    assert.match(res.stdout, /Done\. 5 sessions sent to Acme's Bonez\. Nothing was installed\./)

    // Before anything is sent, the page is told what was found.
    assert.equal(gw.calls.found.length, 1)
    const { machine_id } = gw.calls.found[0]
    assert.match(machine_id, /^[0-9a-f-]{36}$/)
    assert.deepEqual(gw.calls.found[0], { machine_id, found: 5, repos: ["github.com/acme/api", "github.com/acme/web"], git_email: "dev@acme.example" })

    // One upload per tool: Claude's two, Codex's one, Cursor's two.
    assert.deepEqual(gw.calls.presign.map((c) => [c.body.agent, c.body.sessions]).sort(), [["claude-code", 2], ["codex", 1], ["cursor", 2]])
    for (const c of gw.calls.presign) {
      assert.equal(c.body.machine_id, machine_id)
      assert.equal(c.body.git_email, "dev@acme.example")
    }
    assert.equal(gw.calls.put.length, 3)
    // Each presign declares the compressed size of the upload that follows it (the link's byte limit is a total).
    assert.deepEqual(gw.calls.presign.map((c) => c.body.bytes), gw.calls.put.map((p) => p.body.length))
    assert.deepEqual(gw.calls.complete.map((c) => c.id).sort(), ["up-1", "up-2", "up-3"])

    const sessions = gw.calls.put.flatMap((p) => {
      const { manifest, conversations } = bundle(p)
      assert.equal(manifest.type, "manifest")
      assert.equal(manifest.tool, "bonez-contribute")
      assert.equal(manifest.conversationCount, conversations.length)
      assert.equal(manifest.hostname, undefined, "the computer is named only by its random id")
      return conversations
    })
    assert.deepEqual(sessions.map((c) => [c.agent, c.workspacePath]).sort(), [
      ["claude-code", h.api], ["claude-code", h.web], ["codex", h.fork], ["cursor", h.api], ["cursor", h.web],
    ].sort())
    const sent = gw.calls.put.map((p) => gunzipSync(p.body).toString("utf8")).join("\n")
    assert.ok(!sent.includes(FAKE_GITHUB_TOKEN) && !sent.includes(FAKE_API_KEY), "secrets are removed before sending")
    assert.ok(!/c-other|c-scratch|c-api-old|agent-1|cur-gone|4a52/.test(sent), "nothing from outside the team's repositories, too old, or a sub-agent")

    // Only the server it was given (and the upload addresses it handed back, on itself here). A compiled binary
    // takes no Node preload, so there the stub's own record (no unknown route called) has to do.
    if (!BINARY) {
      const hosts = new Set(readFileSync(log, "utf8").trim().split("\n").map((l) => new URL(l.split(" ")[1]).origin))
      assert.deepEqual([...hosts], [gw.url])
    }
    assert.deepEqual(listTree(h.home), before, "no file in the home folder changed")
    assert.deepEqual(gw.calls.other, [])
  })

  test("a second run sends only what is new, as the same computer", async () => {
    setup()
    assert.equal((await run(args("--yes"), opts())).status, 0)
    const first = gw.calls.found[0].machine_id
    gw.reset()
    write(join(h.home, ".claude", "projects", slug(h.api), "c-api-new.jsonl"), fixture("claude-transcript.jsonl", h.api), 60_000)
    const res = await run(args("--yes"), opts())
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /5 sessions were already sent with this link\./)
    assert.equal(gw.calls.found[0].machine_id, first)
    assert.deepEqual(gw.calls.presign.map((c) => c.body.sessions), [1])
  })

  test("--dry-run shows what was found and sends nothing", async () => {
    setup()
    const res = await run(args("--dry-run"), opts())
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /Found 5 sessions/)
    assert.match(res.stdout, /Dry run: nothing was sent\./)
    assert.equal(gw.calls.info.length, 1)
    assert.deepEqual([gw.calls.found.length, gw.calls.presign.length, gw.calls.put.length, gw.calls.complete.length], [0, 0, 0, 0])
  })

  test("a session written seconds ago is found: live capture's quiet period does not apply", async () => {
    setup()
    write(join(h.home, ".claude", "projects", slug(h.api), "c-api-just-now.jsonl"), fixture("claude-transcript.jsonl", h.api), 5_000)
    // The other tests turn the quiet period off; this one keeps capture's default.
    const res = await run(args("--dry-run"), opts({ BONEZ_SESSION_SYNC_QUIET_MS: "" }))
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /Found 6 sessions in 2 Acme repositories/)
  })

  test("with no terminal to ask in and no --yes, it is a dry run that says how to send", async () => {
    setup()
    const res = await run(args(), opts())
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /Nothing was sent: there is no terminal to ask in\. To send them, run the same command with --yes\./)
    assert.deepEqual([gw.calls.found.length, gw.calls.presign.length], [0, 0])
  })

  test("the link's limits are totals for the computer: a later run counts what earlier runs sent", async () => {
    setup()
    const limited = await startStubContribute({ info: { limits: { max_sessions_per_machine: 3, max_bytes: 50 * 1024 * 1024 } } })
    try {
      let res = await run(["--gateway", limited.url, "--token", limited.token, "--yes"], opts())
      assert.equal(res.status, 0, res.stderr)
      assert.equal(limited.calls.presign.reduce((n, c) => n + c.body.sessions, 0), 3)
      limited.reset()
      write(join(h.home, ".claude", "projects", slug(h.api), "c-api-new.jsonl"), fixture("claude-transcript.jsonl", h.api), 60_000)
      res = await run(["--gateway", limited.url, "--token", limited.token, "--yes"], opts())
      assert.equal(res.status, 0, res.stderr)
      assert.match(res.stdout, /This computer has sent as many sessions as this link takes from one computer: 3 stay here\./)
      assert.equal(limited.calls.presign.length, 0)
    } finally {
      await limited.close()
    }
  })

  test("--days narrows the window; the link's limit keeps the newest", async () => {
    setup()
    let res = await run(args("--dry-run", "--days", "2"), opts())
    assert.match(res.stdout, /Found 3 sessions in 2 Acme repositories \(last 2 days\)/)
    gw.reset()
    const limited = await startStubContribute({ info: { limits: { max_sessions_per_machine: 2, max_bytes: 50 * 1024 * 1024 } } })
    try {
      res = await run(["--gateway", limited.url, "--token", limited.token, "--yes"], opts())
      assert.equal(res.status, 0, res.stderr)
      assert.match(res.stdout, /This link takes 2 sessions from each computer: the newest 2 are sent, 3 older stay here\./)
      assert.equal(limited.calls.presign.reduce((n, c) => n + c.body.sessions, 0), 2)
    } finally {
      await limited.close()
    }
  })

  test("an expired link, a full link, a busy server and no connection: one plain line, non-zero, nothing sent", async () => {
    setup()
    let res = await run(["--gateway", gw.url, "--token", "tok_revoked_000000", "--yes"], opts())
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "This link has expired or was turned off. Ask for a new one.")
    assert.equal(gw.calls.found.length, 0)

    gw.fail.presign = 413
    res = await run(args("--yes"), opts())
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "Acme's Bonez has received as much as this link allows.")
    assert.equal(gw.calls.put.length, 0)

    gw.reset()
    gw.fail.found = 429
    res = await run(args("--yes"), opts())
    assert.equal(res.status, 1)
    assert.equal(res.stderr.trim(), "Too many requests right now. Wait a minute and run the command again.")
    assert.equal(gw.calls.presign.length, 0)

    const closed = await startStubContribute()
    const url = closed.url
    await closed.close()
    res = await run(["--gateway", url, "--token", gw.token, "--yes"], opts())
    assert.equal(res.status, 1)
    assert.match(res.stderr.trim(), /^Could not reach 127\.0\.0\.1:\d+\. Check your internet connection and run the command again\.$/)
  })

  test("the server's limits, each in plain words; what was sent before a limit is said", async () => {
    setup()
    for (const [code, line] of [
      ["contribute_machines_cap", "This link has been used on as many computers as it allows. Ask Acme's admin for a new link."],
      ["contribute_sessions_cap", "This computer has sent as many sessions as this link takes from one computer."],
      ["contribute_bytes_cap", "This computer has sent as much as this link takes from one computer."],
    ]) {
      gw.reset()
      gw.fail.presign = { status: 413, code }
      const res = await run(args("--yes"), opts({ TMPDIR: fresh("tmp"), TMP: "", TEMP: "" }))
      assert.equal(res.status, 1, code)
      assert.equal(res.stderr.trim(), line, code)
      assert.equal(gw.calls.put.length, 0)
    }
    // Reached after the first upload: the first presign goes through, the next ones are refused.
    gw.reset()
    gw.fail.presign = { status: 413, code: "contribute_bytes_cap", skip: 1 }
    const res = await run(args("--yes"), opts({ TMPDIR: fresh("tmp"), TMP: "", TEMP: "" }))
    assert.equal(res.status, 1)
    assert.match(res.stderr, /^This computer has sent as much as this link takes from one computer\.\n2 sessions were sent before that; nothing more was\.\n$/)
  })

  test("complete: a 409 is sent once more as a new upload, a second 409 stops; a busy ingest gets one more try", async () => {
    setup()
    gw.fail.complete = { status: 409, code: "contribute_upload_not_found", times: 1 }
    let res = await run(args("--yes"), opts({ BONEZ_CONTRIBUTE_RETRY_MS: "0" }))
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /Done\. 5 sessions sent/)
    assert.equal(gw.calls.presign.length, 4, "the refused upload was made again")
    assert.doesNotMatch(res.stderr + res.stdout, /expired/)

    setup()
    gw.fail.complete = { status: 409, code: "contribute_upload_not_found", times: 2 }
    res = await run(args("--yes"), opts())
    assert.equal(res.status, 1)
    assert.match(res.stderr, /^127\.0\.0\.1:\d+ lost track of an upload twice \(HTTP 409\)\. Run the command again later: what was sent already is not sent twice\.\n$/)
    assert.equal(gw.calls.presign.length, 2)

    setup()
    gw.fail.complete = { status: 503, code: "contribute_ingest_unavailable", times: 1 }
    res = await run(args("--yes"), opts({ BONEZ_CONTRIBUTE_RETRY_MS: "0" }))
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.presign.length, 3)
    assert.equal(gw.calls.complete.length, 4)
  })

  test("a 422 is reported as a bug in this program", async () => {
    setup()
    gw.fail.presign = { status: 422, code: "contribute_invalid_request" }
    const res = await run(args("--yes"), opts())
    assert.equal(res.status, 1)
    assert.match(res.stderr.trim(), /^127\.0\.0\.1:\d+ did not accept what this program sent \(HTTP 422, contribute_invalid_request\)\. That is a bug in this program, not something you did: please tell Acme's admin\.$/)
  })

  test("sharing not switched on for the workspace: one plain line, exit 0, nothing read or sent", async () => {
    setup()
    const off = await startStubContribute({ info: { available: false } })
    try {
      const res = await run(["--gateway", off.url, "--token", off.token, "--yes"], opts())
      assert.equal(res.status, 0, res.stderr)
      assert.equal(res.stdout.trim(), "Sharing isn't switched on for this workspace yet. Nothing was sent; try the link again later.")
      assert.deepEqual([off.calls.found.length, off.calls.presign.length], [0, 0])
    } finally {
      await off.close()
    }
    // Switched off between the link and the upload.
    gw.fail.presign = { status: 503, code: "contribute_unavailable" }
    const res = await run(args("--yes"), opts())
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /Sharing isn't switched on for this workspace yet\./)
    assert.equal(gw.calls.put.length, 0)
  })

  test("--machine-id: the page's id is the one sent, and no page link is printed (the page is open already)", async () => {
    setup()
    let res = await run(args("--yes", "--machine-id", "page_machine-0001"), opts())
    assert.equal(res.status, 0, res.stderr)
    assert.equal(gw.calls.found[0].machine_id, "page_machine-0001")
    assert.ok(gw.calls.presign.every((c) => c.body.machine_id === "page_machine-0001"))
    assert.doesNotMatch(res.stdout, /Follow along/)
    // A later run from the terminal goes on as the same computer.
    gw.reset()
    write(join(h.home, ".claude", "projects", slug(h.api), "c-api-new.jsonl"), fixture("claude-transcript.jsonl", h.api), 60_000)
    res = await run(args("--yes"), opts())
    assert.equal(gw.calls.found[0].machine_id, "page_machine-0001")
    assert.deepEqual(gw.calls.presign.map((c) => c.body.sessions), [1])

    for (const bad of ["short", "has space here", "x".repeat(65), "dots.not.allowed"]) {
      res = await run(args("--yes", "--machine-id", bad), opts())
      assert.equal(res.status, 2, bad)
      assert.match(res.stderr, /--machine-id must be 8 to 64 letters, digits, '-' or '_'/)
    }
  })

  test("started from the terminal: the page for this computer is printed; a dry run prints none", async () => {
    setup()
    let res = await run(args("--yes"), opts())
    assert.equal(res.status, 0, res.stderr)
    const id = gw.calls.found[0].machine_id
    assert.match(res.stdout, new RegExp(`^Follow along in your browser: https://app\\.example\\.com/contribute/${gw.token.replace(".", "\\.")}\\?machine=${id}$`, "m"))
    gw.reset()
    res = await run(args("--dry-run"), opts())
    assert.doesNotMatch(res.stdout, /Follow along/)
  })

  test("the page opens in a browser only where there is a display: not in CI, not over SSH, not without DISPLAY", { skip: process.platform === "win32" }, async () => {
    setup()
    const bin = fresh("bin")
    const opened = join(tmp, "opened")
    const opener = process.platform === "darwin" ? "open" : "xdg-open"
    writeFileSync(join(bin, opener), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${opened}"\n`, { mode: 0o755 })
    const env = (more) => ({ PATH: `${bin}:${process.env.PATH}`, BONEZ_CONTRIBUTE_NO_OPEN: "", CI: "", SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "", DISPLAY: ":0", WAYLAND_DISPLAY: "", ...more })
    let res = await run(args("--yes"), opts(env()))
    assert.equal(res.status, 0, res.stderr)
    const id = gw.calls.found[0].machine_id
    const want = `https://app.example.com/contribute/${gw.token}?machine=${id}`
    const deadline = Date.now() + 4000
    while (!existsSync(opened) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    assert.equal(readFileSync(opened, "utf8").trim(), want)

    for (const more of [{ CI: "true" }, { SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" }, ...(process.platform === "darwin" ? [] : [{ DISPLAY: "" }])]) {
      rmSync(opened, { force: true })
      gw.reset()
      res = await run(args("--yes", "--days", "1"), opts(env(more)))
      assert.equal(res.status, 0, res.stderr)
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(existsSync(opened), false, JSON.stringify(more))
    }
  })

  test("only a plain https server address (or this computer) and a token from a link are accepted", async () => {
    setup()
    // The server's token format, `<16 hex>.<32 hex>`, is what every other test here runs with.
    assert.match(gw.token, /^[0-9a-f]{16}\.[0-9a-f]{32}$/)
    for (const bad of [["--gateway", "http://bonez.example.com", "--token", gw.token], ["--gateway", "https://bonez.example.com/x", "--token", gw.token], ["--gateway", gw.url, "--token", "a b"], ["--gateway", gw.url]]) {
      const res = await run([...bad, "--yes"], opts())
      assert.equal(res.status, 2, bad.join(" "))
      assert.match(res.stderr, /needs the server and token from your team's link/)
    }
    assert.equal(gw.calls.info.length, 0)
  })
})

describe("contribute: which repository a session belongs to", () => {
  test("git remotes normalize to host/owner/repo, lowercase, in every common form", () => {
    for (const [url, id] of [
      ["git@github.com:Acme/API.git", "github.com/acme/api"],
      ["https://github.com/acme/api", "github.com/acme/api"],
      ["https://github.com/acme/api.git/", "github.com/acme/api"],
      ["https://someone:secret@github.com/acme/api.git", "github.com/acme/api"],
      ["ssh://git@github.com:22/acme/api.git", "github.com/acme/api"],
      ["ssh://git@ssh.github.com:443/acme/api.git", "github.com/acme/api"],
      ["git://github.com/acme/api.git", "github.com/acme/api"],
      ["git@gitlab.example.com:group/sub/repo.git", "gitlab.example.com/group/sub/repo"],
      ["https://gitlab.example.com:8443/group/sub/repo", "gitlab.example.com/group/sub/repo"],
    ]) assert.equal(mod.normalizeRemote(url), id, url)
    for (const url of ["/srv/git/api.git", "file:///srv/git/api.git", "github.com", "https://github.com/acme", "", "../x"]) {
      assert.equal(mod.normalizeRemote(url), undefined, url)
    }
    assert.equal(mod.normalizeRepoId("GitHub.com/Acme/Api"), "github.com/acme/api")
    assert.equal(mod.normalizeRepoId("https://github.com/acme/api.git"), "github.com/acme/api")
  })

  test("a Cursor folder name is followed back to its folder on disk", () => {
    const root = fresh("slug")
    const target = join(root, "My Projects", "web_app.v2")
    mkdirSync(target, { recursive: true })
    mkdirSync(join(root, "My"), { recursive: true }) // a near miss on the way
    assert.equal(mod.cursorSlugToPath(slug(target)), target)
    assert.equal(mod.cursorSlugToPath(`${slug(root)}-nowhere`), undefined)
  })

  test("the page link and where a browser may open", () => {
    const t = "0123456789abcdef.fedcba9876543210fedcba9876543210"
    assert.equal(mod.pageLink(`https://app.example.com/contribute/${t}`, "abcdefgh-1"), `https://app.example.com/contribute/${t}?machine=abcdefgh-1`)
    for (const bad of [undefined, "", "javascript:alert(1)", "file:///etc/passwd", "https://app.example.com/c?x=1", "https://app.example.com/c#x", "https://app.example.com/c%20d", "https://u:p@app.example.com/c"]) {
      assert.equal(mod.pageLink(bad, "abcdefgh-1"), undefined, String(bad))
    }
    assert.equal(mod.pageLink("https://app.example.com/c", "bad id"), undefined)
    assert.equal(mod.canOpenBrowser({ DISPLAY: ":0" }, "linux"), true)
    assert.equal(mod.canOpenBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux"), true)
    assert.equal(mod.canOpenBrowser({}, "linux"), false)
    assert.equal(mod.canOpenBrowser({}, "darwin"), true)
    assert.equal(mod.canOpenBrowser({}, "win32"), true)
    assert.equal(mod.canOpenBrowser({ CI: "true" }, "darwin"), false)
    assert.equal(mod.canOpenBrowser({ CI: "false" }, "darwin"), true)
    assert.equal(mod.canOpenBrowser({ SSH_TTY: "/dev/pts/1" }, "darwin"), false)
    assert.equal(mod.canOpenBrowser({ SSH_CLIENT: "x" }, "linux"), false)
    assert.equal(mod.canOpenBrowser({ BONEZ_CONTRIBUTE_NO_OPEN: "1" }, "win32"), false)
  })

  test("the server address check", () => {
    assert.equal(mod.checkGateway("https://bonez.example.com/"), "https://bonez.example.com")
    assert.equal(mod.checkGateway("http://127.0.0.1:8080"), "http://127.0.0.1:8080")
    for (const bad of ["http://bonez.example.com", "https://u:p@bonez.example.com", "https://bonez.example.com/p", "https://bonez.example.com/?a=1", "nope", undefined]) {
      assert.equal(mod.checkGateway(bad), undefined, String(bad))
    }
  })
})

test("the program is importable without running", () => {
  assert.equal(typeof mod.main, "function")
  assert.ok(existsSync(PROGRAM))
})
