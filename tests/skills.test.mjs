// The skills and commands: the six skills and four commands, written for the public tools.
//
// Each skill description leads with when to use it and stays short and YAML-safe. Nothing names a removed tool,
// and the wording is safe to ship in a directory build: no instruction to prefer Bonez, no mention of hooks, no
// call to another connector, no wording a validator can read as a password-store command.
//
// Offline and dependency-free (Node's built-in runner).
// Run: node --test tests/skills.test.mjs   (or ./tests/test_skills.sh)
import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { allProblems, exampleFiles, exampleProblems, readExample, referenceProblems, schemaProblems } from "../scripts/check-loop-examples.mjs"
import { bundled } from "../scripts/loop-schema.mjs"

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (...parts) => readFileSync(join(REPO, ...parts), "utf8")

const PUBLIC_TOOLS = [
  "search_system_model", "get_system_model_record", "query_system_model", "get_system_model_schema",
  "recall_memories", "save_memory", "close_memory",
  "list_loops", "get_loop", "get_loop_run", "get_loop_catalog", "list_loop_resources", "list_loop_events", "save_loop_gap", "create_loop", "update_loop", "publish_loop",
  "run_loop", "run_loop_trial", "cancel_loop_run", "retire_loop", "restore_loop", "delete_loop_draft",
  "list_agents", "get_agent", "create_agent", "update_agent",
  "list_bonez_sessions", "get_bonez_session", "start_bonez_session", "send_to_bonez_session", "stop_bonez_session",
  "list_skills", "get_skill", "save_skill",
  "list_approvals", "decide_approval",
  "run_loop_trial", "list_inbox_items", "get_inbox_item", "create_inbox_item", "update_inbox_item",
]
const REMOVED = [
  "vendor_search", "vendor_info", "vendor_read", "vendor_write", "vendor_status",
  "rules_read", "rules_write", "memory_cite", "memory_recall", "memory_save", "memory_source_turns",
  "system_model_search", "system_model_fetch", "system_model_query", "system_model_schema", "system_model_history",
  "environment_attach", "environment_save", "channel_create", "channel_bind", "channel_close", "channel_unbind",
  "send_message", "edit_message", "delete_message", "read_thread", "read_channel",
]
const SKILLS = {
  "recalling-team-context": ["recall_memories", "get_system_model_record"],
  "remembering": ["save_memory", "close_memory"],
  "finding-prior-art-and-owners": ["search_system_model", "get_system_model_record", "get_system_model_schema", "query_system_model"],
  "suggesting-loops": ["list_loops", "get_loop_catalog", "create_loop", "run_loop", "list_approvals", "decide_approval"],
  "building-loops": ["list_loops", "list_agents", "get_loop_catalog", "list_loop_resources", "create_loop", "update_loop", "publish_loop", "run_loop_trial", "run_loop", "get_loop_run", "save_loop_gap"],
  "reviewing-with-team-rules": ["recall_memories"],
}
// Each description names the moments to reach for the skill, in the person's own words.
const TRIGGERS = {
  "recalling-team-context": [/starting a task/i, /what do we know about this/i],
  "remembering": [/"remember"/, /"from now on"/, /"we always"/],
  "finding-prior-art-and-owners": [
    /"who owns"/, /"why was this built"/, /"has anyone done this before"/, /"what changed"/,
    /"what is our policy"/, /"how does X work"/, /"what was decided"/, /"how many"/, /"list all"/,
  ],
  "suggesting-loops": [/"every morning"/, /"whenever a PR opens"/, /"each release"/],
  "building-loops": [/"create a loop"/, /"test the loop"/, /"change the schedule"/, /"why did last night's run fail"/],
  "reviewing-with-team-rules": [/review a pull request/i],
}
// Words written like a tool name that are edits of a loop or fields.
const FIELDS = new Set(["run_loop"])
const COMMANDS = ["loops", "recall", "remember", "setup"]

const frontmatter = (text) => text.split("\n---\n")[0]
const field = (text, name) => frontmatter(text).match(new RegExp(`^${name}: (.+)$`, "m"))?.[1]
const skillText = (name) => read("skills", name, "SKILL.md")
const REFERENCES = ["diagnosing", "editing", "older-servers", "starts-and-places", "step-agent", "steps", "testing", "values"]
const walk = (dir) => readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))
const ALL = [...walk("skills"), ...walk("commands")]
// A tool name as written in prose: in backticks, or inside a JSON block.
const mentioned = (text) => new Set([...text.matchAll(/`([a-z][a-z0-9_]+)`/g)].map((m) => m[1]))

