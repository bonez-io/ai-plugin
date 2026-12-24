// The skills and commands: the five skills and four commands, written for the public tools.
//
// Each skill description leads with when to use it and stays short and YAML-safe. Nothing names a removed tool,
// and the wording is safe to ship in a directory build: no instruction to prefer Bonez, no mention of hooks, no
// call to another connector, no wording a validator can read as a password-store command.
//
// Offline and dependency-free (Node's built-in runner).
// Run: node --test tests/skills.test.mjs   (or ./tests/test_skills.sh)
import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (...parts) => readFileSync(join(REPO, ...parts), "utf8")

const PUBLIC_TOOLS = [
  "search_system_model", "get_system_model_record", "query_system_model", "get_system_model_schema",
  "recall_memories", "save_memory", "close_memory",
  "list_loops", "get_loop", "get_loop_run", "get_loop_catalog", "save_loop_gap", "create_loop", "update_loop", "run_loop", "cancel_loop_run", "retire_loop",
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
  "suggesting-loops": ["list_loops", "list_agents", "create_loop", "create_agent", "run_loop", "list_approvals", "decide_approval"],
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
  "reviewing-with-team-rules": [/review a pull request/i],
}
const COMMANDS = ["loops", "recall", "remember", "setup"]

const frontmatter = (text) => text.split("\n---\n")[0]
const field = (text, name) => frontmatter(text).match(new RegExp(`^${name}: (.+)$`, "m"))?.[1]
const skillText = (name) => read("skills", name, "SKILL.md")
const walk = (dir) => readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))
const ALL = [...walk("skills"), ...walk("commands")]
// A tool name as written in prose: in backticks, or inside a JSON block.
const mentioned = (text) => new Set([...text.matchAll(/`([a-z][a-z0-9_]+)`/g)].map((m) => m[1]))

describe("the skill set", () => {
  test("exactly the five skills, each one a SKILL.md and nothing else", () => {
    assert.deepEqual(readdirSync(join(REPO, "skills")).sort(), Object.keys(SKILLS).sort())
    assert.deepEqual(walk("skills").sort(), Object.keys(SKILLS).map((s) => `skills/${s}/SKILL.md`).sort())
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
          if (/^(get|list|search|query|recall|save|close|create|update|run|retire|decide|start|send|stop)_/.test(name)) assert.ok(PUBLIC_TOOLS.includes(name), `${name} is not a public tool`)
        }
      })
    })
  }

  test("every public tool is covered by some skill, except the ones about sessions and saved skills", () => {
    const all = Object.keys(SKILLS).map(skillText).join("\n")
    const outside = new Set(["list_bonez_sessions", "get_bonez_session", "start_bonez_session", "send_to_bonez_session", "stop_bonez_session", "list_skills", "get_skill", "save_skill", "get_loop", "update_loop", "retire_loop", "get_agent", "update_agent", "get_loop_run", "cancel_loop_run"])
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

  test("suggesting-loops names the agent fields create_agent and update_agent take", () => {
    const text = skillText("suggesting-loops")
    for (const f of ["handle", "display_name", "description", "persona", "skills[]", "plugins[]", "rig", "avatar", "expected_version"]) assert.ok(text.includes(`\`${f}\``), f)
  })

  test("no skill asks get_system_model_record for `history`", () => {
    for (const skill of Object.keys(SKILLS)) assert.doesNotMatch(skillText(skill), /"history"\s*:|`history`/)
    assert.match(skillText("finding-prior-art-and-owners"), /`include_revisions`/)
  })

  test("suggesting-loops creates nothing without an explicit yes to the spec, and leaves approvals to the person", () => {
    const text = skillText("suggesting-loops")
    assert.match(text, /Nothing is created on silence/)
    assert.match(text, /never decide on their behalf/)
    assert.match(text, /Once per idea per session/)
    assert.match(text, /`paused`/)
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
