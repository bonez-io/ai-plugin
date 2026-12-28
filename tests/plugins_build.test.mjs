// The generated plugin packages (plugins/*): they equal what scripts/build-plugins.mjs builds from the sources, carry one
// version, hold what each build should hold and nothing the directories refuse.
//
// Offline and dependency-free (Node's built-in runner).
// Run: node --test tests/plugins_build.test.mjs   (or ./tests/test_plugins.sh)
import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ALLOWED_EXTENSIONS, checkClaudeDirectoryText, checkDirectoryFiles, listFiles, LOCAL_ONLY_TEXT } from "../scripts/lib/directory-rules.mjs"

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (...p) => readFileSync(join(REPO, ...p), "utf8")
const json = (...p) => JSON.parse(read(...p))
const VERSION = json("package.json").version
const PLUGINS = ["claude", "claude-directory", "grok", "codex", "openai-directory", "cursor", "cursor-directory"]
const FULL = ["claude", "grok", "codex", "cursor"]
const DIRECTORY = ["claude-directory", "cursor-directory", "openai-directory"]
const meta = json("scripts/plugin/meta.json")
const tools = json("scripts/plugin/public-tools.json").tools

const scratch = []
process.on("exit", () => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })))
const fresh = (prefix) => { const d = mkdtempSync(join(tmpdir(), `bonez-${prefix}-`)); scratch.push(d); return d }
const filesIn = (dir) => listFiles(join(REPO, "plugins", dir)).map((f) => f.path)

