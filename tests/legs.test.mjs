// The hooks of the full builds (plugins/claude, plugins/codex, plugins/cursor), run the way each harness runs them.
// Everything about what the builds hold (file sets, versions, manifests, directory rules) is in tests/plugins_build.test.mjs.
//
// Offline and dependency-free (Node's built-in runner).
// Run: node --test tests/legs.test.mjs   (or ./tests/test_legs.sh)
import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (...parts) => readFileSync(join(REPO, ...parts), "utf8")

describe("standalone capture and memory hooks", () => {
  for (const leg of ["plugins/codex", "plugins/cursor"]) {
    for (const file of ["bin/bonez-session-sync.mjs", "bin/vendor/agent-import.bundle.mjs", "bin/bonez-recall-hook.mjs", "bin/bonez-channel-listen.mjs", "bin/lib/system-model.mjs"]) {
      test(leg + " ships " + file, () => assert.equal(read(leg, file), read(file)))
    }
  }

  for (const [leg, dir] of [["claude", "plugins/claude"], ["codex", "plugins/codex"], ["cursor", "plugins/cursor"]]) {
    test(leg + " registered hook returns recall context and ignores unrelated tools", () => {
      const root = join(REPO, dir)
      const hooks = JSON.parse(read(dir, "hooks/hooks.json")).hooks
      const cursor = leg === "cursor"
      const run = (name, tool, prefix = "", suffix = "", prompt, file_path) => {
        const entries = hooks[name]
        const handlers = cursor ? entries : entries.flatMap((e) => e.hooks)
        const cmd = handlers.find((h) => /recall-hook|session-sync.sh recall/.test(h.command || "")).command
        const result = spawnSync("bash", ["-c", cmd], {
          cwd: root, encoding: "utf8",
          env: { ...process.env, PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root },
          input: prefix + JSON.stringify({ hook_event_name: name, tool_name: tool, prompt, tool_input: { command: "PRIVATE", file_path } }) + suffix,
        })
        assert.equal(result.status, 0, result.stderr)
        if (!result.stdout) return ""
        const reply = JSON.parse(result.stdout)
        const context = cursor ? reply.additional_context : reply.hookSpecificOutput.additionalContext
        assert.ok(!context.includes("PRIVATE"))
        return context
      }
      const recallTool = /recall_memories/
      assert.match(run(cursor ? "sessionStart" : "SessionStart"), recallTool)
      if (leg === "codex") assert.match(run("SessionStart", undefined, "\ufeff", "\ufeff"), recallTool)
      if (leg !== "claude") assert.match(run(cursor ? "postToolUse" : "PostToolUse", leg === "codex" ? "apply_patch" : "Read"), /refs/)
      assert.equal(run(cursor ? "postToolUse" : "PostToolUse", "get_system_model_record"), "")
      if (leg === "claude") {
        assert.ok(hooks.SessionStart.every(group => group.hooks.every(hook => hook.type !== "mcp_tool")),
          "Opening an idle host must not perform a System Model read")
      }
      if (leg === "codex") {
        // Codex has no mcp_tool seed any more: the command hook (bonez-recall-hook.mjs) gives the session-start
        // context, over the computer credential, the same as every other SessionStart command on this leg.
        assert.ok(hooks.SessionStart.flatMap(group => group.hooks).every(hook => hook.type !== "mcp_tool"))
      }
      if (leg === "claude") {
        const scratch = mkdtempSync(join(tmpdir(), "bonez-file-hook-"))
        try {
          const readFile = () => run("PostToolUse", "Read", "", "", undefined, join(scratch, "note.txt"))
          assert.equal(readFile(), "")
          for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/api.git"]]) {
            assert.equal(spawnSync("git", args, { cwd: scratch }).status, 0)
          }
          assert.match(readFile(), /acme\/api\/note\.txt/)
          assert.ok(hooks.PostToolUse.filter(group => new RegExp(group.matcher).test("Read"))
            .every(group => group.hooks.every(hook => hook.type !== "mcp_tool")))
        } finally {
          rmSync(scratch, { recursive: true, force: true })
        }
        assert.match(run("UserPromptSubmit", undefined, "", "", "Plan a change to acme/api/src/refund.py"), /recall_memories/)
        assert.equal(run("UserPromptSubmit", undefined, "", "", "Thanks!"), "")
        const tool = "mcp__plugin_bonez_bonez__get_system_model_record"
        assert.ok(hooks.PostToolUse.some(entry => new RegExp(entry.matcher).test(tool)))
        assert.match(run("PostToolUse", tool), /Cite the sources in your answer/)
        // One process per file touch: the recall hook also records the touch, so no separate tool-use hook is wired.
        assert.ok(!JSON.stringify(hooks).includes("tool-use"))
      }
      if (cursor) assert.match(hooks.stop[0].command, /turn-end/)
      else assert.match(hooks.SessionEnd[0].hooks[0].command, /session-end/)
    })
  }
})

