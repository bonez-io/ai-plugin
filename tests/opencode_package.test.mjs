// What `npm publish` ships for @bonez-io/opencode, and the release workflow that publishes it.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ALLOWED, REQUIRED, packedFiles, problems } from "../scripts/check-opencode-package.mjs"

const root = join(fileURLToPath(new URL("../", import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const read = p => readFileSync(join(root, p), "utf8")

test("npm pack --dry-run holds only intended files, and everything the plugin loads", () => {
  const files = packedFiles()
  assert.deepEqual(problems(files, pkg), [])
  for (const f of REQUIRED) assert.ok(files.includes(f), f)
  // Every skill folder and every command of the repository is in the package: they are read by listing.
  for (const d of readdirSync(join(root, "skills"), { withFileTypes: true }).filter(e => e.isDirectory())) assert.ok(files.includes(`skills/${d.name}/SKILL.md`), d.name)
  for (const f of readdirSync(join(root, "commands")).filter(f => f.endsWith(".md"))) assert.ok(files.includes(`commands/${f}`), f)
})

test("the package never carries tests, other harnesses' copies, hooks, scripts, credentials or workflow files", () => {
  const files = packedFiles()
  for (const re of [/^tests\//, /^codex\//, /^cursor\//, /^hooks\//, /^scripts\//, /^\.github\//, /^docs\//, /credentials/i, /\.env/, /\.test\./]) {
    assert.deepEqual(files.filter(f => re.test(f) && f !== "bin/lib/credential.mjs"), [], String(re))
  }
})

test("the check names a stray file, a missing one, a private package and a wrong name", () => {
  const good = packedFiles()
  assert.ok(problems([...good, "tests/x.test.mjs"], pkg).some(p => /unexpected file.*tests\/x\.test\.mjs/.test(p)))
  assert.ok(problems(good.filter(f => f !== "opencode/server.js"), pkg).some(p => /missing.*opencode\/server\.js/.test(p)))
  assert.ok(problems(good, { ...pkg, private: true }).some(p => /private/.test(p)))
  assert.ok(problems(good, { ...pkg, name: "opencode-bonez-capture" }).some(p => /named/.test(p)))
  assert.ok(problems(good, { ...pkg, version: "latest" }).some(p => /semantic version/.test(p)))
  assert.ok(ALLOWED.every(re => re instanceof RegExp))
})

test("publish workflow: tag-triggered, off unless NPM_PUBLISH is true, provenance, public, tag must match the version", () => {
  const wf = read(".github/workflows/npm-publish.yml")
  assert.match(wf, /on:\n\s+push:\n\s+tags: \["v\*"\]/)
  assert.match(wf, /if: vars\.NPM_PUBLISH == 'true'/)
  assert.match(wf, /id-token: write/)
  assert.match(wf, /npm publish --provenance --access public/)
  assert.match(wf, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/)
  assert.match(wf, /GITHUB_REF_NAME.*v\$got|"v\$got"/)
  assert.match(wf, /check-opencode-package\.mjs/)
  assert.doesNotMatch(wf, /npm publish(?!.*--provenance)/m)
})

test("CONTRIBUTING says how to turn publishing on: the npm organization, the token and the variable", () => {
  const doc = read("CONTRIBUTING.md")
  assert.match(doc, /npm organization/)
  assert.match(doc, /trusted publishing/i)
  assert.match(doc, /workflow filename `npm-publish\.yml`/)
  assert.match(doc, /repository `ai-plugin`/)
  assert.match(doc, /Delete the repository secret `NPM_TOKEN`/)
  assert.match(doc, /NPM_TOKEN/)
  assert.match(doc, /NPM_PUBLISH/)
  assert.match(doc, /--provenance --access public/)
})

test("package.json is publishable: scoped, public, a repository for provenance, no private flag", () => {
  assert.equal(pkg.name, "@bonez-io/opencode")
  assert.equal(pkg.private, undefined)
  assert.equal(pkg.publishConfig.access, "public")
  assert.match(pkg.repository.url, /github\.com\/bonez-io\/ai-plugin/)
})
