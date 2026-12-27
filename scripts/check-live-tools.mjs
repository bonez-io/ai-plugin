#!/usr/bin/env node
// Is every tool this plugin names live on the server it points at? The release asks before it publishes anything, so
// no plugin outruns its server. The list the server answers with holds names only and needs no sign-in.
//
//   node scripts/check-live-tools.mjs                 ask once
//   node scripts/check-live-tools.mjs --wait 60       keep asking for up to 60 minutes
//   node scripts/check-live-tools.mjs --url <url>     another server's list
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const json = (...p) => JSON.parse(readFileSync(join(root, ...p), "utf8"))
const option = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? fallback : process.argv[i + 1]
}

const url = option("--url", `${json("scripts/plugin/meta.json").mcpUrl}/install/tools.json`)
const deadline = Date.now() + Number(option("--wait", "0")) * 60_000
const wanted = json("scripts/plugin/public-tools.json").tools.map((t) => t.name)

async function problem() {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) return `${url} answered ${res.status}`
    const { tools } = await res.json()
    if (!Array.isArray(tools)) return `${url} holds no list of tools`
    const missing = wanted.filter((name) => !tools.includes(name))
    return missing.length ? `not live yet: ${missing.join(", ")}` : ""
  } catch (e) {
    return `${url}: ${e.message}`
  }
}

for (;;) {
  const why = await problem()
  if (!why) {
    console.log(`ok: all ${wanted.length} tools are live`)
    break
  }
  console.error(why)
  if (Date.now() >= deadline) {
    process.exitCode = 1
    break
  }
  await new Promise((resolve) => setTimeout(resolve, 60_000))
}
