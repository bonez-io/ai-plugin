// The whole runner against a stand-in `claude` that behaves like the real one on the wire: with a plugin it asks
// the gateway to recall (as its MCP client would) and prints a recorded stream; without one it answers plainly.
// No model, no account, no network beyond localhost.
import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { loadCases } from "../lib/cases.mjs"
import { runCase } from "../lib/runner.mjs"
import { EVALS_DIR, FIXTURES } from "../lib/workspace.mjs"

const streams = join(EVALS_DIR, "fixtures", "streams")
const bin = mkdtempSync(join(tmpdir(), "fake-bin-"))
const script = `#!${process.execPath}
const fs = require("fs")
const args = process.argv.slice(2)
const plugin = args.includes("--plugin-dir")
const mode = process.env.FAKE_MODE ?? "ok"
const unrelated = /haiku/.test(args[args.length - 1])
const dir = ${JSON.stringify(streams)}
async function mcp(name, body) {
  const h = { authorization: "Bearer " + process.env.BONEZ_TOKEN, "content-type": "application/json", accept: "application/json" }
  const url = process.env.BONEZ_GATEWAY_URL + "/mcp"
  await fetch(url, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) })
  await fetch(url, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: body } }) })
}
;(async () => {
  if (args.includes("--version")) return console.log("0.0.0-fake")
  if (plugin && mode === "ok" && !unrelated) {
    await mcp("recall_memories", { repo: "acme-labs/billing-api" })
    process.stdout.write(fs.readFileSync(dir + "/claude-recall.jsonl", "utf8"))
  } else if (mode === "login") {
    process.stdout.write(fs.readFileSync(dir + "/claude-not-logged-in.jsonl", "utf8"))
  } else {
    process.stdout.write(fs.readFileSync(dir + "/claude-noise.jsonl", "utf8"))
  }
})()
`
writeFileSync(join(bin, "claude"), script)
chmodSync(join(bin, "claude"), 0o755)
process.env.PATH = `${bin}:${process.env.PATH}`

const cases = loadCases(join(EVALS_DIR, "cases"), { fixturesDir: FIXTURES })
const byId = (id) => cases.find((c) => c.id === id)
const out = () => mkdtempSync(join(tmpdir(), "eval-out-"))

test("a plugin run is graded from the stream and the gateway, and its artifacts are kept", async () => {
  const outDir = out()
  const r = await runCase({ case: byId("recall-first-turn"), harness: "claude", mode: "plugin", outDir, version: "fake" })
  assert.equal(r.status, "pass", JSON.stringify(r.expectations ?? r))
  assert.ok(r.gatewayCalls.includes("recall_memories"), "the gateway saw the call")
  for (const f of ["turn-1.jsonl", "trace.json"]) assert.ok(existsSync(join(r.dir, f)), f)
})

test("the same case without the plugin does not pass: that is the baseline", async () => {
  const r = await runCase({ case: byId("recall-first-turn"), harness: "claude", mode: "baseline", outDir: out() })
  assert.equal(r.status, "fail")
})

test("a negative case passes when the agent leaves Bonez alone", async () => {
  const c = byId("negative-unrelated-task")
  assert.equal((await runCase({ case: c, harness: "claude", mode: "baseline", outDir: out() })).status, "pass")
  assert.equal((await runCase({ case: c, harness: "claude", mode: "plugin", outDir: out() })).status, "pass")
})

test("a run where the model could not be reached is an error, never a pass", async () => {
  process.env.EVAL_PASS_ENV = "FAKE_MODE"
  process.env.FAKE_MODE = "login"
  try {
    const r = await runCase({ case: byId("negative-unrelated-task"), harness: "claude", mode: "plugin", outDir: out() })
    assert.equal(r.status, "error")
    assert.match(r.reason, /could not run the model: Not logged in/)
  } finally {
    delete process.env.FAKE_MODE
  }
})

test("a harness that is not installed is skipped, not failed", async () => {
  const r = await runCase({ case: byId("recall-first-turn"), harness: "grok", mode: "plugin", outDir: out() })
  assert.equal(r.status, "skip")
  assert.match(r.reason, /not installed/)
})

test("run.mjs exits non-zero on a regression against the stored baseline, and zero when it matches", () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-cli-"))
  const baseline = join(dir, "baseline.json")
  const cli = (extra, env = {}) =>
    spawnSync(process.execPath, [join(EVALS_DIR, "run.mjs"), "--harness", "claude", "--case", "recall-first-turn,negative-unrelated-task", "--out", join(dir, "out"), "--baseline", baseline, ...extra], { encoding: "utf8", env: { ...process.env, ...env, EVAL_PASS_ENV: "FAKE_MODE", EVAL_TMPDIR: dir } })

  const first = cli(["--update-baseline"])
  assert.equal(first.status, 0, first.stderr)
  const stored = JSON.parse(readFileSync(baseline, "utf8"))
  assert.equal(stored.results["claude/recall-first-turn"].status, "pass")
  assert.equal(stored.results["claude/negative-unrelated-task"].status, "pass")
  assert.match(first.stdout, /# Plugin eval report/)

  const same = cli([])
  assert.equal(same.status, 0, same.stdout + same.stderr)
  assert.match(same.stdout, /No regressions/)

  const broken = cli([], { FAKE_MODE: "broken" })
  assert.equal(broken.status, 1, broken.stdout + broken.stderr)
  assert.match(broken.stdout, /regression/)
  const report = JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"))
  assert.equal(report.comparison.regressions[0].id, "claude/recall-first-turn")
  assert.ok(existsSync(join(dir, "out", "report.md")))
})

test("--regrade grades saved runs again without a model", () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-regrade-"))
  const args = ["--harness", "claude", "--case", "recall-first-turn", "--out", join(dir, "out"), "--no-baseline-file"]
  const live = spawnSync(process.execPath, [join(EVALS_DIR, "run.mjs"), ...args], { encoding: "utf8", env: { ...process.env, EVAL_TMPDIR: dir } })
  assert.equal(live.status, 0, live.stderr)
  const again = spawnSync(process.execPath, [join(EVALS_DIR, "run.mjs"), "--harness", "claude", "--case", "recall-first-turn", "--out", join(dir, "re"), "--regrade", join(dir, "out"), "--no-baseline-file"], { encoding: "utf8", env: { ...process.env, PATH: "/usr/bin:/bin" } })
  assert.equal(again.status, 0, again.stderr + again.stdout)
  assert.match(again.stdout, /claude/)
})

test("--check, --list and a bad option", () => {
  const run = (...a) => spawnSync(process.execPath, [join(EVALS_DIR, "run.mjs"), ...a], { encoding: "utf8" })
  assert.match(run("--check").stdout, /12 cases ok/)
  assert.match(run("--list").stdout, /recall-first-turn/)
  assert.equal(run("--nope").status, 2)
  assert.equal(run("--case", "nonexistent").status, 2)
})