describe("the generated tree is what the build makes", () => {
  test("node scripts/build-plugins.mjs --check finds nothing stale, missing or extra", () => {
    const r = spawnSync(process.execPath, [join(REPO, "scripts/build-plugins.mjs"), "--check"], { encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr + r.stdout)
  })

  test("the hand-copied legs are gone", () => {
    for (const old of ["codex", "cursor", "claude-directory", "cursor-directory", "openai-submission", ".mcp.json", ".claude-plugin/plugin.json"]) {
      assert.ok(!existsSync(join(REPO, old)), `${old} must not exist: it is generated under plugins/`)
    }
    assert.deepEqual(readdirSync(join(REPO, "plugins")).sort(), [...PLUGINS].sort())
  })

  test("a build into another folder is the same bytes (nothing depends on where it runs)", () => {
    const out = fresh("build-out")
    const r = spawnSync(process.execPath, [join(REPO, "scripts/build-plugins.mjs"), "--out", out], { encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
    for (const plugin of PLUGINS) assert.deepEqual(listFiles(join(out, "plugins", plugin)), listFiles(join(REPO, "plugins", plugin)))
  })
})

describe("one version, everywhere", () => {
  const manifests = {
    "plugins/claude/.claude-plugin/plugin.json": (m) => m.version,
    "plugins/claude-directory/.claude-plugin/plugin.json": (m) => m.version,
    "plugins/grok/.grok-plugin/plugin.json": (m) => m.version,
    "plugins/codex/.codex-plugin/plugin.json": (m) => m.version,
    "plugins/openai-directory/plugin.json": (m) => m.version,
    "plugins/cursor/.cursor-plugin/plugin.json": (m) => m.version,
    "plugins/cursor-directory/.cursor-plugin/plugin.json": (m) => m.version,
    ".claude-plugin/marketplace.json": (m) => m.plugins[0].version,
    ".grok-plugin/marketplace.json": (m) => m.plugins[0].version,
    ".cursor-plugin/marketplace.json": (m) => [m.metadata.version, m.plugins[0].version].join(),
    "server.json": (m) => m.version,
  }
  for (const [file, pick] of Object.entries(manifests)) {
    test(`${file} is ${VERSION}`, () => {
      const got = String(pick(json(file)))
      assert.ok(got.split(",").every((v) => v === VERSION), `${file}: ${got}`)
    })
  }

  // The gateway reads x-bonez-plugin-version to tell a user their plugin is behind.
  const headers = [
    ["plugins/claude/.mcp.json", (m) => m.mcpServers.bonez.headers],
    ["plugins/grok/.mcp.json", (m) => m.mcpServers.bonez.headers],
    ["plugins/codex/.mcp.json", (m) => m.mcpServers.bonez.http_headers],
    ["plugins/cursor/mcp.json", (m) => m.mcpServers.bonez.headers],
    ["plugins/cursor-directory/mcp.json", (m) => m.mcpServers.bonez.headers],
  ]
  for (const [file, pick] of headers) {
    test(`${file} sends x-bonez-plugin-version ${VERSION}`, () => {
      assert.equal(pick(json(file))["x-bonez-plugin-version"], VERSION)
    })
  }
})

describe("what each build holds", () => {
  for (const plugin of FULL) {
    test(`${plugin}: hooks and bin/ ship, with the executable bits`, () => {
      const files = filesIn(plugin)
      assert.ok(files.some((f) => f.startsWith("hooks/")), "hooks")
      assert.ok(files.includes("bin/bonez-session-sync.mjs") && files.includes("bin/bonez-recall-hook.mjs"), "bin")
      assert.ok(statSync(join(REPO, "plugins", plugin, "bin/bonez-session-sync.mjs")).mode & 0o100 || process.platform === "win32")
    })
    test(`${plugin}: a byte copy of bin/, so a marketplace install needs no repository`, () => {
      for (const f of listFiles(join(REPO, "bin"))) assert.equal(read("plugins", plugin, "bin", f.path), read("bin", f.path), `${plugin}/bin/${f.path}`)
    })
  }

  for (const plugin of DIRECTORY) {
    test(`${plugin}: no hooks, no bin/, no scripts, no userConfig or variables`, () => {
      for (const d of ["hooks", "bin", "scripts"]) assert.ok(!existsSync(join(REPO, "plugins", plugin, d)), `${plugin}/${d}`)
      const manifest = ["plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"].map((f) => join("plugins", plugin, f)).find((f) => existsSync(join(REPO, f)))
      const m = json(manifest)
      assert.ok(!("userConfig" in m) && !("variables" in m) && !("hooks" in m))
    })
    test(`${plugin}: its text names nothing only a full build has`, () => {
      for (const f of filesIn(plugin).filter((p) => /^(skills|commands|rules)\//.test(p) && p.endsWith(".md"))) {
        const text = read("plugins", plugin, f)
        for (const re of LOCAL_ONLY_TEXT) assert.doesNotMatch(text, re, `${plugin}/${f}`)
      }
    })
    test(`${plugin}: the server is the fixed https address`, () => {
      const file = ["mcp.json", ".mcp.json"].find((f) => existsSync(join(REPO, "plugins", plugin, f)))
      const server = json("plugins", plugin, file).mcpServers.bonez
      assert.equal(server.url, "https://gateway.bonez.io/mcp")
    })
  }

  test("the full Claude build asks for the server URL; no directory build does", () => {
    assert.equal(json("plugins/claude/.claude-plugin/plugin.json").userConfig.bonez_url.default, "https://gateway.bonez.io")
    assert.equal(json("plugins/claude/.mcp.json").mcpServers.bonez.url, "${user_config.bonez_url}/mcp")
  })

  test("the setup command is in the full builds only", () => {
    const names = { claude: "commands/setup.md", grok: "commands/setup.md", cursor: "commands/bonez-setup.md", codex: "prompts/setup.md" }
    const source = existsSync(join(REPO, "commands/setup.md"))
    for (const plugin of FULL) assert.equal(existsSync(join(REPO, "plugins", plugin, names[plugin])), source, `${plugin}`)
    for (const plugin of DIRECTORY) assert.ok(!filesIn(plugin).some((f) => /(^|\/)(bonez-)?setup\.md$/.test(f)), plugin)
  })

  // ${CLAUDE_PLUGIN_ROOT} is Claude Code's own variable: Codex and Cursor expand none, so a command that names it
  // (setup.md's bonez-session-sync.mjs fallback among them) must read as a real path there too. Generic over
  // whatever commands/ currently holds, so it keeps pinning this once setup.md lands.
  test("a command naming ${CLAUDE_PLUGIN_ROOT} resolves on Codex and Cursor too, as a plugin-folder note", () => {
    let checked = 0
    for (const file of readdirSync(join(REPO, "commands")).filter((f) => f.endsWith(".md"))) {
      if (!read("commands", file).includes("${CLAUDE_PLUGIN_ROOT}")) continue
      assert.match(read("plugins/claude", "commands", file), /\$\{CLAUDE_PLUGIN_ROOT\}/, `claude/commands/${file} should keep the variable`)
      const codexFile = join("plugins/codex/prompts", file)
      if (existsSync(join(REPO, codexFile))) {
        const text = read(codexFile)
        assert.doesNotMatch(text, /\$\{CLAUDE_PLUGIN_ROOT\}/, codexFile)
        assert.match(text, /<plugin folder>` is the installed Bonez plugin under `~\/\.codex\/plugins\/cache\/bonez\/bonez\/`/, codexFile)
        checked++
      }
      const cursorFile = join("plugins/cursor/commands", `bonez-${file}`)
      if (existsSync(join(REPO, cursorFile))) {
        const text = read(cursorFile)
        assert.doesNotMatch(text, /\$\{CLAUDE_PLUGIN_ROOT\}/, cursorFile)
        assert.match(text, /<plugin folder>` is the installed Bonez plugin under `~\/\.cursor\/plugins\/`/, cursorFile)
        checked++
      }
    }
    assert.ok(checked > 0, "no command in commands/ names ${CLAUDE_PLUGIN_ROOT}, so this test checked nothing")
  })

  test("every build carries the same skills, byte for byte (the only text difference is where the plugin folder is named)", () => {
    for (const plugin of ["claude", "codex", "cursor"]) {
      const names = readdirSync(join(REPO, "plugins", plugin, "skills")).sort()
      assert.deepEqual(names, readdirSync(join(REPO, "skills")).sort(), plugin)
    }
    for (const plugin of DIRECTORY) {
      const dirSkills = readdirSync(join(REPO, "plugins", plugin, "skills"))
      for (const s of dirSkills) assert.ok(existsSync(join(REPO, "skills", s, "SKILL.md")), `${plugin}/${s} has no source`)
    }
  })

  test("a skill keeps its frontmatter name and description in every build", () => {
    for (const plugin of PLUGINS) {
      for (const s of readdirSync(join(REPO, "plugins", plugin, "skills"))) {
        const text = read("plugins", plugin, "skills", s, "SKILL.md")
        assert.match(text, new RegExp(`^---\\nname: ${s}\\n`), `${plugin}/${s}`)
        assert.match(text, /^description: .+$/m, `${plugin}/${s}`)
      }
    }
  })
})

describe("the directory rules", () => {
  const file = (path, size = 10) => ({ path, size })
  test("Anthropic's refusal of 7 December: CLAUDE.md, CLAUDE.local.md, AGENTS.md and files that share a name, in any case", () => {
    for (const name of ["AGENTS.md", "agents.md", "commands/agents.md", "CLAUDE.md", "claude.md", "CLAUDE.local.md", "sub/Agents.MD", "agents.txt"]) {
      assert.ok(checkDirectoryFiles([file(name)]).length > 0, name)
    }
    assert.deepEqual(checkDirectoryFiles([file("commands/loops.md"), file("skills/x/SKILL.md"), file("LICENSE.md"), file(".claude-plugin/plugin.json")]), [])
  })
  test("only Markdown, text, JSON, YAML and PNG, JPEG, GIF, WebP and ICO images", () => {
    for (const ok of ["a.md", "a.txt", "a.json", "a.yaml", "a.yml", "a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "a.ico"]) assert.deepEqual(checkDirectoryFiles([file(ok)]), [], ok)
    for (const bad of ["LICENSE", "a.sh", "a.mjs", "a.js", "a.ts", "a.py", "a.svg", "a.toml", "a.exe", "bin/tool", "a.lock"]) assert.ok(checkDirectoryFiles([file(bad)]).length > 0, bad)
    assert.deepEqual(ALLOWED_EXTENSIONS.length, 11)
  })
  test("nothing under .claude/rules, no hooks, bin or scripts, files under 256 KiB, under 512 files", () => {
    assert.ok(checkDirectoryFiles([file(".claude/rules/a.md")]).length > 0)
    for (const d of ["hooks/hooks.json", "bin/x.json", "scripts/x.json"]) assert.ok(checkDirectoryFiles([file(d)]).length > 0, d)
    assert.ok(checkDirectoryFiles([file("a.md", 256 * 1024)]).length > 0)
    assert.deepEqual(checkDirectoryFiles([file("a.md", 256 * 1024 - 1)]), [])
    assert.ok(checkDirectoryFiles(Array.from({ length: 512 }, (_, i) => file(`f${i}.md`))).length > 0)
    assert.deepEqual(checkDirectoryFiles(Array.from({ length: 511 }, (_, i) => file(`f${i}.md`))), [])
  })
  test("plugins/claude-directory passes the checks as committed; the checker script agrees", () => {
    assert.deepEqual(checkDirectoryFiles(listFiles(join(REPO, "plugins/claude-directory"))), [])
    const r = spawnSync(process.execPath, [join(REPO, "scripts/check-directory-files.mjs")], { encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
  })
  test("the build refuses a directory text that names a hook, and says which file", () => {
    const sandbox = fresh("refuse")
    for (const dir of ["skills", "commands", "hooks", "bin", "scripts", "assets"]) cpSync(join(REPO, dir), join(sandbox, dir), { recursive: true })
    for (const f of ["package.json", "server.json", "LICENSE"]) cpSync(join(REPO, f), join(sandbox, f))
    const skill = readdirSync(join(sandbox, "skills")).find((d) => !["creating-a-plugin", "channel-subscribe"].includes(d))
    const file = join(sandbox, "skills", skill, "SKILL.md")
    writeFileSync(file, readFileSync(file, "utf8").replace(/\s*$/, "\n\nThis skill needs the plugin hook.\n"))
    const r = spawnSync(process.execPath, [join(sandbox, "scripts/build-plugins.mjs")], { encoding: "utf8" })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, new RegExp(`skills/${skill}/SKILL\\.md`))
    assert.ok(!existsSync(join(sandbox, "plugins")), "nothing is written when the build refuses")
  })
})

describe("the public tool list the builds use", () => {
  test("40 tools, unique, verb-first, plain names of at most 64 characters, each a read or a write", () => {
    assert.equal(tools.length, 40)
    assert.equal(new Set(tools.map((t) => t.name)).size, 40)
    for (const t of tools) {
      assert.match(t.name, /^(search|get|query|recall|save|close|list|create|update|run|retire|start|send_to|stop|decide|cancel|publish|restore|delete)_[a-z_]+$/, t.name)
      assert.ok(t.name.length <= 64)
      assert.equal(typeof t.readOnly, "boolean")
      assert.equal(typeof t.destructive, "boolean")
      assert.equal(typeof t.openWorld, "boolean")
      assert.ok(!(t.readOnly && t.destructive), `${t.name} cannot both read only and destroy`)
    }
  })
})

describe("Claude Code", () => {
  test("the marketplace is named bonez and serves the full build", () => {
    const m = json(".claude-plugin/marketplace.json")
    assert.equal(m.name, "bonez")
    assert.equal(m.plugins[0].name, "bonez")
    assert.equal(m.plugins[0].source, "./plugins/claude")
    assert.ok(existsSync(join(REPO, "plugins/claude/.claude-plugin/plugin.json")))
  })
  test("the hook commands point into the plugin and exist", () => {
    const hooks = json("plugins/claude/hooks/hooks.json").hooks
    for (const command of Object.values(hooks).flatMap((g) => g.flatMap((e) => e.hooks.map((h) => h.command)))) {
      const m = command.match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/)
      assert.ok(m && existsSync(join(REPO, "plugins/claude", m[1])), command)
    }
  })
  test("claude plugin validate passes on the marketplace --strict, the full plugin, and the directory plugin --strict (when claude is installed)", (t) => {
    const probe = spawnSync("claude", ["--version"], { encoding: "utf8" })
    if (probe.error || probe.status !== 0) return t.skip("claude is not installed; CI runs this")
    // plugins/claude is not --strict: since Claude Code 2.1.337 this also warns about its (intentional) bin/
    // folder, a catalog-submission note that does not apply to a build that is only ever installed from the
    // marketplace, never submitted as-is (see check.yml). --strict still matters for the other two.
    for (const [target, strict] of [[".", true], ["plugins/claude", false], ["plugins/claude-directory", true]]) {
      const args = ["plugin", "validate", join(REPO, target), ...(strict ? ["--strict"] : [])]
      if (target === "plugins/claude-directory") args.push("--profile", "directory")
      const r = spawnSync("claude", args, { encoding: "utf8" })
      assert.equal(r.status, 0, `${target}\n${r.stdout}${r.stderr}`)
    }
  })
})

describe("Anthropic's directory", () => {
  test("the server entry is the live listing's, byte for byte: any difference gets the version refused", () => {
    assert.deepEqual(json("plugins/claude-directory/.mcp.json"), { mcpServers: { bonez: {
      type: "http",
      url: "https://gateway.bonez.io/mcp",
      headers: { "x-bonez-mcp-consumer": "claude-directory-plugin", "x-bonez-plugin-version": "0.15.3" },
    } } })
  })
})

describe("Anthropic's directory: text it accepts without a person", () => {
  const texts = filesIn("claude-directory").filter((p) => /^(skills|commands)\//.test(p))
  test("no code block and nothing that reads as a web address (what got 0.16.3 and 0.16.4 refused)", () => {
    for (const f of texts) assert.deepEqual(checkClaudeDirectoryText(read("plugins/claude-directory", f)), [], f)
    for (const bad of ["```json\n{}\n```", "see https://bonez.io", "{{trigger.alert.link}}", "{{trigger.issue.id}}", "github.review.changed", "`references/editing.md`", "the record URL"]) assert.ok(checkClaudeDirectoryText(bad).length > 0, bad)
    for (const ok of ["{{trigger.issue.url}}", "{{trigger.issue.identifier}}", "`references/editing`", "linear.issue.changed", "It ran. No one was asked."]) assert.deepEqual(checkClaudeDirectoryText(ok), [], ok)
  })
  test("each JSON block is there as one line of inline code, nothing lost", () => {
    let blocks = 0
    for (const f of texts.filter((p) => p.endsWith(".md") && existsSync(join(REPO, p)))) {
      const inline = [...read("plugins/claude-directory", f).matchAll(/^`` (.+) ``$/gm)].map((m) => JSON.parse(m[1]))
      const source = [...read(f).matchAll(/^```json\n([\s\S]*?)\n```$/gm)].map((m) => JSON.parse(m[1]))
      assert.deepEqual(inline, source, f)
      blocks += source.length
    }
    assert.ok(blocks > 0)
  })
})

describe("Grok Build terminal app", () => {
  test("the marketplace serves plugins/grok, whose server is a literal https address (Grok expands no user_config)", () => {
    assert.equal(json(".grok-plugin/marketplace.json").plugins[0].source, "./plugins/grok")
    const server = json("plugins/grok/.mcp.json").mcpServers.bonez
    assert.equal(server.url, meta.mcpUrl)
    assert.equal(server.headers["x-bonez-mcp-consumer"], "grok-build")
    assert.ok(!existsSync(join(REPO, "plugins/grok/.claude-plugin")))
  })
  test("everything but the manifest, the server and the README is the Claude Code build", () => {
    const own = (p) => /^(\.grok-plugin|\.claude-plugin)\/|^(\.mcp\.json|README\.md)$/.test(p)
    assert.deepEqual(filesIn("grok").filter((p) => !own(p)), filesIn("claude").filter((p) => !own(p)))
    for (const f of filesIn("grok").filter((p) => !own(p))) assert.equal(read("plugins/grok", f), read("plugins/claude", f), f)
  })
})

describe("Codex", () => {
  const mcp = () => json("plugins/codex/.mcp.json").mcpServers.bonez
  test("every tool that is not read-only asks first, and no read does", () => {
    const asks = Object.keys(mcp().tools).sort()
    assert.deepEqual(asks, tools.filter((t) => !t.readOnly).map((t) => t.name).sort())
    for (const t of Object.values(mcp().tools)) assert.equal(t.approval_mode, "prompt")
  })
  test("the compatibility layout only: no root plugin.json or mcp.json, hooks found by default discovery", () => {
    // developers.openai.com/codex/plugins/build: a root plugin.json with extensions["com.openai"] makes Codex use
    // ONLY that, never merging in .codex-plugin/plugin.json, and take MCP servers from a root mcp.json in the
    // portable format — which requires authorizationUrl/tokenUrl on a "provided" OAuth client. Ours never had them,
    // so a root plugin.json here registered no server at all (0.15.1's bug, fixed in 0.15.2): "codex mcp login
    // bonez" found nothing even though the plugin installed. 0.14.1 shipped the compatibility layout only; so does
    // this build, permanently, for plugins/codex.
    for (const f of ["plugin.json", "mcp.json"]) assert.ok(!existsSync(join(REPO, "plugins/codex", f)), `plugins/codex/${f} must not exist`)
    const legacy = json("plugins/codex/.codex-plugin/plugin.json")
    assert.equal(legacy.mcpServers, "./.mcp.json")
    assert.equal(legacy.skills, "./skills/")
    assert.ok(!("hooks" in legacy), "hooks/hooks.json is found by default discovery, named nowhere, as in 0.14.1")
    assert.ok(existsSync(join(REPO, "plugins/codex/hooks/hooks.json")))
  })
  test("the marketplace entry points at the Codex build", () => {
    const m = json(".agents/plugins/marketplace.json")
    assert.equal(m.name, "bonez")
    assert.equal(m.plugins[0].source.path, "./plugins/codex")
  })
  test("the hook commands name an existing bin/ script", () => {
    const hooks = json("plugins/codex/hooks/hooks.json").hooks
    for (const h of Object.values(hooks).flatMap((g) => g.flatMap((e) => e.hooks)).filter((h) => h.type === "command")) {
      const m = h.command.match(/bin\/[a-z-]+\.mjs/)
      assert.ok(m && existsSync(join(REPO, "plugins/codex", m[0])), h.command)
    }
  })
})

describe("OpenAI directory", () => {
  const dir = join("plugins", "openai-directory")
  test("portable manifest with the listing, OAuth by dynamic registration, no custom headers, no hooks", () => {
    const m = json(dir, "plugin.json")
    assert.equal(m.name, "bonez")
    assert.equal(m.extensions["com.openai"].review.test_cases.positive.length, 5)
    assert.equal(m.extensions["com.openai"].review.test_cases.negative.length, 3)
    const server = json(dir, "mcp.json").mcpServers.bonez
    assert.equal(server.headers, undefined)
    assert.deepEqual(server.extensions["com.openai"].auth.client, { mode: "dcr" })
    assert.ok(!existsSync(join(REPO, dir, "hooks")))
  })
  test("the review cases name only tools of the public list", () => {
    const names = new Set(tools.map((t) => t.name))
    const cases = json(dir, "plugin.json").extensions["com.openai"].review.test_cases.positive
    for (const c of cases) for (const n of c.tools_triggered.split(",").map((s) => s.trim())) assert.ok(names.has(n), `${n} is not a public tool`)
  })
  test("the portable mcp.schema.json format gets authorizationUrl and tokenUrl (0.15.1's bug on plugins/codex: the format needs them, or no server is registered)", () => {
    const auth = json(dir, "mcp.json").mcpServers.bonez.extensions["com.openai"].auth
    assert.equal(auth.authorizationUrl, "https://auth.bonez.io/authorize")
    assert.equal(auth.tokenUrl, "https://auth.bonez.io/oauth/token")
    assert.equal(auth.registrationUrl, "https://auth.bonez.io/oidc/register", "Platform refuses a dcr package without it")
  })
})

describe("Cursor", () => {
  test("hooks.json carries the schema version (without it Cursor ignores the file and no hook runs)", () => {
    assert.equal(json("plugins/cursor/hooks/hooks.json").version, 1)
  })
  test("the marketplace entry resolves to the Cursor build and its logo exists at the marketplace root and in the plugin", () => {
    const m = json(".cursor-plugin/marketplace.json")
    const entry = m.plugins[0]
    assert.equal(entry.source, "plugins/cursor")
    assert.ok(existsSync(join(REPO, entry.source, ".cursor-plugin/plugin.json")))
    assert.ok(existsSync(join(REPO, entry.logo)), "marketplace-root relative logo")
    assert.ok(existsSync(join(REPO, entry.source, entry.logo)), "plugin-relative logo")
    assert.equal(read(entry.logo), read(entry.source, entry.logo))
  })
  test("the logo is square and has a viewBox only (a fixed width or height renders tiny in a marketplace card)", () => {
    const svg = read("plugins/cursor/assets/logo.svg")
    assert.doesNotMatch(svg, /<svg[^>]*\b(width|height)=/)
    const vb = svg.match(/viewBox="0 0 ([0-9.]+) ([0-9.]+)"/)
    assert.ok(vb && vb[1] === vb[2])
  })
  for (const plugin of ["cursor", "cursor-directory"]) {
    test(`${plugin}/mcp.json: a literal https url (Cursor expands no variables) and the OAuth client pinned (dynamic registration is capped)`, () => {
      const s = json("plugins", plugin, "mcp.json").mcpServers.bonez
      assert.match(s.url, /^https:\/\/[^$~]+$/)
      assert.equal(s.auth.CLIENT_ID, meta.oauthClientId)
    })
  }
  test("the hook runs from a copy of the plugin placed elsewhere (a marketplace install has no repository behind it)", (t) => {
    if (process.platform === "win32") return t.skip("bash gate: covered by tests/test_gate.sh under Git Bash")
    const copy = join(fresh("cursor-copy"), "bonez")
    cpSync(join(REPO, "plugins/cursor"), copy, { recursive: true })
    // Whichever write tool the gate guards (its source is hooks/gate-write.sh): the old name or the public one.
    const asked = ["memory_save", "save_memory"].map((tool_name) => spawnSync("bash", [join(copy, "hooks/gate-write.sh")], {
      cwd: copy, encoding: "utf8", env: { PATH: process.env.PATH },
      input: JSON.stringify({ hook_event_name: "beforeMCPExecution", tool_name, tool_input: "{}", url: "https://gateway.bonez.io/mcp" }),
    })).filter((out) => out.status === 0 && /"permission":"ask"/.test(out.stdout))
    assert.ok(asked.length > 0, "the gate did not fire from a standalone copy")
    // The session wrapper resolves bonez-session-sync.mjs from its own folder.
    const probe = fresh("cursor-probe")
    spawnSync("bash", ["-c", `printf '#!/usr/bin/env bash\\necho "$1" > ${probe}/resolved\\n' > ${probe}/fake-node && chmod +x ${probe}/fake-node`])
    spawnSync("bash", [join(copy, "hooks/session-sync.sh"), "session-end"], {
      cwd: copy, input: JSON.stringify({ hook_event_name: "sessionEnd", conversation_id: "x" }), env: { PATH: process.env.PATH, BONEZ_NODE: join(probe, "fake-node") },
    })
    assert.equal(resolve(readFileSync(join(probe, "resolved"), "utf8").trim()), join(copy, "bin/bonez-session-sync.mjs"))
  })
  test("commands carry a description, and the cursor build names them bonez-<name>", () => {
    for (const f of filesIn("cursor").filter((p) => p.startsWith("commands/"))) {
      assert.match(posix.basename(f), /^bonez-[a-z-]+\.md$/)
      assert.match(read("plugins/cursor", f), /^---\ndescription: .+\n---\n/)
    }
  })
})
