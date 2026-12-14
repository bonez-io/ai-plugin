import "./lib/isolated-env.mjs"
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { assertNoCredentialHelperCalls } from "./lib/isolated-env.mjs"
import { creation } from "../bin/lib/creation-receipt.mjs"

after(assertNoCredentialHelperCalls)
const result = { output: "https://github.com/acme/app/pull/42\n", exit: 0 }
const command = "gh pr create --repo acme/app --title 'fix tests'"

test("a successful, explicit creation produces only its key", () => {
  assert.deepEqual(creation({ ...result, command }), { key: "acme/app#42" })
  assert.deepEqual(creation({ ...result, command: "gh pr create -R acme/app --fill" }), { key: "acme/app#42" })
})

test("rejects unrelated output, embedded commands and incomplete results", () => {
  for (const change of [
    { command: `echo 'x; ${command}'` }, { command: `echo x && ${command}` }, { command: `${command} --repo other/app` },
    { command: `gh pr create --body 'test --repo acme/app note'` }, { command: `${command} && echo done` },
    { exit: 1 }, { exit: undefined }, { truncated: true }, { output: result.output.repeat(2) },
  ]) assert.equal(creation({ ...result, command, ...change })?.key, undefined)
})
