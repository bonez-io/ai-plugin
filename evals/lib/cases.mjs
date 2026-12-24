// Loads and checks the case files in evals/cases/*.yaml. A case is one task given to a coding agent in a small
// repository, plus what the agent (and the plugin around it) must and must not do.
//
//   id:          unique, kebab-case
//   title:       one line
//   tags:        free tags; `openai-positive` / `openai-negative` mark the directory review subset
//   harnesses:   which harnesses it runs on (default: all five)
//   repo:        { fixture: <dir under fixtures/repos>, remote: "<owner>/<name>" (the git origin), org: "member" | "other" }
//   server:      "older" for a stub gateway without loop drafts (creating a loop there publishes it); default: every public tool
//   session_saving: true when the case needs the computer's session saving on (default false)
//   edits:       true when the task needs the agent to edit files (default false)
//   turns:       [{ prompt, approves? }]  or  prompt: "..." for one turn
//   expect:      [ { <grader>: <spec> } ]   see lib/graders.mjs
//   min_pass:    share of runs that must pass when a case is repeated (default 1, or 0.66 for --runs > 1)
import { readdirSync, readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { parseYaml } from "./yaml.mjs"
import { GRADER_NAMES } from "./graders.mjs"

export const ALL_HARNESSES = ["claude", "codex", "cursor", "opencode", "grok"]

function checkExpectation(e, where, errors) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return errors.push(`${where}: an expectation is a map with one grader`)
  const keys = Object.keys(e).filter((k) => !["only", "except", "label"].includes(k))
  if (keys.length !== 1) return errors.push(`${where}: expected exactly one grader, got ${keys.join(", ") || "none"}`)
  const [k] = keys
  if (!GRADER_NAMES.includes(k)) return errors.push(`${where}: unknown grader ${k}`)
  if (k === "all_of" || k === "any_of") {
    if (!Array.isArray(e[k]) || !e[k].length) errors.push(`${where}: ${k} takes a list`)
    else e[k].forEach((x, i) => checkExpectation(x, `${where}.${k}[${i}]`, errors))
  }
  if (k === "not") checkExpectation(e.not, `${where}.not`, errors)
  for (const f of ["only", "except"]) {
    if (e[f] !== undefined && (!Array.isArray(e[f]) || e[f].some((h) => !ALL_HARNESSES.includes(h)))) errors.push(`${where}: ${f} lists harness names`)
  }
}

export function validateCase(c, file, { fixturesDir } = {}) {
  const errors = []
  const at = `${file}`
  if (!c || typeof c !== "object") return [`${at}: not a map`]
  if (!/^[a-z0-9][a-z0-9-]*$/.test(c.id ?? "")) errors.push(`${at}: id must be kebab-case`)
  if (typeof c.title !== "string" || !c.title) errors.push(`${at}: title is required`)
  if (!Array.isArray(c.tags)) errors.push(`${at}: tags must be a list`)
  const turns = c.turns ?? (typeof c.prompt === "string" ? [{ prompt: c.prompt }] : undefined)
  if (!Array.isArray(turns) || !turns.length) errors.push(`${at}: needs prompt or turns`)
  else turns.forEach((t, i) => typeof t?.prompt === "string" && t.prompt.trim() ? 0 : errors.push(`${at}: turn ${i} has no prompt`))
  if (c.harnesses !== undefined && (!Array.isArray(c.harnesses) || c.harnesses.some((h) => !ALL_HARNESSES.includes(h)))) errors.push(`${at}: harnesses must be among ${ALL_HARNESSES.join(", ")}`)
  if (!c.repo || typeof c.repo.fixture !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(c.repo.remote ?? "")) errors.push(`${at}: repo needs fixture and remote "owner/name"`)
  else if (fixturesDir && !existsSync(join(fixturesDir, c.repo.fixture))) errors.push(`${at}: fixture ${c.repo.fixture} does not exist`)
  if (c.repo && c.repo.org !== undefined && !["member", "other"].includes(c.repo.org)) errors.push(`${at}: repo.org is member or other`)
  if (c.server !== undefined && c.server !== "older") errors.push(`${at}: server is older, or left out`)
  if (!Array.isArray(c.expect) || !c.expect.length) errors.push(`${at}: expect needs at least one expectation`)
  else c.expect.forEach((e, i) => checkExpectation(e, `${at}: expect[${i}]`, errors))
  if (c.expect?.some((e) => e.write_after_approval) && !turns?.some((t) => t.approves)) errors.push(`${at}: write_after_approval needs a turn with approves: true`)
  return errors
}

export function loadCases(dir, { fixturesDir } = {}) {
  const cases = []
  const errors = []
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort()) {
    let parsed
    try {
      parsed = parseYaml(readFileSync(join(dir, file), "utf8"))
    } catch (e) {
      errors.push(`${file}: ${e.message}`)
      continue
    }
    const problems = validateCase(parsed, file, { fixturesDir })
    if (problems.length) {
      errors.push(...problems)
      continue
    }
    cases.push({
      harnesses: ALL_HARNESSES,
      session_saving: false,
      edits: false,
      ...parsed,
      repo: { org: "member", ...parsed.repo },
      turns: parsed.turns ?? [{ prompt: parsed.prompt }],
      file,
    })
  }
  const ids = new Set()
  for (const c of cases) {
    if (ids.has(c.id)) errors.push(`${c.file}: duplicate id ${c.id}`)
    ids.add(c.id)
  }
  if (errors.length) throw new Error(`invalid eval cases:\n  ${errors.join("\n  ")}`)
  return cases
}
