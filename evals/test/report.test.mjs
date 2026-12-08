import test from "node:test"
import assert from "node:assert/strict"
import { aggregate, compare, summarize, toBaseline, toMarkdown } from "../lib/report.mjs"

const c = (id, extra = {}) => ({ id, title: id, tags: ["t"], harnesses: ["claude", "codex"], ...extra })
const run = (harness, id, status, extra = {}) => ({ harness, case: id, mode: "plugin", status, expectations: status === "fail" ? [{ label: "x", status: "fail", detail: "why" }] : [], ...extra })

test("one run decides at min_pass 1; repeated runs at 0.66", () => {
  assert.equal(aggregate(c("a"), [run("claude", "a", "pass")], 1).status, "pass")
  assert.equal(aggregate(c("a"), [run("claude", "a", "fail")], 1).status, "fail")
  const two = [run("claude", "a", "pass"), run("claude", "a", "pass"), run("claude", "a", "fail")]
  assert.equal(aggregate(c("a"), two, 3).status, "pass")
  assert.equal(aggregate(c("a", { min_pass: 1 }), two, 3).status, "fail")
  assert.equal(aggregate(c("a"), [run("claude", "a", "pass"), run("claude", "a", "fail")], 2).status, "fail")
})

test("runs that could not be made are error or skip, never pass or fail", () => {
  assert.equal(aggregate(c("a"), [run("claude", "a", "skip", { reason: "not installed" })], 1).status, "skip")
  const e = aggregate(c("a"), [run("claude", "a", "error", { reason: "timeout" })], 1)
  assert.equal(e.status, "error")
  assert.equal(e.reason, "timeout")
  assert.equal(aggregate(c("a"), [run("claude", "a", "error"), run("claude", "a", "pass")], 2).status, "pass")
})

const summary = (results) => summarize({ cases: [c("a"), c("b")], results, harnesses: ["claude", "codex"], runsRequested: 1, modes: ["plugin"], versions: { claude: "2.1", codex: null } })

test("a case that passed in the baseline and fails now is a regression", () => {
  const was = summary([run("claude", "a", "pass"), run("claude", "b", "pass"), run("codex", "a", "pass")])
  const baseline = toBaseline(was)
  const now = summary([run("claude", "a", "fail"), run("claude", "b", "pass"), run("codex", "a", "pass")])
  const cmp = compare(now, baseline)
  assert.deepEqual(cmp.regressions.map((r) => r.id), ["claude/a"])
  assert.deepEqual(cmp.fixed, [])
})

test("fixed, new, and not-run cases are reported but are not regressions", () => {
  const baseline = toBaseline(summary([run("claude", "a", "fail"), run("claude", "b", "pass")]))
  const cmp = compare(summary([run("claude", "a", "pass"), run("claude", "b", "error", { reason: "boom" }), run("codex", "a", "pass")]), baseline)
  assert.deepEqual(cmp.regressions, [])
  assert.deepEqual(cmp.fixed, ["claude/a"])
  assert.deepEqual(cmp.newCases, ["codex/a"])
  assert.equal(cmp.notRun[0].id, "claude/b")
})

test("the baseline records only graded results and the harness versions", () => {
  const b = toBaseline(summary([run("claude", "a", "pass"), run("claude", "b", "error"), run("codex", "a", "skip")]))
  assert.deepEqual(Object.keys(b.results), ["claude/a"])
  assert.equal(b.harness_versions.claude, "2.1")
})

test("the markdown names failures, errors and regressions", () => {
  const s = summary([run("claude", "a", "fail"), run("claude", "b", "error", { reason: "timeout" })])
  const md = toMarkdown(s, compare(s, { results: { "claude/a": { status: "pass" } } }))
  assert.match(md, /\| claude \| 2\.1 \|/)
  assert.match(md, /Failures/)
  assert.match(md, /x: why/)
  assert.match(md, /could not be made[\s\S]*timeout/)
  assert.match(md, /1 regression/)
  assert.match(md, /codex \| not installed/)
})

test("baseline mode adds a without-plugin column", () => {
  const s = summarize({ cases: [c("a")], results: [run("claude", "a", "pass"), { ...run("claude", "a", "fail"), mode: "baseline" }], harnesses: ["claude"], runsRequested: 1, modes: ["plugin", "baseline"] })
  assert.equal(s.harnesses.claude.baseline_pass, 0)
  assert.match(toMarkdown(s), /pass \/ FAIL/)
})
