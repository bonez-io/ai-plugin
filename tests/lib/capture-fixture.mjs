// A capture setup for OpenCode tests: a stub gateway, a data folder, a signed-in computer credential written as a file
// (never the OS store), and a folder that stands for the project. Import "./isolated-env.mjs" before this file.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { startStubGateway } from "./stub-gateway.mjs"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

export async function uploadFixture(t) {
  const capture = await startCapture({ scope: "repo" })
  t.after(capture.close)
  const run = promisify(execFile)
  const cwd = capture.project
  await run("git", ["init", "-q"], { cwd })
  await run("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], { cwd })
  const cli = fileURLToPath(new URL("../../bin/bonez-session-sync.mjs", import.meta.url))
  capture.upload = async (agent, payload, extra = {}) => {
    const file = join(capture.data, "event.json")
    writeFileSync(file, JSON.stringify({ cwd, ...payload }))
    await run(process.execPath, [cli, "_upload", agent, agent === "cursor" ? "turn-end" : "session-end", file],
      { env: { ...process.env, ...extra } })
  }
  return capture
}

// Call it once per test file (the capture code reads its data folder once per process) and `after(fixture.close)`.
export async function startCapture({ scope = "global", repos = ["acme/app"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "bonez-capture-"))
  const data = join(root, "data"), project = join(root, "project")
  mkdirSync(data, { recursive: true })
  mkdirSync(project, { recursive: true })
  const gateway = await startStubGateway()
  Object.assign(process.env, {
    BONEZ_SESSION_SYNC_DATA: data, BONEZ_GATEWAY_URL: gateway.url, BONEZ_TELEMETRY: "0",
    BONEZ_SESSION_SYNC_DEBOUNCE_MS: "0",
  })
  delete process.env.CLAUDE_PLUGIN_OPTION_BONEZ_URL
  gateway.answers.orgRepos = { body: { repos: repos.map(r => `github.com/${r}`) } }
  const credentials = join(data, "credentials.json")
  process.env.BONEZ_CREDENTIALS_FILE = credentials
  const sync = await import("../../bin/bonez-session-sync.mjs")
  const fixture = {
    root, data, project, gateway, sync,
    // Capture's settings and the sign-in, as `login` leaves them.
    configure(patch = {}, credential = {}) {
      writeFileSync(join(data, "config.json"), JSON.stringify({ enabled: true, scope, repos: scope === "repo" ? [project] : [], ...patch }))
      writeFileSync(credentials, JSON.stringify({ version: 1, server: gateway.url, org: "org_1", token: "computer-token", refresh_token: null,
        expires_at: null, scopes: ["bonez:sessions"], session_saving: true, ...credential }))
    },
    // Every upload as [manifest, conversation].
    uploads: () => gateway.calls.put.map(c => gunzipSync(c.body).toString().trim().split("\n").map(JSON.parse)),
    conversations: () => fixture.uploads().map(u => u[1]),
    health: () => JSON.parse(readHealth(data)),
  }
  fixture.configure()
  fixture.close = async () => { await gateway.close(); rmSync(root, { recursive: true, force: true }) }
  return fixture
}

const readHealth = data => { try { return readFileSync(join(data, "health.json"), "utf8") } catch { return "{}" } }
