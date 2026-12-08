// Results of a whole eval run: aggregated per harness x case, written as JSON and Markdown, and compared with a
// stored baseline so a release that stops a harness doing something it did before fails the gate.
//
// A case on a harness is repeated `--runs` times; it passes when the share of passing runs reaches the case's
// min_pass. Runs that could not be made (the CLI is not installed, a timeout, a crash) are "skip" and "error":
// they never turn into a pass or a regression by themselves.

export function aggregate(testCase, runs, runsRequested) {
  const graded = runs.filter((r) => r.status === "pass" || r.status === "fail")
  const passes = graded.filter((r) => r.status === "pass").length
  const rate = graded.length ? passes / graded.length : undefined
  const minPass = testCase.min_pass ?? (runsRequested > 1 ? 0.66 : 1)
  let status
  if (graded.length) status = rate >= minPass ? "pass" : "fail"
  else status = runs.some((r) => r.status === "error") ? "error" : "skip"
  const failed = runs.flatMap((r) => (r.expectations ?? []).filter((e) => e.status === "fail").map((e) => `${e.label}: ${e.detail}`))
  const reason = runs.find((r) => r.reason)?.reason
  return { status, rate, runs: runs.length, graded: graded.length, failures: [...new Set(failed)], reason }
}

export function summarize({ cases, results, harnesses, runsRequested, modes, versions }) {
  const rows = []
  for (const harness of harnesses) {
    for (const c of cases) {
      if (!c.harnesses.includes(harness)) continue
      const row = { harness, case: c.id, title: c.title, tags: c.tags }
      for (const mode of modes) {
        const runs = results.filter((r) => r.harness === harness && r.case === c.id && r.mode === mode)
        if (runs.length) row[mode] = aggregate(c, runs, runsRequested)
      }
      if (row.plugin || row.baseline) rows.push(row)
    }
  }
  const perHarness = {}
  for (const harness of harnesses) {
    const mine = rows.filter((r) => r.harness === harness)
    const count = (mode, st) => mine.filter((r) => r[mode]?.status === st).length
    perHarness[harness] = {
      version: versions?.[harness] ?? null,
      cases: mine.length,
      pass: count("plugin", "pass"),
      fail: count("plugin", "fail"),
      skip: count("plugin", "skip"),
      error: count("plugin", "error"),
      baseline_pass: count("baseline", "pass"),
    }
  }
  return { generated: new Date().toISOString(), runs: runsRequested, modes, harnesses: perHarness, rows }
}

const key = (r) => `${r.harness}/${r.case}`

export function toBaseline(summary) {
  const results = {}
  for (const r of summary.rows) {
    const p = r.plugin
    if (p && (p.status === "pass" || p.status === "fail")) results[key(r)] = { status: p.status, rate: p.rate }
  }
  return { version: 1, updated: summary.generated, harness_versions: Object.fromEntries(Object.entries(summary.harnesses).map(([h, v]) => [h, v.version])), results }
}

// Cases that passed in the baseline and fail now are regressions. A case that is new, or skipped or errored this
// time, is reported but is not one.
export function compare(summary, baseline) {
  const out = { regressions: [], fixed: [], newCases: [], notRun: [] }
  if (!baseline?.results) return out
  const seen = new Set()
  for (const r of summary.rows) {
    const was = baseline.results[key(r)]
    const now = r.plugin
    if (!now) continue
    seen.add(key(r))
    if (!was) {
      if (now.status === "pass" || now.status === "fail") out.newCases.push(key(r))
    } else if (was.status === "pass" && now.status === "fail") out.regressions.push({ id: key(r), was, now })
    else if (was.status === "fail" && now.status === "pass") out.fixed.push(key(r))
    else if (was.status === "pass" && (now.status === "skip" || now.status === "error")) out.notRun.push({ id: key(r), status: now.status, reason: now.reason })
  }
  return out
}

const mark = { pass: "pass", fail: "FAIL", skip: "skip", error: "ERROR" }
const cell = (a) => (a ? `${mark[a.status]}${a.rate !== undefined && a.graded > 1 ? ` ${Math.round(a.rate * 100)}%` : ""}` : "-")

export function toMarkdown(summary, comparison) {
  const out = ["# Plugin eval report", "", `Generated ${summary.generated}. Runs per case: ${summary.runs}. Modes: ${summary.modes.join(", ")}.`, ""]
  out.push("## Per harness", "", "| Harness | Version | Cases | Pass | Fail | Skip | Error | Without plugin: pass |", "| --- | --- | --- | --- | --- | --- | --- | --- |")
  for (const [h, v] of Object.entries(summary.harnesses)) out.push(`| ${h} | ${v.version ?? "not installed"} | ${v.cases} | ${v.pass} | ${v.fail} | ${v.skip} | ${v.error} | ${summary.modes.includes("baseline") ? v.baseline_pass : "-"} |`)
  const hs = Object.keys(summary.harnesses)
  const withBaseline = summary.modes.includes("baseline")
  out.push("", "## Cases", "", `| Case | Tags | ${hs.map((h) => (withBaseline ? `${h} (plugin / none)` : h)).join(" | ")} |`, `| --- | --- | ${hs.map(() => "---").join(" | ")} |`)
  const ids = [...new Set(summary.rows.map((r) => r.case))]
  for (const id of ids) {
    const mine = summary.rows.filter((r) => r.case === id)
    const cells = hs.map((h) => {
      const r = mine.find((x) => x.harness === h)
      if (!r) return "n/a"
      return withBaseline ? `${cell(r.plugin)} / ${cell(r.baseline)}` : cell(r.plugin)
    })
    out.push(`| ${id} | ${mine[0].tags.join(", ")} | ${cells.join(" | ")} |`)
  }
  const failing = summary.rows.filter((r) => r.plugin?.status === "fail")
  if (failing.length) {
    out.push("", "## Failures", "")
    for (const r of failing) out.push(`- **${r.harness} / ${r.case}**: ${r.plugin.failures.join("; ") || "failed"}`)
  }
  const errored = summary.rows.filter((r) => r.plugin?.status === "error")
  if (errored.length) {
    out.push("", "## Runs that could not be made", "")
    for (const r of errored) out.push(`- ${r.harness} / ${r.case}: ${r.plugin.reason}`)
  }
  if (comparison) {
    out.push("", "## Against the stored baseline", "")
    out.push(comparison.regressions.length ? `**${comparison.regressions.length} regression(s):**` : "No regressions.")
    for (const r of comparison.regressions) out.push(`- ${r.id}: passed before, fails now (${(summary.rows.find((x) => key(x) === r.id)?.plugin.failures ?? []).join("; ")})`)
    if (comparison.fixed.length) out.push("", `Fixed: ${comparison.fixed.join(", ")}`)
    if (comparison.newCases.length) out.push("", `New (not in the baseline): ${comparison.newCases.join(", ")}`)
    if (comparison.notRun.length) out.push("", `Passed before, not run now: ${comparison.notRun.map((n) => `${n.id} (${n.status})`).join(", ")}`)
  }
  return out.join("\n") + "\n"
}
