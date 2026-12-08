#!/usr/bin/env node
// Plugin eval runner. See evals/README.md.
//
//   node evals/run.mjs [--harness claude,codex] [--case id,id] [--tag recall] [--mode plugin|baseline|both]
//                      [--runs 3] [--out DIR] [--baseline FILE] [--update-baseline] [--fail-on-error]
//                      [--regrade DIR] [--list] [--check]
//
// Exit: 0 clean, 1 a regression against the stored baseline (or a failing case with --strict), 2 usage or
// invalid cases, 3 runs that could not be made with --fail-on-error.
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { loadCases, ALL_HARNESSES } from "./lib/cases.mjs"
import { HARNESS_NAMES, versionOf } from "./lib/harnesses.mjs"
import { available, gradeTrace, loadSavedTrace, runCase } from "./lib/runner.mjs"
import { compare, summarize, toBaseline, toMarkdown } from "./lib/report.mjs"
import { EVALS_DIR, FIXTURES } from "./lib/workspace.mjs"

const OPTIONS = {
  harness: "list", case: "list", tag: "list", mode: "value", runs: "value", out: "value", baseline: "value", regrade: "value", "plugin-dir": "list", "copy-auth": "flag",
  "update-baseline": "flag", "fail-on-error": "flag", strict: "flag", list: "flag", check: "flag", help: "flag", "no-baseline-file": "flag",
}

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`)
    const name = a.slice(2)
    const kind = OPTIONS[name]
    if (!kind) throw new Error(`unknown option ${a}`)
    if (kind === "flag") opts[name] = true
    else {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${a} needs a value`)
      opts[name] = kind === "list" ? v.split(",").map((s) => s.trim()).filter(Boolean) : v
    }
  }
  return opts
}

const HELP = `Usage: node evals/run.mjs [options]
  --harness a,b      claude, codex, cursor, opencode, grok (default: every one installed)
  --case a,b         case ids
  --tag a,b          cases carrying any of these tags (openai-review is the directory review subset)
  --mode M           plugin (default), baseline (no plugin), or both
  --runs N           repeat each case N times (a case passes at its min_pass share)
  --out DIR          where run artifacts and the report go (default evals/out)
  --baseline FILE    stored baseline to compare with (default evals/baseline.json)
  --update-baseline  write this run's plugin results as the baseline
  --plugin-dir h=DIR install this plugin build for harness h instead of plugins/<h> (repeatable, comma list)
  --copy-auth        link the harness's own login files into the isolated home (local runs)
  --regrade DIR      grade the saved runs in DIR again, without running a model
  --fail-on-error    exit 3 when a run could not be made (CI)
  --strict           exit 1 when any case fails, not only a regression
  --list             list the cases and exit
  --check            validate the case files and exit
`

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) return void process.stdout.write(HELP)
  const cases = loadCases(join(EVALS_DIR, "cases"), { fixturesDir: FIXTURES })
  if (opts.check) return void console.log(`${cases.length} cases ok`)
  if (opts.list) {
    for (const c of cases) console.log(`${c.id.padEnd(40)} ${c.harnesses.join(",").padEnd(40)} ${c.tags.join(",")}`)
    return
  }

  let selected = cases
  if (opts.case) {
    const unknown = opts.case.filter((id) => !cases.some((c) => c.id === id))
    if (unknown.length) throw new Error(`unknown case: ${unknown.join(", ")}`)
    selected = selected.filter((c) => opts.case.includes(c.id))
  }
  if (opts.tag) selected = selected.filter((c) => c.tags.some((t) => opts.tag.includes(t)))
  if (!selected.length) throw new Error("no case selected")

  const modes = opts.mode === "both" ? ["plugin", "baseline"] : [opts.mode ?? "plugin"]
  if (modes.some((m) => !["plugin", "baseline"].includes(m))) throw new Error("--mode is plugin, baseline or both")
  const runsRequested = Math.max(1, Number(opts.runs ?? 1))
  const out = resolve(opts.out ?? join(EVALS_DIR, "out"))
  mkdirSync(out, { recursive: true })

  const bad = (opts.harness ?? []).filter((h) => !ALL_HARNESSES.includes(h))
  if (bad.length) throw new Error(`unknown harness: ${bad.join(", ")}`)
  const harnesses = opts.harness ?? HARNESS_NAMES.filter(available)
  const versions = Object.fromEntries(harnesses.map((h) => [h, available(h) ? versionOf(h) ?? "unknown" : null]))

  const pluginDirs = {}
  for (const entry of opts["plugin-dir"] ?? []) {
    const [h, ...rest] = entry.split("=")
    if (!ALL_HARNESSES.includes(h) || !rest.length) throw new Error(`--plugin-dir wants harness=dir, got ${entry}`)
    pluginDirs[h] = resolve(rest.join("="))
  }
  const results = []
  if (opts.regrade) {
    const root = resolve(opts.regrade)
    for (const harness of readdirSync(root).filter((h) => HARNESS_NAMES.includes(h))) {
      for (const id of readdirSync(join(root, harness))) {
        const testCase = cases.find((c) => c.id === id)
        if (!testCase) continue
        for (const runDir of readdirSync(join(root, harness, id))) {
          const trace = loadSavedTrace(join(root, harness, id, runDir))
          if (!trace || !selected.includes(testCase)) continue
          const graded = await gradeTrace(testCase, trace)
          results.push({ harness, case: id, mode: trace.mode, run: 0, ...graded })
        }
      }
    }
    if (!harnesses.length || !opts.harness) for (const h of new Set(results.map((r) => r.harness))) harnesses.includes(h) || harnesses.push(h)
  } else {
    for (const c of selected) {
      for (const harness of harnesses) {
        if (!c.harnesses.includes(harness)) continue
        for (const mode of modes) {
          for (let i = 0; i < runsRequested; i++) {
            const r = await runCase({ case: c, harness, mode, outDir: out, runIndex: i, pluginDirs, copyAuth: Boolean(opts["copy-auth"]), version: versions[harness], log: (m) => console.error(`  ${m}`) })
            results.push(r)
            console.error(`${r.status.padEnd(5)} ${harness} ${c.id} [${mode}]${r.reason ? ` - ${r.reason}` : ""}`)
          }
        }
      }
    }
  }

  const summary = summarize({ cases: selected, results, harnesses, runsRequested, modes, versions })
  const baselinePath = resolve(opts.baseline ?? join(EVALS_DIR, "baseline.json"))
  const baseline = !opts["no-baseline-file"] && existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : undefined
  const comparison = baseline ? compare(summary, baseline) : undefined
  writeFileSync(join(out, "report.json"), JSON.stringify({ summary, comparison }, null, 2) + "\n")
  const markdown = toMarkdown(summary, comparison)
  writeFileSync(join(out, "report.md"), markdown)
  process.stdout.write(markdown)

  if (opts["update-baseline"]) {
    writeFileSync(baselinePath, JSON.stringify(toBaseline(summary), null, 2) + "\n")
    console.error(`baseline written to ${baselinePath}`)
  }
  if (comparison?.regressions.length) return void (process.exitCode = 1)
  if (opts.strict && summary.rows.some((r) => r.plugin?.status === "fail")) return void (process.exitCode = 1)
  if (opts["fail-on-error"] && summary.rows.some((r) => r.plugin?.status === "error")) process.exitCode = 3
}

main().catch((e) => {
  console.error(`evals: ${e.message}`)
  process.exitCode = 2
})
