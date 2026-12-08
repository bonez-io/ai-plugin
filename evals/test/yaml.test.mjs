import { test } from "node:test"
import assert from "node:assert/strict"
import { parseYaml } from "../lib/yaml.mjs"

test("maps, lists, scalars and comments", () => {
  const v = parseYaml(`# top
id: a-b            # trailing
n: 3
f: 0.5
yes: true
none: null
quoted: "a: b # not a comment"
single: 'it''s'
list:
  - one
  - two
inline: [a, "b c", 3]
map: {x: 1, y: [z]}
`)
  assert.deepEqual(v, {
    id: "a-b", n: 3, f: 0.5, yes: true, none: null,
    quoted: "a: b # not a comment", single: "it's",
    list: ["one", "two"], inline: ["a", "b c", 3], map: { x: 1, y: ["z"] },
  })
})

test("sequences of maps, nested", () => {
  const v = parseYaml(`
turns:
  - prompt: hello
    approves: true
  - prompt: "again"
expect:
  - any_of:
      - tool_called: {name: x}
      - hook_injected:
          tag: Bonez
  - label: second
    text_matches: {regex: "a|b"}
`)
  assert.deepEqual(v, {
    turns: [{ prompt: "hello", approves: true }, { prompt: "again" }],
    expect: [
      { any_of: [{ tool_called: { name: "x" } }, { hook_injected: { tag: "Bonez" } }] },
      { label: "second", text_matches: { regex: "a|b" } },
    ],
  })
})

test("block scalars keep their lines", () => {
  const v = parseYaml(`a: |
  line one
    indented
  line three
b: >
  folded
  text
c: x
`)
  assert.equal(v.a, "line one\n  indented\nline three\n")
  assert.equal(v.b, "folded text\n")
  assert.equal(v.c, "x")
})

test("a list at the same indent as its key", () => {
  assert.deepEqual(parseYaml("tags:\n- a\n- b\nz: 1\n"), { tags: ["a", "b"], z: 1 })
})

test("errors name the line", () => {
  assert.throws(() => parseYaml("a: 1\na: 2\n"), /line 2.*duplicate/)
  assert.throws(() => parseYaml("a: 1\n\tb: 2\n"), /tabs/)
  assert.throws(() => parseYaml("a: [1, 2\n"), /line 1/)
  assert.throws(() => parseYaml("a: &x 1\n"), /anchors/)
})

test("every shipped case file parses", async () => {
  const { loadCases } = await import("../lib/cases.mjs")
  const { FIXTURES, EVALS_DIR } = await import("../lib/workspace.mjs")
  const cases = loadCases(`${EVALS_DIR}/cases`, { fixturesDir: FIXTURES })
  assert.ok(cases.length >= 12)
})
