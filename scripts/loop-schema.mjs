#!/usr/bin/env node
// scripts/lib/simple-loop.schema.json is the server's own schema of a loop, never written by hand: what a Bonez server
// shows an agent as `spec` of `create_loop`. The server generates it from the table it reads loops by.
//
//   <the schema as JSON> | node scripts/loop-schema.mjs --write     take it over
//   <the schema as JSON> | node scripts/loop-schema.mjs --check     fail when the bundled one differs
//   node scripts/loop-schema.mjs                                    fail when the bundled one was edited by hand
//
// Input is the schema itself, or a whole `tools/list` answer that has `create_loop`.
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const FILE = join(dirname(fileURLToPath(import.meta.url)), "lib", "simple-loop.schema.json")
const digest = (schema) => createHash("sha256").update(JSON.stringify(schema)).digest("hex")

export function fromServer(value) {
  const tools = value?.result?.tools ?? value?.tools
  const schema = tools ? tools.find((t) => t.name === "create_loop")?.inputSchema?.properties?.spec : value
  if (!schema?.properties?.steps?.items?.properties) throw new Error("not a loop's schema, and no tools/list answer that holds one")
  return schema
}

export const bundled = () => JSON.parse(readFileSync(FILE, "utf8"))
/** The bundled schema, refused when its digest says it is not what was generated. */
export function loopSchema() {
  const { sha256, schema } = bundled()
  if (sha256 !== digest(schema)) throw new Error("scripts/lib/simple-loop.schema.json was edited by hand: generate it with scripts/loop-schema.mjs --write")
  return schema
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const mode = process.argv[2]
    if (mode && !["--write", "--check"].includes(mode)) throw new Error("usage: loop-schema.mjs [--write | --check] < schema.json")
    if (mode === "--write") {
      const schema = fromServer(JSON.parse(readFileSync(0, "utf8")))
      writeFileSync(FILE, `${JSON.stringify({ generated: "scripts/loop-schema.mjs --write", sha256: digest(schema), schema }, null, 1)}\n`)
    }
    const schema = loopSchema()
    if (mode === "--check" && digest(fromServer(JSON.parse(readFileSync(0, "utf8")))) !== digest(schema)) {
      throw new Error("the server's schema of a loop has changed: generate the bundled one again with --write, then run scripts/check-loop-examples.mjs")
    }
    console.log(`ok: the bundled schema is the generated one${mode === "--check" ? ", and the server's" : ""}`)
  } catch (e) {
    console.error(`::error::${e.message}`)
    process.exitCode = 1
  }
}