describe("the skill set", () => {
  test("exactly the six skills, each one a SKILL.md; only building-loops has reference and example files", () => {
    assert.deepEqual(readdirSync(join(REPO, "skills")).sort(), Object.keys(SKILLS).sort())
    const extra = [...REFERENCES.map((r) => `references/${r}.md`), ...exampleFiles().map((f) => `examples/${f}`)]
    assert.deepEqual(walk("skills").sort(), [...Object.keys(SKILLS).map((s) => `skills/${s}/SKILL.md`), ...extra.map((f) => `skills/building-loops/${f}`)].sort())
  })

  for (const [skill, tools] of Object.entries(SKILLS)) {
    describe(skill, () => {
      const text = skillText(skill)
      const description = field(text, "description")

      test("has the folder's name and a description under 1000 characters that parses as a YAML scalar", () => {
        assert.ok(text.startsWith("---\n"))
        assert.equal(field(text, "name"), skill)
        assert.ok(description && description.length > 100 && description.length < 1000, `description is ${description?.length} characters`)
        assert.doesNotMatch(description, /: | #|^["'&*!|>%@`]/, "a colon-space, a space-hash or a leading indicator breaks the YAML scalar")
        assert.equal(frontmatter(text).split("\n").length, 3, "the frontmatter holds name and description only")
      })

      test("the description leads with the moment to use it and holds its trigger phrases", () => {
        assert.doesNotMatch(description, /^(Use|Always)\b/)
        assert.match(description, /\bUse when\b/)
        for (const re of TRIGGERS[skill]) assert.match(description, re)
      })

      test("names the tools it uses, and they are public tools", () => {
        const names = mentioned(text)
        for (const tool of tools) assert.ok(names.has(tool), `${skill} does not name ${tool}`)
        for (const name of names) {
          if (/^(get|list|search|query|recall|save|close|create|update|run|retire|decide|start|send|stop|publish|restore|delete|cancel)_/.test(name) && !FIELDS.has(name)) assert.ok(PUBLIC_TOOLS.includes(name), `${name} is not a public tool`)
        }
      })
    })
  }

  test("every public tool is covered by some skill, except the ones about sessions and saved skills", () => {
    const all = walk("skills").filter((f) => f.endsWith(".md")).map((f) => read(f)).join("\n")
    const outside = new Set(["list_bonez_sessions", "get_bonez_session", "start_bonez_session", "send_to_bonez_session", "stop_bonez_session", "list_skills", "get_skill", "save_skill", "get_loop", "update_loop", "retire_loop", "get_agent", "update_agent", "get_loop_run", "cancel_loop_run", "restore_loop", "delete_loop_draft", "list_loop_events"])
    for (const tool of PUBLIC_TOOLS.filter((t) => !outside.has(t))) assert.ok(all.includes(`\`${tool}\``), `no skill names ${tool}`)
  })

  test("the recall skill takes the repository and the task on the seed call, and refs with the same task", () => {
    const text = skillText("recalling-team-context")
    assert.ok(text.includes('{"repo": "owner/repo", "message": "<the task in one sentence>"}'))
    assert.match(text, /"refs": \[/)
    assert.match(text, /If the server refuses `message` together with `refs`, send the refs alone/)
  })

  test("remembering saves only after the person agrees, offers once, and never stores secrets", () => {
    const text = skillText("remembering")
    assert.match(text, /Save only after a clear yes/)
    assert.match(text, /Offer once per idea/)
    assert.match(text, /Never save secrets/)
    assert.match(text, /`close_memory`/)
  })

  test("remembering and /bonez:remember name the real kinds and required fields, and none that do not exist", () => {
    for (const file of ["skills/remembering/SKILL.md", "commands/remember.md"]) {
      const text = read(file)
      for (const kind of ["rule", "skill", "procedure", "gotcha", "decision", "fact", "preference", "note", "flow"]) assert.ok(text.includes(`\`${kind}\``), `${file} lacks kind ${kind}`)
      assert.doesNotMatch(text, /`convention`|`context`/, file)
      assert.match(text, /`content`/)
      assert.match(text, /`description`/)
    }
    const text = skillText("remembering")
    for (const f of ["about", "scope", "basis", "expiry", "reason"]) assert.ok(text.includes(`\`${f}\``), f)
  })

  test("building-loops names the agent fields create_agent and update_agent take", () => {
    const text = read("skills", "building-loops", "references", "step-agent.md")
    for (const f of ["handle", "display_name", "description", "persona", "skills[]", "plugins[]", "rig", "avatar", "expected_version"]) assert.ok(text.includes(`\`${f}\``), f)
  })

  test("no skill asks get_system_model_record for `history`", () => {
    for (const skill of Object.keys(SKILLS)) assert.doesNotMatch(skillText(skill), /"history"\s*:|`history`/)
    assert.match(skillText("finding-prior-art-and-owners"), /`include_revisions`/)
  })

  test("suggesting-loops creates nothing without a yes, leaves building to building-loops and approvals to the person", () => {
    const text = skillText("suggesting-loops")
    assert.match(text, /Nothing is created on silence/)
    assert.match(text, /never decide on their behalf/)
    assert.match(text, /Once per idea per session/)
    assert.match(text, /`paused`/)
    assert.match(text, /follow the `building-loops` skill/)
    assert.match(text, /A yes to the offer asks for the loop you offered, no more/)
    assert.match(text, /asks first about any right the offer did not clearly call for/)
    assert.doesNotMatch(text, /`create_agent`|dry run|flow_version/, "building lives in building-loops")
  })

  test("building-loops publishes what was asked for, asks first about the rest, and works without the new tools", () => {
    const text = skillText("building-loops")
    assert.match(text, /A draft runs nothing/)
    // The rule is the server's own sentence, the one its answers give in `next`; its test suite compares them.
    assert.match(text, /clearly calls for every right it needs, publish it without asking again, then tell them in plain words what it can now do/)
    assert.match(text, /Ask first if it needs a right .*asked for a draft or to see it first, or if who, where or what it acts on was a guess/)
    assert.match(text, /person they did not name, or that could mean several, is a guess, however likely; the only one there is, is not/)
    assert.match(text, /When you ask, save the draft.* wait for a clear yes/)
    assert.match(text, /Asking for a loop is not asking to run it: run it for real only when the person asked for that/)
    assert.match(text, /Without it the server is an older one/)
    const older = read("skills", "building-loops", "references", "older-servers.md")
    assert.match(older, /publish at once and switch the loop on/)
    assert.match(older, /`dry_run: true`/)
    for (const tool of ["publish_loop", "list_loop_resources", "list_loop_events"]) assert.ok(!older.replace("Servers without `publish_loop`", "").includes(`\`${tool}\``), `an older server has no ${tool}`)
  })

  test("the reference files name only public tools", () => {
    for (const r of REFERENCES) {
      for (const name of mentioned(read("skills", "building-loops", "references", `${r}.md`))) {
        if (/_(loops?|agents?|run|draft|trial|gap|catalog|events|resources|skills?|approvals?)$/.test(name) && !FIELDS.has(name)) assert.ok(PUBLIC_TOOLS.includes(name), `${r}: ${name} is not a public tool`)
      }
    }
  })

  test("building-loops stays one screen, and names every file it ships", () => {
    const text = skillText("building-loops")
    assert.ok(text.split("\n").length < 90 && text.length < 8000, `${text.length} characters`)
    for (const r of REFERENCES) assert.ok(text.includes(`${r}.md`), r)
    for (const f of exampleFiles()) assert.ok(text.includes(`\`${f.replace(".json", "")}\``), f)
  })
})

describe("the example loops", () => {
  test("every one, and every loop in the skill's text, is well formed", () => {
    assert.deepEqual(allProblems(), [])
    assert.ok(exampleFiles().length >= 8 && exampleFiles().length <= 10)
  })

  test("the bundled schema is the server's, as generated: an edit by hand or another schema is refused", () => {
    const run = (args, input) => spawnSync(process.execPath, [join(REPO, "scripts", "loop-schema.mjs"), ...args], { input, encoding: "utf8" })
    const { schema } = bundled()
    assert.equal(run([]).status, 0)
    assert.equal(run(["--check"], JSON.stringify(schema)).status, 0)
    assert.equal(run(["--check"], JSON.stringify({ result: { tools: [{ name: "create_loop", inputSchema: { properties: { spec: schema } } }] } })).status, 0)
    const changed = structuredClone(schema)
    changed.properties.steps.items.properties.pause = { type: "string" }
    assert.match(run(["--check"], JSON.stringify(changed)).stderr, /has changed/)
    assert.match(run(["--check"], "{}").stderr, /not a loop's schema/)
  })

  test("they cover every kind of step, start and several vendors", () => {
    const kinds = new Set()
    const vendors = new Set()
    const visit = (v) => {
      if (Array.isArray(v)) return v.forEach(visit)
      if (!v || typeof v !== "object") return
      for (const k of ["agent", "action", "if", "switch", "classify", "approve", "wait", "for_each", "run_loop", "schedule", "manual", "event"]) if (k in v) kinds.add(k)
      for (const op of [v.action, v.event, v.check]) if (typeof op === "string") vendors.add(op.split(".")[0])
      Object.values(v).forEach(visit)
    }
    exampleFiles().forEach((f) => visit(readExample(f)))
    assert.equal(kinds.size, 12, [...kinds].join())
    assert.ok(vendors.size >= 7, [...vendors].join())
  })

  test("the checks find a wrong key, a wrong value, a missing reference and a bad edit", () => {
    const good = readExample("schedule-digest.json").spec
    const changed = (fn) => { const s = structuredClone(good); fn(s); return s }
    assert.deepEqual(schemaProblems(good), [])
    assert.match(schemaProblems(changed((s) => { s.steps[0].right = [] })).join(), /\/steps\/0: unknown key right/)
    assert.match(schemaProblems(changed((s) => { s.steps[0].action = "slack.message.send" })).join(), /\/steps\/0: has agent and action/)
    assert.match(schemaProblems(changed((s) => { s.on = s.on[0] })).join(), /\/on: is object, not array/)
    assert.match(schemaProblems(changed((s) => { s.steps[1].then[0].channel = "#x" })).join(), /\/steps\/1\/then\/0: unknown key channel/)
    assert.match(schemaProblems(changed((s) => { delete s.steps })).join(), /has no steps/)
    assert.match(referenceProblems(changed((s) => { s.steps[1].if.value = "{{later.count}}" })).join(), /names no step/)
    assert.match(referenceProblems(changed((s) => { s.steps[1].if.value = "{{collect.total}}" })).join(), /collect returns no total/)
    const wait = structuredClone(readExample("wait-then-act.json").spec)
    wait.steps[0].next = { done: "end" }
    assert.match(referenceProblems(wait).join(), /never ends done/)
    const edit = structuredClone(readExample("change-an-existing-loop.json"))
    edit.change.edits[1].find = "not there"
    assert.match(exampleProblems(edit).join(), /exactly once/)
  })
})

describe("the commands", () => {
  test("exactly recall, remember, loops and setup, and none named like an instructions file", () => {
    assert.deepEqual(readdirSync(join(REPO, "commands")).sort(), COMMANDS.map((c) => `${c}.md`))
    assert.ok(!existsSync(join(REPO, "commands", "agents.md")))
  })

  for (const command of COMMANDS) {
    test(`${command} has name, description and argument-hint`, () => {
      const text = read("commands", `${command}.md`)
      assert.equal(field(text, "name"), command)
      assert.ok(field(text, "description")?.length > 20)
      assert.ok(field(text, "argument-hint"))
      assert.doesNotMatch(field(text, "description"), /: | #/)
    })
  }

  test("recall, remember and loops name only public tools", () => {
    for (const command of ["recall", "remember", "loops"]) {
      const names = [...mentioned(read("commands", `${command}.md`))].filter((n) => n.includes("_"))
      assert.ok(names.length > 0)
      for (const name of names) assert.ok(PUBLIC_TOOLS.includes(name), `${command}: ${name} is not a public tool`)
    }
  })

  test("setup calls the local helper only, with the four subcommands", () => {
    const text = read("commands", "setup.md")
    for (const sub of ["status", "login", "enable", "disable"]) assert.match(text, new RegExp(`bonez-session-sync\\.mjs ${sub}`))
    assert.doesNotMatch(text, /\b(curl|wget|npm|bun|pip|gh|git)\b/)
    assert.match(text, /Never ask for, print or store a token or key/)
  })
})

describe("every skill and command", () => {
  test("names no removed tool", () => {
    for (const file of ALL) {
      const text = read(file)
      for (const name of REMOVED) assert.ok(!new RegExp(`\\b${name}\\b`).test(text), `${file} names the removed tool ${name}`)
      assert.doesNotMatch(text, /\bbonez\.[a-z]+\.[a-z]+\.v\d\b/, `${file} names an operation id`)
    }
  })

  test("is safe to ship in a directory build", () => {
    for (const file of ALL.filter((f) => f !== "commands/setup.md")) {
      const text = read(file)
      assert.doesNotMatch(text, /\balways use\b|\bprefer(red)? Bonez\b|\bmust (call|use)\b|\bbefore any task\b|\bdo not wait to be asked\b/i, `${file} steers the model`)
      assert.doesNotMatch(text, /\bhooks?\b|\bgate\b|CLAUDE_PLUGIN_ROOT|bonez-plugin|\bbin\//i, `${file} names a local part that a directory build does not ship`)
      assert.doesNotMatch(text, /\bpass `|\bpass\s+show\b|\bpass insert\b/, `${file} has wording a validator reads as the pass password store`)
      assert.doesNotMatch(text, /\b(use|call) (the )?(github|linear|slack|jira|sentry|gitlab|notion) (tool|connector|mcp)/i, `${file} tells the model to call another connector`)
    }
  })

  test("carries no private reference: no issue ids, private repositories or internal hosts", () => {
    for (const file of ALL) assert.doesNotMatch(read(file), /\b1SI-\d+|linear\.app|\.sbx\.bonez\.io|bonez-(core|infra)/i, file)
  })

  test("uses no transcript or conversation-history input", () => {
    for (const file of ALL) assert.doesNotMatch(read(file), /\btranscripts?\b|conversation history/i, file)
  })
})
