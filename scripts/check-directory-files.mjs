#!/usr/bin/env node
// CI check over the committed directory packages: the file types and names Anthropic's portal accepts, sizes and
// counts. The build runs the same rules before it writes, so this catches a hand edit or a stale tree.
//
//   node scripts/check-directory-files.mjs [plugins/claude-directory ...]
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ALLOWED_EXTENSIONS, checkDirectoryFiles, listFiles } from "./lib/directory-rules.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const targets = process.argv.slice(2)
const defaults = ["plugins/claude-directory", "plugins/cursor-directory", "plugins/openai-directory"]
let failed = 0
for (const dir of targets.length ? targets : defaults) {
  const abs = path.resolve(root, dir)
  if (!fs.existsSync(abs)) { console.error(`${dir}: missing`); failed++; continue }
  const strict = path.basename(dir) === "claude-directory"
  let files = listFiles(abs)
  if (!strict) files = files.filter((f) => f.path !== "LICENSE")
  const problems = checkDirectoryFiles(files, { allowedExtensions: strict ? ALLOWED_EXTENSIONS : [...ALLOWED_EXTENSIONS, "svg"] })
  for (const p of problems) console.error(`${dir}/${p}`)
  if (problems.length) failed++
  else console.log(`ok: ${dir} (${files.length} files)`)
}
process.exitCode = failed ? 1 : 0
