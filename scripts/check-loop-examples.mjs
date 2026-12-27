#!/usr/bin/env node
// Checks every loop the building-loops skill shows: the files in skills/building-loops/examples and the JSON blocks
// in its Markdown. Offline: the shape against the server's own schema of a loop (scripts/loop-schema.mjs), then what it leaves out (ids
// are unique, a reference names a step that runs before it and a field that step returns).
//
//   node scripts/check-loop-examples.mjs
//
// Whether an operation, its fields and its rights exist is the server's to say: its own test suite expands and
// validates the same files.
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loopSchema } from "./loop-schema.mjs"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
export const SKILL = join(root, "skills", "building-loops")
const SCHEMA = loopSchema()
const KINDS = ["agent", "action", "if", "switch", "classify", "approve", "wait", "for_each", "run_loop"]

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v)

// The part of JSON Schema the server's schema uses. An object with `properties` holds no other key. Returns problems, each
// `<pointer>: <what>`.
function valueProblems(value, schema, at) {
  const type = typeOf(value)
  if (schema.type && schema.type !== type) return [`${at || "/"}: is ${type}, not ${schema.type}`]
  if (schema.enum && !schema.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} is not one of ${schema.enum.join(", ")}`]
  if (type === "array") return schema.items ? value.flatMap((v, i) => valueProblems(v, schema.items, `${at}/${i}`)) : []
  if (type !== "object" || !schema.properties) return []
  return [
    ...(schema.required ?? []).filter((k) => !(k in value)).map((k) => `${at || "/"}: lacks ${k}`),
    ...Object.keys(value).flatMap((k) => (schema.properties[k] ? valueProblems(value[k], schema.properties[k], `${at}/${k}`) : [`${at || "/"}: unknown key ${k}`])),
  ]
}

const STEP = SCHEMA.properties.steps.items
const listProblems = (steps, at) => (Array.isArray(steps) ? steps.flatMap((step, i) => stepProblems(step, `${at}/${i}`)) : [`${at}: is not a list of steps`])

// One step, in the server's words, and what it draws only one level of: exactly one kind, and the steps inside it.
function stepProblems(step, at) {
  const shape = valueProblems(step, STEP, at)
  if (shape.length) return shape
  const kinds = KINDS.filter((k) => k in step)
  if (kinds.length !== 1) return [`${at}: has ${kinds.length ? kinds.join(" and ") : "no kind"}, and a step has exactly one of ${KINDS.join(", ")}`]
  return nestedLists(step).flatMap(([name, list]) => listProblems(list, `${at}/${name}`))
}

export function schemaProblems(spec) {
  const shape = valueProblems(spec, SCHEMA, "")
  if (shape.length) return shape
  const starts = spec.on ?? []
  return [
    ...(starts.length ? [] : ["/on: nothing starts it"]),
    ...starts.flatMap((start, i) => (["event", "schedule", "manual"].filter((k) => k in start).length === 1 ? [] : [`/on/${i}: has exactly one of event, schedule, manual`])),
    ...(spec.steps?.length ? listProblems(spec.steps, "/steps") : ["/steps: has no steps"]),
  ]
}

// Every `{{reference}}` in a value, with where it is.
function* references(value, at) {
  if (typeof value === "string") for (const m of value.matchAll(/(?<!\\)\{\{\s*([^}]+?)\s*\}\}/g)) for (const name of m[1].split("||")) yield { at, path: name.trim().split(".") }
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) yield* references(v, `${at}/${k}`)
}

function nestedLists(step) {
  return [
    ...["then", "else", "rejected"].filter((k) => step[k]).map((k) => [k, step[k]]),
    ...(step.switch ?? []).map((c, i) => [`switch/${i}/steps`, c.steps]),
    ...Object.entries(step.cases ?? {}).map(([k, v]) => [`cases/${k}`, v]),
    ...(step.for_each !== undefined ? [["steps", step.steps]] : []),
  ]
}

// How a step can end when all goes well: what `next` may name.
const outcomesOf = (step) =>
  step.wait !== undefined ? [step.wait.check ? "met" : "arrived"]
    : step.approve !== undefined ? ["approved", "rejected", "no_answer"]
      : step.classify !== undefined ? [...Object.keys(step.labels), "uncertain"]
        : step.outcomes ?? ["done"]

export function referenceProblems(spec) {
  const out = []
  const ids = new Set()
  const starts = spec.on
  const inputs = starts.length === 1 && (starts[0].manual || starts[0].input) ? Object.keys(starts[0].input ?? {}) : undefined
  // `before`: step id -> the step, for those that have always run by now.
  const walk = (steps, before, inItem, at) => {
    const seen = new Map(before)
    steps.forEach((step, i) => {
      const here = `${at}/${i}`
      const own = Object.fromEntries(Object.entries(step).filter(([k]) => !["then", "else", "rejected", "cases", "steps", "next"].includes(k)))
      if (own.switch) own.switch = own.switch.map(({ when }) => ({ when }))
      if (step.agent && [...references(step.task, "")].length) out.push(`${here}/task: a task is fixed words; give the value in input`)
      for (const { at: where, path } of references(own, here)) {
        const [head, field] = path
        const written = `{{${path.join(".")}}}`
        if (head === "run") continue
        if (head === "trigger") {
          if (inputs && field && !inputs.includes(field)) out.push(`${where}: ${written} is not an input of the loop`)
        } else if (head === "item" || head === "index") {
          if (!inItem) out.push(`${where}: ${written} is only there inside for_each`)
        } else if (head === "result" && step.wait?.check) continue
        else if (!seen.has(head)) out.push(`${where}: ${written} names no step that has always run by then`)
        else if (seen.get(head).agent && field && !(field in (seen.get(head).output ?? { summary: "string" }))) out.push(`${where}: ${head} returns no ${field}`)
      }
      for (const [name, list] of nestedLists(step)) walk(list, new Map([...seen, ...(step.id ? [[step.id, step]] : [])]), inItem || name === "steps", `${here}/${name}`)
      if (step.id) {
        if (ids.has(step.id)) out.push(`${here}: the id ${step.id} is used twice`)
        ids.add(step.id)
        seen.set(step.id, step)
      }
    })
  }
  walk(spec.steps, new Map(), false, "/steps")
  for (const { at, path } of references(spec.output, "/output")) if (path[0] !== "trigger" && !ids.has(path[0])) out.push(`${at}: {{${path.join(".")}}} names no step`)
  const targets = (step) => (typeof step.next === "string" ? [step.next] : Object.values(step.next ?? {}))
  const check = (steps) => steps.forEach((step) => {
    if (step.next && typeof step.next === "object") {
      const allowed = [...outcomesOf(step), "failed", "timed_out"]
      for (const o of Object.keys(step.next)) if (step.run_loop === undefined && !allowed.includes(o)) out.push(`${step.id}: it never ends ${o}; it ends ${allowed.join(", ")}`)
    }
    for (const t of targets(step)) if (t !== "end" && !ids.has(t)) out.push(`${step.id}: next names no step ${t}`)
    nestedLists(step).forEach(([, list]) => check(list))
  })
  check(spec.steps)
  return out
}

const OPS = { set_step: ["id"], add_step: ["step"], remove_step: ["id"], rename_step: ["id", "to"], move_step: ["id"], replace_text: ["id", "field", "find", "with"], set: ["set"] }
const EDIT_KEYS = ["op", "id", "to", "field", "find", "with", "set", "unset", "step", "after", "before", "in", "branch"]

export function editProblems(edits, spec) {
  const out = []
  const steps = new Map()
  const index = (list) => list.forEach((s) => { if (s.id) steps.set(s.id, s); nestedLists(s).forEach(([, l]) => index(l)) })
  if (spec) index(spec.steps)
  edits.forEach((edit, i) => {
    const say = (what) => out.push(`/edits/${i}: ${what}`)
    if (!(edit.op in OPS)) return say(`unknown op ${edit.op}`)
    for (const key of OPS[edit.op]) if (!(key in edit)) say(`${edit.op} lacks ${key}`)
    for (const key of Object.keys(edit)) if (!EDIT_KEYS.includes(key)) say(`unknown key ${key}`)
    if (edit.op === "add_step") out.push(...stepProblems(edit.step, `/edits/${i}/step`))
    if (edit.op === "set" && edit.set?.on) out.push(...valueProblems(edit.set.on, SCHEMA.properties.on, `/edits/${i}/set/on`))
    if (!spec) return
    for (const key of ["id", "after", "before", "in"]) if (edit[key] && !steps.has(edit[key])) say(`no step ${edit[key]}`)
    if (edit.op === "replace_text" && steps.get(edit.id)?.[edit.field]?.split(edit.find).length !== 2) say("find does not match exactly once")
    if (edit.op === "add_step") index([edit.step])
  })
  return out
}

const specProblems = (spec) => {
  const shape = schemaProblems(spec)
  return shape.length ? shape : referenceProblems(spec)
}

// What is wrong with one example file, as a list of sentences.
export function exampleProblems(example) {
  const out = []
  for (const key of ["title", "asked", "notes", "spec"]) if (!example[key]) out.push(`lacks ${key}`)
  for (const key of Object.keys(example)) if (!["title", "asked", "notes", "spec", "calls", "change"].includes(key)) out.push(`unknown key ${key}`)
  if (out.length) return out
  for (const spec of [example.spec, ...(example.calls ?? [])]) out.push(...specProblems(spec).map((p) => `${spec.name} ${p}`))
  const called = new Set((example.calls ?? []).map((c) => c.name))
  for (const step of example.spec.steps) if (step.run_loop && !called.has(step.run_loop)) out.push(`calls ${step.run_loop}, which the file does not show`)
  if (example.change) {
    if (example.change.name !== example.spec.name) out.push("the change is for another loop")
    out.push(...editProblems(example.change.edits, example.spec))
  }
  return out
}

export const exampleFiles = () => readdirSync(join(SKILL, "examples")).filter((f) => f.endsWith(".json")).sort()
export const readExample = (file) => JSON.parse(readFileSync(join(SKILL, "examples", file), "utf8"))

// The JSON blocks of a Markdown text: a whole loop, a set of edits, or another call's arguments.
export function blockProblems(text) {
  return [...text.matchAll(/```json\n([\s\S]*?)```/g)].flatMap(([, block], i) => {
    let value
    try {
      value = JSON.parse(block)
    } catch (e) {
      return [`block ${i + 1}: ${e.message}`]
    }
    return (value.steps ? specProblems(value) : value.edits ? editProblems(value.edits) : []).map((p) => `block ${i + 1} ${p}`)
  })
}

export function allProblems() {
  const out = exampleFiles().flatMap((f) => exampleProblems(readExample(f)).map((p) => `examples/${f}: ${p}`))
  const texts = ["SKILL.md", ...readdirSync(join(SKILL, "references")).map((f) => join("references", f))]
  return [...out, ...texts.flatMap((f) => blockProblems(readFileSync(join(SKILL, f), "utf8")).map((p) => `${f}: ${p}`))]
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const found = allProblems()
  for (const p of found) console.error(`::error::${p}`)
  if (!found.length) console.log(`ok: ${exampleFiles().length} example files and the loops in the skill's text are well formed`)
  process.exitCode = found.length ? 1 : 0
}
