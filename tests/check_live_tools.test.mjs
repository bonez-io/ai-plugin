// scripts/check-live-tools.mjs against a stub server: the release publishes only when the answer is yes.
// Run: node --test tests/check_live_tools.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..")
const names = JSON.parse(readFileSync(join(REPO, "scripts/plugin/public-tools.json"), "utf8")).tools.map((t) => t.name)

async function ask(status, body) {
  const server = createServer((_, res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/`
    return await new Promise((resolve) =>
      execFile(process.execPath, [join(REPO, "scripts/check-live-tools.mjs"), "--url", url], (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout, stderr })))
  } finally {
    server.close()
  }
}

test("passes when the server has every tool, and may have more", async () => {
  const r = await ask(200, { tools: [...names, "a_newer_tool"] })
  assert.equal(r.code, 0, r.stderr)
})

test("fails and names the tools the server does not have yet", async () => {
  const r = await ask(200, { tools: names.slice(1) })
  assert.equal(r.code, 1)
  assert.match(r.stderr, new RegExp(names[0]))
})

test("fails when the server does not answer the question", async () => {
  assert.equal((await ask(401, { code: "unauthenticated" })).code, 1)
  assert.equal((await ask(200, {})).code, 1)
})
