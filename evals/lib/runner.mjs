// Runs one case on one harness, with or without the plugin, and grades it.
//
//   runCase({ case, harness, mode, outDir, gatewayUrl? }) -> result
//
// A run gets its own gateway (so its log is its own), its own isolated home, and a fresh checkout of the case's
// fixture repository. Each turn is a new headless process, resumed from the harness's own session id, so a
// multi-turn case (suggest, then "yes, save it") is the same conversation a person would have.
// Everything a run produced is written under outDir/<harness>/<case>/<mode>/, so a result can be graded again
// later (`run.mjs --regrade`) without running a model.
import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { startGateway } from "./gateway.mjs"
import { ADAPTERS, availability, writeCredentials } from "./harnesses.mjs"
import { buildTrace } from "./normalize.mjs"
import { evaluate } from "./graders.mjs"
import { makeRoot, makeWorkspace, removeRoot } from "./workspace.mjs"

const TURN_TIMEOUT_MS = () => Number(process.env.EVAL_TURN_TIMEOUT_MS ?? 240_000)
const UPLOAD_WAIT_MS = () => Number(process.env.EVAL_UPLOAD_WAIT_MS ?? 20_000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Runs a command, returns { lines: [{ at, text }], stderr, code, timedOut, ms }.
function execTurn({ bin, args, env, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    const lines = []
    let stderr = ""
    let pending = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    child.stdout.on("data", (chunk) => {
      pending += chunk
      let nl
      while ((nl = pending.indexOf("\n")) >= 0) {
        lines.push({ at: Date.now(), text: pending.slice(0, nl) })
        pending = pending.slice(nl + 1)
      }
    })
    child.stderr.on("data", (c) => {
      if (stderr.length < 20_000) stderr += c
    })
    child.on("error", (e) => {
      clearTimeout(timer)
      resolve({ lines, stderr: `${stderr}${e.message}`, code: -1, timedOut, ms: Date.now() - started })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (pending.trim()) lines.push({ at: Date.now(), text: pending })
      resolve({ lines, stderr, code, timedOut, ms: Date.now() - started })
    })
  })
}

export const available = (harness) => availability(harness).ok

// Grades a trace against a case. Shared by live runs and --regrade.
export async function gradeTrace(testCase, trace) {
  const results = []
  for (const expectation of testCase.expect) results.push(await evaluate(expectation, trace, { case: testCase }))
  const live = results.filter((r) => r.status !== "skip")
  const status = live.length === 0 ? "skip" : live.every((r) => r.status === "pass") ? "pass" : "fail"
  return { status, expectations: results }
}

export async function runCase({ case: testCase, harness, mode = "plugin", outDir, runIndex = 0, log = () => {}, pluginDirs = {}, copyAuth = false, version }) {
  const adapter = ADAPTERS[harness]
  const where = join(outDir, harness, testCase.id, mode + (runIndex ? `-${runIndex + 1}` : ""))
  mkdirSync(where, { recursive: true })
  const base = { harness, case: testCase.id, mode, run: runIndex, dir: where, version }

  const avail = availability(harness)
  if (!avail.ok) return { ...base, status: "skip", reason: avail.reason }

  const dirs = makeRoot()
  const external = process.env.EVAL_GATEWAY_URL
  const gateway = external
    ? { url: external.replace(/\/+$/, ""), token: process.env.EVAL_GATEWAY_TOKEN ?? "", log: [], setTurn() {}, close: async () => {}, external: true }
    : await startGateway({ older: testCase.server === "older" })
  try {
    const work = makeWorkspace({
      fixture: testCase.repo.fixture,
      remote: testCase.repo.remote,
      root: dirs.root,
    })
    const ctx = { dirs, gateway, mode, work, edits: Boolean(testCase.edits), pluginDirs, copyAuth, sessionSaving: Boolean(testCase.session_saving) && mode === "plugin" }
    if (mode === "plugin") ctx.syncData = writeCredentials(ctx)
    const prep = await adapter.prepare(ctx)
    const raw = []
    const stderr = []
    let resume
    let ok = true
    let failure
    for (const [i, turn] of testCase.turns.entries()) {
      gateway.setTurn(i)
      const spec = adapter.command(prep, { prompt: turn.prompt.trim(), resumeId: resume, approves: Boolean(turn.approves) }, ctx)
      log(`${harness}/${testCase.id}/${mode} turn ${i + 1}/${testCase.turns.length}`)
      const out = await execTurn({ bin: avail.bin, args: spec.args, env: spec.env, cwd: spec.cwd, timeoutMs: TURN_TIMEOUT_MS() })
      raw.push({ lines: out.lines })
      stderr.push(out.stderr)
      writeFileSync(join(where, `turn-${i + 1}.jsonl`), out.lines.map((l) => l.text).join("\n") + "\n")
      writeFileSync(join(where, `turn-${i + 1}.stderr.txt`), out.stderr)
      if (out.timedOut) {
        ok = false
        failure = `turn ${i + 1} timed out after ${TURN_TIMEOUT_MS()} ms`
        break
      }
      const session = buildTrace(harness, [{ lines: out.lines }]).find((e) => e.kind === "session")
      resume = session?.id ?? resume
      if (out.lines.length === 0 && out.code !== 0) {
        ok = false
        failure = `turn ${i + 1} produced no output (exit ${out.code}): ${out.stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}`
        break
      }
    }
    if (ok && testCase.expect.some((e) => JSON.stringify(e).includes("session_uploaded")) && !gateway.external) {
      const deadline = Date.now() + UPLOAD_WAIT_MS()
      while (Date.now() < deadline && !gateway.log.some((g) => g.kind === "import-complete")) await sleep(250)
    }
    const trace = {
      harness,
      mode,
      turns: testCase.turns,
      events: buildTrace(harness, raw),
      gateway: [...gateway.log],
      observable: !gateway.external,
    }
    writeFileSync(join(where, "trace.json"), JSON.stringify({ harness, mode, turns: testCase.turns, gateway: trace.gateway, raw: raw.map((r) => r.lines.map((l) => ({ at: l.at, text: l.text }))) }, null, 1))
    if (!ok) return { ...base, status: "error", reason: failure }
    const broken = trace.events.find((e) => e.kind === "error")
    if (broken) return { ...base, status: "error", reason: `the harness could not run the model: ${broken.text.slice(0, 200)}` }
    const graded = await gradeTrace(testCase, trace)
    const calls = trace.events.filter((e) => e.kind === "tool_call" && e.bonez).map((e) => e.name)
    return { ...base, ...graded, bonezCalls: calls, gatewayCalls: trace.gateway.filter((g) => g.kind === "tool").map((g) => g.tool) }
  } catch (e) {
    return { ...base, status: "error", reason: String(e?.message ?? e).slice(0, 500) }
  } finally {
    await gateway.close()
    removeRoot(dirs.root)
  }
}

// Reads a saved run (trace.json) back into a trace.
export function loadSavedTrace(dir) {
  const file = join(dir, "trace.json")
  if (!existsSync(file)) return undefined
  const saved = JSON.parse(readFileSync(file, "utf8"))
  return {
    harness: saved.harness,
    mode: saved.mode,
    turns: saved.turns,
    events: buildTrace(saved.harness, saved.raw.map((lines) => ({ lines }))),
    gateway: saved.gateway,
    observable: true,
  }
}
