#!/usr/bin/env node
// Checks every loop the building-loops skill shows: the files in skills/building-loops/examples and the JSON blocks
// in its Markdown. Offline: the shape against scripts/lib/simple-loop.schema.json, then what a schema cannot say (ids
// are unique, a reference names a step that runs before it and a field that step returns).
//
//   node scripts/check-loop-examples.mjs
//
// Whether an operation, its fields and its rights exist is the server's to say: its own test suite expands and
// validates the same files.
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
export const SKILL = join(root, "skills", "building-loops")
const SCHEMA = JSON.parse(readFileSync(join(root, "scripts", "lib", "simple-loop.schema.json"), "utf8"))

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v)
const isObject = (v) => typeOf(v) === "object"

// The part of JSON Schema the bundled schema uses. Returns problems, each `<pointer>: <what>`.
export function schemaProblems(value, schema = SCHEMA, at = "", top = SCHEMA) {
  if (schema.$ref) return schemaProblems(value, top.$defs[schema.$ref.split("/").pop()], at, top)
  const out = []
  const say = (what) => out.push(`${at || "/"}: ${what}`)
  for (const list of [schema.anyOf, schema.oneOf]) {
    if (!list) continue
    const tried = list.map((s) => schemaProblems(value, s, at, top))
    const fits = tried.filter((t) => !t.length).length
    if (fits === 1 || (fits && list === schema.anyOf)) continue
    // The alternative whose own key is there says it best: a step with `wait` is a wrong wait, not a wrong everything.
    const resolved = list.map((s) => (s.$ref ? top.$defs[s.$ref.split("/").pop()] : s))
    const byKey = resolved.findIndex((s) => s.required && isObject(value) && s.required[0] in value)
    // Else the one that got inside the value before it found something wrong.
    const meant = byKey >= 0 ? byKey : tried.findIndex((t) => t.length && t.every((p) => p.startsWith(`${at}/`) && !p.startsWith(`${at || "/"}: `)))
    if (fits > 1) say("fits more than one kind")
    else out.push(...(meant >= 0 ? tried[meant] : [`${at || "/"}: fits none of the ${list.length} allowed shapes`]))
  }
  const type = typeOf(value)
  if (schema.type && schema.type !== type && !(schema.type === "number" && type === "integer")) {
    say(`is ${type}, not ${schema.type}`)
    return out
  }
  if ("const" in schema && value !== schema.const) say(`is not ${JSON.stringify(schema.const)}`)
  if (schema.enum && !schema.enum.includes(value)) say(`${JSON.stringify(value)} is not one of ${schema.enum.join(", ")}`)
  if (type === "string") {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) say(`${JSON.stringify(value)} does not match ${schema.pattern}`)
    if (value.length < (schema.minLength ?? 0)) say("is empty")
    if (value.length > (schema.maxLength ?? Infinity)) say("is too long")
  }
  if (type === "integer" || type === "number") {
    if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) say("is out of range")
  }
  if (type === "array") {
    if (value.length < (schema.minItems ?? 0)) say("has too few items")
    if (schema.items) value.forEach((v, i) => out.push(...schemaProblems(v, schema.items, `${at}/${i}`, top)))
  }
  if (type === "object") {
    const keys = Object.keys(value)
    for (const key of schema.required ?? []) if (!(key in value)) say(`lacks ${key}`)
    if (keys.length < (schema.minProperties ?? 0) || keys.length > (schema.maxProperties ?? Infinity)) say("has too few or too many keys")
    for (const key of keys) {
      const known = schema.properties?.[key]
      if (known) out.push(...schemaProblems(value[key], known, `${at}/${key}`, top))
      else if (schema.additionalProperties === false) say(`unknown key ${key}`)
      else if (isObject(schema.additionalProperties)) out.push(...schemaProblems(value[key], schema.additionalProperties, `${at}/${key}`, top))
    }
  }
  return out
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
  const starts = [].concat(spec.on)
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
    if (edit.op === "add_step") out.push(...schemaProblems(edit.step, { $ref: "#/$defs/step" }, `/edits/${i}/step`))
    if (edit.op === "set" && edit.set?.on) out.push(...schemaProblems(edit.set.on, SCHEMA.properties.on, `/edits/${i}/set/on`))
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