describe("the session seed, over each harness's own sign-in", () => {
  test("Claude makes no Bonez call per prompt: the agent recalls once on its own sign-in, with the task, as the SessionStart context asks", () => {
    // Claude Code honours `once` only in skill frontmatter, and `if` only on tool events
    // (code.claude.com/docs/en/hooks, "Common fields"), so an mcp_tool UserPromptSubmit hook runs, and blocks,
    // on every prompt. No hook of any kind calls a Bonez tool.
    const hooks = JSON.parse(read("plugins/claude", "hooks/hooks.json")).hooks
    const all = Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks))
    assert.deepEqual(all.filter((h) => h.type !== "command"), [])
    assert.ok(all.every((h) => !("once" in h)), "`once` is ignored in a plugin's hooks.json")
    const start = hooks.SessionStart.flatMap((g) => g.hooks).find((h) => /recall-hook/.test(h.command)).command
    const out = spawnSync("bash", ["-c", start], {
      cwd: join(REPO, "plugins/claude"), encoding: "utf8", env: { ...process.env, CLAUDE_PLUGIN_ROOT: join(REPO, "plugins/claude") },
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s-1" }),
    })
    // Nothing adds a seed in Claude Code, so the context never points at one (tests/recall_args.test.mjs has the arguments).
    const context = JSON.parse(out.stdout).hookSpecificOutput.additionalContext
    assert.match(context, /call recall_memories with \{[^}]*"message":"<the task in one sentence>"[^}]*\} once, before planning: no Bonez seed is added/)
    assert.doesNotMatch(context, /seed already in context/)
  })

  // Codex: UserPromptSubmit ignores matchers and mcp_tool hooks run synchronously (developers.openai.com/codex/hooks,
  // "Matcher patterns" and "MCP tool hooks"), so a prompt hook would block every prompt. The recall hook's own
  // session-start recall, on the computer credential, is the seed: Codex's own sign-in is not used for one.
  test("Codex has no mcp_tool seed; a bounded command hook gives the session-start and prompt context", () => {
    const hooks = JSON.parse(read("plugins/codex", "hooks/hooks.json")).hooks
    assert.match(hooks.UserPromptSubmit[0].hooks[0].commandWindows, /bonez-recall-hook\.mjs.*codex/)
    assert.deepEqual(Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks)).filter((h) => h.type === "mcp_tool"), [])
    assert.ok(JSON.parse(read("plugins/codex", ".mcp.json")).mcpServers.bonez)
    assert.ok(hooks.SessionStart.flatMap((g) => g.hooks).some((h) => /bonez-recall-hook\.mjs.*codex/.test(h.command)))
    assert.ok(hooks.SessionStart[0].hooks.every((h) => h.type === "command"))
  })

  test("Cursor has no prompt hook; its session-start context and its rule ask the agent to call recall_memories", () => {
    const hooks = JSON.parse(read("plugins/cursor", "hooks/hooks.json")).hooks
    assert.equal(hooks.beforeSubmitPrompt, undefined, "beforeSubmitPrompt's output is only {continue, user_message}: it cannot add context")
    const out = spawnSync("bash", [join(REPO, "plugins/cursor/hooks/session-sync.sh"), "recall"], {
      cwd: join(REPO, "plugins/cursor"), encoding: "utf8", input: JSON.stringify({ hook_event_name: "sessionStart", conversation_id: "c-1" }),
    })
    assert.match(JSON.parse(out.stdout).additional_context, /call recall_memories with \{[^}]*"message":"<the task in one sentence>"[^}]*\} once, before planning: no Bonez seed is added/)
    const rule = read("plugins/cursor", "rules", "bonez.mdc")
    assert.match(rule, /^alwaysApply: true$/m)
    assert.match(rule, /`recall_memories`/)
  })

  test("a capture-only credential never authorizes hook reads", async () => {
    const { createServer } = await import("node:http")
    const { spawn } = await import("node:child_process")
    const { writeFileSync } = await import("node:fs")
    // Reads and writes of Bonez's records: what a hook credential must never reach. The plugin's own client counts
    // (POST /api/plugin/telemetry, sent in the background with any credential) are not reads.
    let requests = 0
    const server = createServer((req, res) => {
      if (!(req.method === "POST" && req.url === "/api/plugin/telemetry")) requests++
      res.end("{}")
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    const scratch = mkdtempSync(join(tmpdir(), "bonez-seed-"))
    try {
      writeFileSync(join(scratch, "config.json"), JSON.stringify({ apiKey: "bnz_test_key" }))
      for (const [leg, cmd, event] of [
        ["codex", ["node", [join(REPO, "plugins/codex/bin/bonez-recall-hook.mjs"), "codex"]], "UserPromptSubmit"],
        ["cursor", ["bash", [join(REPO, "plugins/cursor/hooks/session-sync.sh"), "recall"]], "beforeSubmitPrompt"],
      ]) {
        const out = await new Promise((done) => {
          const child = spawn(cmd[0], cmd[1], { cwd: scratch, env: { ...process.env, HOME: scratch, BONEZ_SESSION_SYNC_DATA: scratch,
            BONEZ_TOKEN: "", BONEZ_API_KEY: "", BONEZ_SYSTEM_MODEL: "", BONEZ_URL: "", BONEZ_GATEWAY_URL: `http://127.0.0.1:${server.address().port}` } })
          let text = ""
          child.stdout.on("data", (c) => (text += c))
          child.on("close", () => done(text))
          child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: "s-1", conversation_id: "s-1", cwd: scratch, prompt: "Fix the refund" }))
        })
        assert.equal(out, "", leg)
      }
      assert.equal(requests, 0)
    } finally {
      server.close()
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
