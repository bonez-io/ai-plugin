#!/usr/bin/env node
// Checks what `npm publish` would put in @bonez-io/opencode: `npm pack --dry-run` must list only the intended files, and
// all of what the plugin loads at run time. Run by CI on every pull request and by the npm release before it publishes.
//   node scripts/check-opencode-package.mjs
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

// Every file of the tarball must match one of these.
export const ALLOWED = [
  /^package\.json$/, /^LICENSE$/, /^README\.md$/,
  /^opencode\/[\w-]+\.js$/,
  /^bin\/bonez-session-sync\.mjs$/,
  /^bin\/vendor\/agent-import\.bundle\.mjs$/,
  /^bin\/lib\/[\w-]+\.mjs$/,
  /^skills\/[\w-]+\/SKILL\.md$/,
  /^skills\/[\w-]+\/references\/[\w-]+\.md$/,
  /^skills\/[\w-]+\/examples\/[\w-]+\.json$/,
  /^commands\/[\w-]+\.md$/,
]

// What the plugin cannot run without.
export const REQUIRED = [
  "package.json", "LICENSE", "opencode/server.js", "opencode/mcp.js", "opencode/content.js", "opencode/backfill.js", "opencode/delegation.js", "opencode/replay.js",
  "opencode/onboarding.js", "opencode/system-model.js", "bin/bonez-session-sync.mjs", "bin/vendor/agent-import.bundle.mjs",
  "bin/lib/credential.mjs", "bin/lib/client-id.mjs", "bin/lib/system-model.mjs", "bin/lib/grok.mjs",
]

// Problems with a tarball listing (file paths) and its package.json, as a list of sentences; empty when it is as intended.
export function problems(files, pkg) {
  const out = []
  if (pkg.name !== "@bonez-io/opencode") out.push(`the package is named ${pkg.name}, not @bonez-io/opencode`)
  if (pkg.private) out.push("package.json is private: npm refuses to publish it")
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? "")) out.push(`package.json has no semantic version: ${pkg.version}`)
  if (pkg.exports?.["."] !== "./opencode/server.js") out.push("exports['.'] must be ./opencode/server.js")
  for (const f of files) if (!ALLOWED.some(re => re.test(f))) out.push(`unexpected file in the package: ${f}`)
  for (const f of REQUIRED) if (!files.includes(f)) out.push(`missing from the package: ${f}`)
  if (!files.some(f => /^skills\/[\w-]+\/SKILL\.md$/.test(f))) out.push("the package has no skills")
  if (!files.some(f => /^commands\/[\w-]+\.md$/.test(f))) out.push("the package has no commands")
  return out
}

export function packedFiles(cwd = root) {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], shell: process.platform === "win32" })
  return JSON.parse(out)[0].files.map(f => f.path.replaceAll("\\", "/"))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const files = packedFiles()
  const found = problems(files, pkg)
  if (found.length) {
    for (const p of found) console.error(`::error::${p}`)
    process.exit(1)
  }
  console.log(`ok: @bonez-io/opencode@${pkg.version} packs ${files.length} files, all intended`)
}
