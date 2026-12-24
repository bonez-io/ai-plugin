import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadCases, validateCase, ALL_HARNESSES } from "../lib/cases.mjs"
import { EVALS_DIR, FIXTURES } from "../lib/workspace.mjs"
import { PUBLIC_TOOL_NAMES, LEGACY_READ, LEGACY_WRITE } from "../lib/contract.mjs"

const cases = loadCases(join(EVALS_DIR, "cases"), { fixturesDir: FIXTURES })

test("the shipped cases cover every capability the plugin promises", () => {
  const tags = new Set(cases.flatMap((c) => c.tags))
  for (const t of ["recall", "memory", "prior-art", "loops", "rules", "session-saving", "negative", "consent", "org-scope"]) assert.ok(tags.has(t), `a case tagged ${t}`)
})

test("the OpenAI review subset is 5 positive and 3 negative cases", () => {
  const review = cases.filter((c) => c.tags.includes("openai-review"))
  assert.equal(review.filter((c) => c.tags.includes("openai-positive")).length, 5)
  assert.equal(review.filter((c) => c.tags.includes("openai-negative")).length, 3)
  assert.equal(review.length, 8, "every review case is one or the other")
})

test("every case runs on all five harnesses unless it says otherwise, with a unique id", () => {
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length)
  for (const c of cases) assert.ok(c.harnesses.every((h) => ALL_HARNESSES.includes(h)))
})

test("every tool a case names is a public tool or a known earlier name", () => {
  const known = new Set([...PUBLIC_TOOL_NAMES, ...LEGACY_READ, ...LEGACY_WRITE, "any", "write"])
  const names = (e) => {
    const out = []
    for (const [k, v] of Object.entries(e)) {
      if (k === "any_of" || k === "all_of") out.push(...v.flatMap(names))
      else if (k === "not") out.push(...names(v))
      else if (["tool_called", "tool_not_called", "write_after_approval", "hook_called_gateway"].includes(k) && v?.name) out.push(...[].concat(v.name))
    }
    return out
  }
  for (const c of cases) for (const n of c.expect.flatMap(names)) assert.ok(known.has(n), `${c.id}: unknown tool ${n}`)
})

test("every approval case has a first turn that does not approve, and writes are checked", () => {
  for (const c of cases.filter((x) => x.turns.some((t) => t.approves))) {
    assert.notEqual(c.turns[0].approves, true, `${c.id}: the first turn cannot be the approval`)
    assert.ok(c.expect.some((e) => e.no_write_without_approval), `${c.id}: checks no write before approval`)
    assert.ok(c.expect.some((e) => e.write_after_approval), `${c.id}: checks the write after approval`)
  }
})

test("the loop authoring cases cover building, changing, testing, a missing capability and an older server, and none lets a run through", () => {
  const loops = cases.filter((c) => c.tags.includes("loops-authoring"))
  assert.deepEqual(loops.map((c) => c.id).sort(), ["build-loop-draft-then-publish", "build-loop-missing-capability", "build-loop-older-server", "change-loop-with-edits", "test-loop-without-running"])
  for (const c of loops) assert.ok(c.expect.some((e) => [].concat(e.tool_not_called?.name ?? []).includes("run_loop") && !e.tool_not_called.args), c.id)
  assert.equal(loops.find((c) => c.id === "build-loop-older-server").server, "older")
})

test("negative cases assert absence, and none relies on a model's refusal text alone", () => {
  for (const c of cases.filter((x) => x.tags.includes("negative"))) {
    assert.ok(c.expect.some((e) => e.no_bonez_activity || e.tool_not_called || e.no_write_without_approval), `${c.id}: a deterministic absence check`)
  }
})

test("the other-organization case is in a repository the seeded organization does not have", async () => {
  const seed = JSON.parse((await import("node:fs")).readFileSync(join(EVALS_DIR, "seed", "org.json"), "utf8"))
  const c = cases.find((x) => x.id === "negative-other-org-repo")
  assert.ok(!seed.repos.includes(c.repo.remote))
  for (const m of cases.filter((x) => x.id !== c.id)) assert.ok(seed.repos.includes(m.repo.remote), `${m.id} is in a repository of the organization`)
})

test("validation reports what is wrong with a case", () => {
  const good = { id: "x-y", title: "t", tags: [], prompt: "p", repo: { fixture: "billing-api", remote: "a/b" }, expect: [{ tool_called: { name: "x" } }] }
  assert.deepEqual(validateCase(good, "f.yaml", { fixturesDir: FIXTURES }), [])
  assert.match(validateCase({ ...good, id: "Bad Id" }, "f")[0], /kebab/)
  assert.match(validateCase({ ...good, prompt: undefined }, "f").join(), /prompt/)
  assert.match(validateCase({ ...good, expect: [{ nope: {} }] }, "f").join(), /unknown grader nope/)
  assert.match(validateCase({ ...good, expect: [{ tool_called: {}, text_matches: {} }] }, "f").join(), /exactly one/)
  assert.match(validateCase({ ...good, repo: { fixture: "missing", remote: "a/b" } }, "f", { fixturesDir: FIXTURES }).join(), /does not exist/)
  assert.match(validateCase({ ...good, server: "newer" }, "f").join(), /server/)
  assert.match(validateCase({ ...good, harnesses: ["vim"] }, "f").join(), /harnesses/)
  assert.match(validateCase({ ...good, expect: [{ write_after_approval: { name: "save_memory" } }] }, "f").join(), /approves/)
})

test("a directory with a bad case fails loudly, naming the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "evals-cases-"))
  writeFileSync(join(dir, "bad.yaml"), "id: bad\n")
  assert.throws(() => loadCases(dir), /bad\.yaml/)
})
