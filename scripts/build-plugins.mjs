#!/usr/bin/env node
// Generates every plugin package from the one source tree. Nothing under plugins/ is edited by hand.
//
//   node scripts/build-plugins.mjs            write plugins/, the four marketplaces and the version in server.json
//   node scripts/build-plugins.mjs --check    build in memory and fail on any difference from what is committed
//
// Source (edit these): bin/, skills/, commands/, hooks/ (the Claude Code hook config), assets/, LICENSE,
// package.json (the one version), scripts/plugin/ (identity, per-harness templates, the OpenAI listing).
//
// Output:
//   plugins/claude             full build (hooks, bin/, a server URL option)
//   plugins/grok               the same build for the Grok Build terminal app, with a fixed server URL
//   plugins/claude-directory   what Anthropic's directory reads: no hooks, no bin/, text, JSON, YAML and images only
//   plugins/codex              full build for Codex
//   plugins/openai-directory   the OpenAI directory upload (zip it as bonez/): no hooks, OAuth, no custom headers
//   plugins/cursor             full build for the Grok Build desktop app (formerly Cursor)
//   plugins/cursor-directory   the Grok Build and Grok Bot marketplace copy: no hooks
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ALLOWED_EXTENSIONS, LOCAL_ONLY_TEXT, checkClaudeDirectoryText, checkDirectoryFiles } from "./lib/directory-rules.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const src = (...p) => path.join(ROOT, ...p)
const readText = (...p) => fs.readFileSync(src(...p), "utf8")
const readJson = (...p) => JSON.parse(readText(...p))

const pkg = readJson("package.json")
const VERSION = pkg.version
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(VERSION ?? "")) throw new Error(`package.json has no semantic version: ${VERSION}`)
const meta = readJson("scripts/plugin/meta.json")
const publicTools = readJson("scripts/plugin/public-tools.json").tools

const TEXT_EXT = new Set([".md", ".mdc", ".txt", ".json", ".yaml", ".yml", ".toml", ".sh", ".svg", ".mjs", ".js", ".ts"])
const isText = (file) => TEXT_EXT.has(path.extname(file).toLowerCase()) || path.basename(file) === "LICENSE"

// ---------------------------------------------------------------------------------------------------------------
// A package is a Map of POSIX path -> { data, mode }.
class Tree {
  files = new Map()
  put(p, data, mode = 0o644) {
    if (this.files.has(p)) throw new Error(`${p} written twice`)
    this.files.set(p, { data: typeof data === "string" ? Buffer.from(data) : data, mode })
  }
  json(p, value) { this.put(p, JSON.stringify(value, null, 2) + "\n") }
  list() { return [...this.files].map(([p, f]) => ({ path: p, size: f.data.length })) }
}

// Every file under a source folder: [{ rel, data, mode }], sorted.
function sourceFiles(dir) {
  const out = []
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(abs, e.name), r)
      else out.push({ rel: r, data: fs.readFileSync(path.join(abs, e.name)), mode: fs.statSync(path.join(abs, e.name)).mode & 0o111 ? 0o755 : 0o644 })
    }
  }
  if (fs.existsSync(src(dir))) walk(src(dir), "")
  return out
}

function splitFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) return { fm: [], body: text }
  const fm = m[1].split("\n").map((line) => {
    const i = line.indexOf(":")
    return [line.slice(0, i).trim(), line.slice(i + 1).trim()]
  })
  return { fm, body: m[2] }
}
const joinFrontmatter = (fm, body) => `---\n${fm.map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n${body}`

// ---------------------------------------------------------------------------------------------------------------
// Which source skills and commands only a full build carries (they need bin/ tools, code templates, a server choice).
const FULL_ONLY_SKILLS = new Set(["creating-a-plugin", "channel-subscribe"])
const FULL_ONLY_COMMANDS = new Set(["setup.md", "new-plugin.md", "connect.md", "capture.md"])
// Commands about Claude Code's own plugin option for the server URL and its /mcp screen.
const CLAUDE_ONLY_COMMANDS = new Set(["connect.md"])
// agents.md shares its name with AGENTS.md, which Anthropic's directory refused on 7 December.
const DIRECTORY_EXCLUDED_COMMANDS = new Set(["agents.md"])

// [file, source text, replacement]. Rewrites that make a skill read right in an app with no hooks or bin/ tools.
// A rewrite whose file is gone is skipped (a skill was replaced); one whose file exists but whose text drifted fails
// the build, and so does any directory text that still names something only a full build has.
// None of the current skills name a hook, a gate, a local tool or ${CLAUDE_PLUGIN_ROOT}, so none needs rewriting
// for a directory build today. Add an entry here (file, source text, replacement) the day one does.
const DIRECTORY_REWRITES = []

const problems = []
const sourceExists = (rel) => fs.existsSync(src(rel))

function directoryText(rel, text) {
  DIRECTORY_REWRITES.forEach(([file, from, to], i) => {
    if (file !== rel || !sourceExists(file)) return
    if (!text.includes(from)) { problems.push(`directory rewrite #${i} no longer matches in ${file}: ${JSON.stringify(from)}`); return }
    text = text.replace(from, () => to)
  })
  for (const re of LOCAL_ONLY_TEXT) if (re.test(text)) problems.push(`${rel} still matches ${re}: reword it, or keep that file out of the directory builds`)
  return text
}

// Anthropic's directory refuses any text change while a file holds a code block or what reads as a web address
// (checkClaudeDirectoryText). A JSON block becomes one line of inline code, a file name loses its .md (a domain ending),
// URL is said as link, and one example is left out for its event name, github.review.changed.
const CLAUDE_DIRECTORY_OMITTED = new Set(["skills/building-loops/examples/wait-then-act.json"])
const CLAUDE_DIRECTORY_REWRITES = [
  ["skills/building-loops/examples/event-to-message.json", "\\n{{trigger.alert.link}}", ""],
  ["skills/building-loops/SKILL.md", "`wait-then-act`, ", ""],
  ["skills/building-loops/SKILL.md", "Beside this file, in `references/`:", "Beside this file, in `references/`, as Markdown files:"],
  ["skills/building-loops/references/older-servers.md", "in `SKILL.md` holds", "in the skill's main page holds"],
]

const oneLine = (v) => Array.isArray(v) ? `[${v.map(oneLine).join(", ")}]`
  : v && typeof v === "object" ? `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${oneLine(x)}`).join(", ")}}`
  : JSON.stringify(v)

function claudeDirectoryText(rel, text) {
  for (const [file, from, to] of CLAUDE_DIRECTORY_REWRITES) {
    if (file !== rel) continue
    if (!text.includes(from)) problems.push(`Claude directory rewrite no longer matches in ${file}: ${JSON.stringify(from)}`)
    text = text.replace(from, () => to)
  }
  text = text.replace(/`((?:references\/)?[\w-]+)\.md`/g, "`$1`").replace(/\bURL(s?)\b/g, "link$1")
  text = text.replace(/^```json\n([\s\S]*?)\n```$/gm, (_, json) => `\`\` ${oneLine(JSON.parse(json))} \`\``)
  problems.push(...checkClaudeDirectoryText(text).map((p) => `plugins/claude-directory/${rel}: ${p}`))
  return text
}

// How a source text reads on a harness. Claude Code is the source's own dialect.
const PLUGIN_FOLDER_NOTE = {
  cursor: "`<plugin folder>` is the installed Bonez plugin under `~/.cursor/plugins/` (`%USERPROFILE%\\.cursor\\plugins\\` on Windows). If there are several copies, use the most recently modified one.",
  codex: "`<plugin folder>` is the installed Bonez plugin under `~/.codex/plugins/cache/bonez/bonez/` (`%USERPROFILE%\\.codex\\plugins\\cache\\bonez\\bonez\\` on Windows). If there are several versions, use the newest.",
}
function forHarness(harness, text) {
  if (harness === "claude" || !text.includes("${CLAUDE_PLUGIN_ROOT}")) return text
  return `${text.replaceAll("${CLAUDE_PLUGIN_ROOT}", "<plugin folder>").replace(/\s*$/, "")}\n\n${PLUGIN_FOLDER_NOTE[harness]}\n`
}

function renderCommand(harness, file, text) {
  const name = file.replace(/\.md$/, "")
  if (harness === "claude") return { path: `commands/${file}`, text }
  const { fm, body } = splitFrontmatter(text)
  const keep = fm.filter(([k]) => k === "description" || (harness === "codex" && k === "argument-hint"))
  let out = body.replace(new RegExp(`^\\s*# /bonez:${name}\\n+`), "")
  if (harness === "cursor") {
    out = out.replaceAll("$ARGUMENTS", "the text the user typed after the command").replace(/\/bonez:([a-z-]+)/g, "/bonez-$1")
    return { path: `commands/bonez-${file}`, text: forHarness("cursor", joinFrontmatter(keep.filter(([k]) => k === "description"), `\n${out}`)) }
  }
  out = out.replace(/\/bonez:([a-z-]+)/g, "/prompts:$1")
  return { path: `prompts/${file}`, text: forHarness("codex", joinFrontmatter(keep, `\n# /prompts:${name}\n\n${out}`)) }
}

// The skills of a build: [{ path, data, mode }] under skills/.
function skillsFor(harness, { directory }) {
  const out = []
  for (const f of sourceFiles("skills")) {
    const skill = f.rel.split("/")[0]
    if (directory && FULL_ONLY_SKILLS.has(skill)) continue
    const rel = `skills/${f.rel}`
    if (directory && harness === "claude" && CLAUDE_DIRECTORY_OMITTED.has(rel)) continue
    if (isText(f.rel)) {
      let text = f.data.toString("utf8")
      if (directory) text = directoryText(rel, text)
      if (directory && harness === "claude") text = claudeDirectoryText(rel, text)
      text = forHarness(harness, text)
      out.push({ path: rel, data: text, mode: f.mode })
    } else out.push({ path: rel, data: f.data, mode: f.mode })
  }
  return out
}

function commandsFor(harness, { directory }) {
  const out = []
  for (const f of sourceFiles("commands")) {
    if (directory && (FULL_ONLY_COMMANDS.has(f.rel) || DIRECTORY_EXCLUDED_COMMANDS.has(f.rel))) continue
    if (harness !== "claude" && CLAUDE_ONLY_COMMANDS.has(f.rel)) continue
    let text = f.data.toString("utf8")
    if (directory) text = directoryText(`commands/${f.rel}`, text)
    if (directory && harness === "claude") text = claudeDirectoryText(`commands/${f.rel}`, text)
    const r = renderCommand(harness, f.rel, text)
    out.push({ path: r.path, data: r.text, mode: 0o644 })
  }
  return out
}

function addAll(tree, entries) { for (const e of entries) tree.put(e.path, e.data, e.mode) }
function copySource(tree, dir, prefix = dir) { for (const f of sourceFiles(dir)) tree.put(`${prefix}/${f.rel}`, f.data, f.mode) }
const template = (...p) => fs.readFileSync(src("scripts", "plugin", ...p))

const identity = () => ({
  name: meta.name,
  description: meta.description,
  version: VERSION,
  author: meta.author,
  homepage: meta.homepage,
})

const writeTools = publicTools.filter((t) => !t.readOnly).map((t) => t.name)

// ---------------------------------------------------------------------------------------------------------------
function buildClaude() {
  const t = new Tree()
  t.json(".claude-plugin/plugin.json", {
    ...identity(),
    privacyPolicyUrl: meta.privacyPolicyUrl,
    repository: meta.repository,
    license: meta.license,
    keywords: meta.keywords,
    userConfig: {
      bonez_url: {
        type: "string",
        title: "Bonez server URL",
        description: "Your Bonez server, e.g. https://bonez.example.com (no trailing slash, no /mcp)",
        default: meta.gateway,
        required: true,
      },
    },
  })
  t.json(".mcp.json", { mcpServers: { bonez: { type: "http", url: "${user_config.bonez_url}/mcp", headers: { "x-bonez-mcp-consumer": "claude-code-plugin", "x-bonez-plugin-version": VERSION } } } })
  addAll(t, skillsFor("claude", { directory: false }))
  addAll(t, commandsFor("claude", { directory: false }))
  copySource(t, "hooks")
  copySource(t, "bin")
  t.put("README.md", fullReadme("Claude Code", "claude plugin install bonez --marketplace https://github.com/bonez-io/ai-plugin#stable"))
  t.put("LICENSE", fs.readFileSync(src("LICENSE")))
  return t
}

// Grok's terminal app reads the Claude Code format, but it leaves ${user_config.*} as it is, so plugins/claude reaches no
// server there. A server of one's own is added with `grok mcp add bonez`, which wins over the plugin's entry.
function buildGrok() {
  const t = new Tree()
  t.json(".grok-plugin/plugin.json", { ...identity(), repository: meta.repository, license: meta.license, keywords: meta.keywords })
  t.json(".mcp.json", { mcpServers: { bonez: { type: "http", url: meta.mcpUrl, headers: { "x-bonez-mcp-consumer": "grok-build", "x-bonez-plugin-version": VERSION } } } })
  addAll(t, skillsFor("claude", { directory: false }))
  addAll(t, commandsFor("claude", { directory: false }))
  copySource(t, "hooks")
  copySource(t, "bin")
  t.put("README.md", fullReadme("the Grok Build terminal app", "grok plugin marketplace add bonez-io/ai-plugin --git-ref stable && grok plugin install bonez@ai-plugin --trust"))
  t.put("LICENSE", fs.readFileSync(src("LICENSE")))
  return t
}

function buildClaudeDirectory() {
  const t = new Tree()
  t.json(".claude-plugin/plugin.json", {
    ...identity(),
    privacyPolicyUrl: meta.privacyPolicyUrl,
    repository: meta.repository,
    license: meta.license,
    keywords: meta.keywords,
    documentationUrl: meta.documentationUrl,
    supportUrl: meta.supportUrl,
  })
  // Frozen as it is in the live listing: the directory refuses a version whose server entry differs from it in any way, a
  // new version number in this header included (0.15.4 and 0.16.0 were refused for that alone).
  t.json(".mcp.json", { mcpServers: { bonez: { type: "http", url: "https://gateway.bonez.io/mcp", headers: { "x-bonez-mcp-consumer": "claude-directory-plugin", "x-bonez-plugin-version": "0.15.3" } } } })
  addAll(t, skillsFor("claude", { directory: true }))
  addAll(t, commandsFor("claude", { directory: true }))
  t.put("README.md", directoryReadme("Claude", "Claude uses Bonez", "The first time Claude uses Bonez it opens a sign-in page: use your Bonez account.", "the app's own permission prompt applies"))
  t.put("LICENSE.md", fs.readFileSync(src("LICENSE")))
  // The directory reads the listing icon from .claude-plugin/icon.png; plugin.json has no icon field.
  t.put(".claude-plugin/icon.png", fs.readFileSync(src("assets/bonez-icon-512.png")))
  return t
}

function codexInterface(category) {
  return {
    displayName: meta.displayName,
    shortDescription: meta.shortDescription,
    developerName: meta.author.name,
    category,
    websiteURL: meta.homepage,
  }
}

function buildCodex() {
  const t = new Tree()
  const shared = { name: meta.name, version: VERSION, description: meta.description, author: meta.author, homepage: meta.homepage, repository: meta.repository, license: meta.license, keywords: meta.keywords }
  // The compatibility layout only (as 0.14.1 shipped), never the portable root plugin.json. developers.openai.com/
  // codex/plugins/build: when a root plugin.json has an extensions["com.openai"] object, Codex reads ONLY that —
  // it does not merge .codex-plugin/plugin.json in — and takes MCP servers from a root mcp.json in the portable
  // format, which requires authorizationUrl and tokenUrl for a "provided" OAuth client. Ours has neither (only
  // plugins/openai-directory, built for that format, does), so a root plugin.json here registers no server at
  // all: Codex installs the plugin but "codex mcp login bonez" finds nothing (0.15.1, fixed here). hooks/hooks.json
  // is found by Codex's own default discovery, the same as 0.14.1, which named no "hooks" key either.
  t.json(".codex-plugin/plugin.json", { ...shared, skills: "./skills/", mcpServers: "./.mcp.json", interface: codexInterface("Productivity") })
  // The Codex-native server entry: the pinned CLI client, the callback, the headers and a prompt before every write.
  t.json(".mcp.json", {
    mcpServers: {
      bonez: {
        type: "streamable-http",
        url: meta.mcpUrl,
        http_headers: { "x-bonez-mcp-consumer": "codex-plugin", "x-bonez-plugin-version": VERSION },
        scopes: meta.scopes,
        oauth: { client_id: meta.oauthClientId, callback_port: 8787, callback_url: "http://localhost:8787/callback" },
        tools: Object.fromEntries(writeTools.map((n) => [n, { approval_mode: "prompt" }])),
      },
    },
  })
  addAll(t, skillsFor("codex", { directory: false }))
  addAll(t, commandsFor("codex", { directory: false }))
  t.put("hooks/hooks.json", template("codex", "hooks.json"))
  t.put("config.toml", template("codex", "config.toml"))
  copySource(t, "bin")
  t.put("assets/icon.png", fs.readFileSync(src("assets/bonez-icon-512.png")))
  t.put("README.md", fullReadme("Codex", "codex plugin marketplace add bonez-io/ai-plugin --ref stable && codex plugin add bonez@bonez"))
  t.put("LICENSE", fs.readFileSync(src("LICENSE")))
  return t
}

function buildOpenAiDirectory() {
  const t = new Tree()
  const listing = readJson("scripts/plugin/openai/metadata.json")
  t.json("plugin.json", {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: meta.name,
    version: VERSION,
    description: listing.interface.longDescription,
    author: meta.author,
    homepage: meta.homepage,
    repository: meta.repository,
    license: meta.license,
    keywords: meta.keywords,
    extensions: { "com.openai": listing },
  })
  // Platform rejects custom MCP headers, so this one sends none. DCR is explicit: leaving it implicit makes Platform
  // send a client-id-metadata client, which the Bonez sign-in does not accept. Platform refuses a dcr package without
  // registrationUrl. The portable mcp.schema.json format
  // (developers.openai.com/codex/plugins/build) requires authorizationUrl and tokenUrl on the OAuth client; without
  // them Codex registers no server at all (the bug fixed in plugins/codex, which does not use this format). Bonez's
  // own Auth0 tenant publishes them at /.well-known/openid-configuration.
  t.json("mcp.json", {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: {
      bonez: {
        type: "streamable-http",
        url: meta.mcpUrl,
        extensions: { "com.openai": { auth: { type: "oauth", client: { mode: "dcr" }, authorizationUrl: meta.oauthAuthorizationUrl, tokenUrl: meta.oauthTokenUrl, registrationUrl: meta.oauthRegistrationUrl, baseScopes: meta.scopes } } },
      },
    },
  })
  addAll(t, skillsFor("codex", { directory: true }))
  t.put("assets/icon.png", fs.readFileSync(src("assets/bonez-icon-512.png")))
  t.put("LICENSE", fs.readFileSync(src("LICENSE")))
  const i = listing.interface
  t.put("README.md", `# Bonez\n\n${i.longDescription}\n\nSign in with your Bonez account when prompted. Your organization's administrator must connect and index the sources you want to use.\n\nThis package holds skills and one remote MCP server. Session saving and automatic recall hooks are not part of it; they are in the full plugin on GitHub.\n\n- Website and source: ${i.websiteURL}\n- Support: ${i.supportURL}\n- Privacy: ${i.privacyPolicyURL}\n- Terms: ${i.termsOfServiceURL}\n`)
  return t
}

function cursorManifest() {
  return {
    name: meta.name,
    displayName: meta.displayName,
    version: VERSION,
    description: meta.description,
    author: meta.author,
    homepage: meta.homepage,
    repository: meta.repository,
    license: meta.license,
    logo: "assets/logo.svg",
    keywords: meta.keywords,
  }
}
const cursorMcp = (consumer) => ({
  mcpServers: {
    bonez: {
      url: meta.mcpUrl,
      headers: { "x-bonez-mcp-consumer": consumer, "x-bonez-plugin-version": VERSION },
      auth: { CLIENT_ID: meta.oauthClientId, scopes: meta.scopes },
    },
  },
})

function buildCursor() {
  const t = new Tree()
  t.json(".cursor-plugin/plugin.json", cursorManifest())
  t.json("mcp.json", cursorMcp("cursor-plugin"))
  addAll(t, skillsFor("cursor", { directory: false }))
  addAll(t, commandsFor("cursor", { directory: false }))
  t.put("rules/bonez.mdc", template("cursor", "bonez.mdc"))
  const hasGate = sourceExists("hooks/gate-write.sh")
  const hooks = JSON.parse(template("cursor", "hooks.json").toString("utf8"))
  if (!hasGate) delete hooks.hooks.beforeMCPExecution
  else t.put("hooks/gate-write.sh", fs.readFileSync(src("hooks/gate-write.sh")), 0o755)
  t.json("hooks/hooks.json", hooks)
  t.put("hooks/session-sync.sh", template("cursor", "session-sync.sh"), 0o755)
  copySource(t, "bin")
  t.put("assets/logo.svg", fs.readFileSync(src("assets/logo.svg")))
  t.put("README.md", fullReadme("the Grok Build desktop app (formerly Cursor)", "copy plugins/cursor to ~/.cursor/plugins/local/bonez and reload the window"))
  t.put("LICENSE", fs.readFileSync(src("LICENSE")))
  return t
}

function buildCursorDirectory() {
  const t = new Tree()
  t.json(".cursor-plugin/plugin.json", cursorManifest())
  // Bonez's own cloud and its sign-in client: the Marketplace copy cannot ask a gateway (Cursor expands no variables).
  t.json("mcp.json", cursorMcp("cursor-directory-plugin"))
  addAll(t, skillsFor("cursor", { directory: true }))
  addAll(t, commandsFor("cursor", { directory: true }))
  t.put("assets/logo.svg", fs.readFileSync(src("assets/logo.svg")))
  t.put("LICENSE", fs.readFileSync(src("LICENSE")))
  t.put("README.md", directoryReadme("Grok Build", "Grok Build uses Bonez", "Reload the window, then open **Customize > MCPs > bonez > Authenticate** and use your Bonez account.", "Grok Build's own tool-approval prompt applies"))
  return t
}

// ---------------------------------------------------------------------------------------------------------------
function fullReadme(harness, install) {
  return `# Bonez for ${harness}

Bonez keeps your organization's System Model: its connected model of code, tickets, people, services, agents and what they learned. This is the full plugin build: the Bonez MCP server, skills, commands, and hooks for recall and session saving.

Install: \`${install}\`

Sign in once in the browser; session saving is offered right after. Everything else (your own server, API keys, other tools, the build) is in the repository: ${meta.repository}

This folder is generated from the repository's sources. Do not edit it by hand.
`
}

function directoryReadme(app, subject, signIn, writeNote) {
  return `# Bonez${app === "Grok Build" ? " for Grok Build" : ""}

The System Model is your organization's connected model of its code, tickets, people, services, agents and what they learned. Bonez keeps it, and this plugin connects ${app} to it.

## What it adds

- **Search**: one query across code, docs, tickets, PRs, conversations and people, with the records behind each answer.
- **Prior art and owners**: who owns a piece of code, why it was built, whether it was done before, and what depends on it.
- **Memories and rules**: durable facts your team saved, such as conventions and decisions, recalled for the work in front of you. Saving one is a write, so ${writeNote}.
- **Loops**: recurring work your team runs through Bonez, listed and managed from the conversation.

## Sign in

${signIn} The plugin stores no key and runs no local code. It only talks to the Bonez server at ${meta.mcpUrl}, sending a header with the plugin name and version.

## Try it

- "Search Bonez for how we handle webhook retries."
- "Who owns the billing service, and why was it built?"
- "Which team rules apply to this pull request? Review it against them."

## Links

- Bonez: ${meta.homepage}
- Documentation: ${meta.documentationUrl}
- Source: ${meta.repository}
- Privacy policy: ${meta.privacyPolicyUrl}
- Support: ${meta.supportUrl} or support@bonez.io

Customers who run their own Bonez server install from their server's install page instead of this plugin.
`
}

// ---------------------------------------------------------------------------------------------------------------
const BUILDS = {
  claude: buildClaude,
  "claude-directory": buildClaudeDirectory,
  grok: buildGrok,
  codex: buildCodex,
  "openai-directory": buildOpenAiDirectory,
  cursor: buildCursor,
  "cursor-directory": buildCursorDirectory,
}

function marketplaces() {
  const entry = { description: meta.description, version: VERSION, author: meta.author, homepage: meta.homepage, repository: meta.repository, license: meta.license, category: meta.category, keywords: meta.keywords }
  return {
    ".claude-plugin/marketplace.json": {
      name: "bonez",
      owner: meta.author,
      description: meta.marketplaceDescription,
      plugins: [{ name: "bonez", displayName: meta.displayName, source: "./plugins/claude", ...entry }],
    },
    ".grok-plugin/marketplace.json": {
      name: "bonez",
      owner: meta.author,
      description: meta.marketplaceDescription,
      plugins: [{ name: "bonez", source: "./plugins/grok", ...entry }],
    },
    ".agents/plugins/marketplace.json": {
      name: "bonez",
      interface: { displayName: meta.displayName },
      plugins: [{ name: "bonez", source: { source: "local", path: "./plugins/codex" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }],
    },
    ".cursor-plugin/marketplace.json": {
      name: "bonez",
      owner: meta.author,
      metadata: { description: meta.marketplaceDescription, version: VERSION },
      plugins: [{ name: "bonez", source: "plugins/cursor", version: VERSION, logo: "assets/logo.svg", category: meta.category, license: meta.license, homepage: meta.homepage, repository: meta.repository, author: meta.author, description: meta.description, keywords: meta.keywords }],
    },
  }
}

// Everything the build owns, as { relative path -> { data, mode } }.
export function buildAll() {
  problems.length = 0
  const all = new Map()
  for (const [name, build] of Object.entries(BUILDS)) {
    const tree = build()
    if (name.endsWith("-directory")) {
      // Anthropic's list is the strict one. The other directories take the same list, plus the SVG logo, and a bare LICENSE.
      const files = name === "claude-directory" ? tree.list() : tree.list().filter((f) => f.path !== "LICENSE")
      const allowedExtensions = name === "claude-directory" ? ALLOWED_EXTENSIONS : [...ALLOWED_EXTENSIONS, "svg"]
      problems.push(...checkDirectoryFiles(files, { allowedExtensions }).map((p) => `plugins/${name}: ${p}`))
    }
    for (const [p, f] of tree.files) all.set(`plugins/${name}/${p}`, f)
  }
  for (const [p, value] of Object.entries(marketplaces())) all.set(p, { data: Buffer.from(JSON.stringify(value, null, 2) + "\n"), mode: 0o644 })
  const server = readText("server.json").replace(/("version":\s*")[^"]+(")/, `$1${VERSION}$2`)
  all.set("server.json", { data: Buffer.from(server), mode: 0o644 })
  if (problems.length) throw new Error(`${problems.length} problem(s), nothing was written:\n  ${problems.join("\n  ")}`)
  return all
}

function ownedExisting(root) {
  const out = []
  const walk = (abs, rel) => {
    if (!fs.existsSync(abs)) return
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = `${rel}/${e.name}`
      if (e.isDirectory()) walk(path.join(abs, e.name), r)
      else out.push(r)
    }
  }
  walk(path.join(root, "plugins"), "plugins")
  return out
}

function main(argv) {
  const check = argv.includes("--check")
  const outIdx = argv.indexOf("--out")
  const root = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : ROOT
  const all = buildAll()
  if (check) {
    const diffs = []
    for (const [p, f] of all) {
      const abs = path.join(root, p)
      if (!fs.existsSync(abs)) diffs.push(`missing: ${p}`)
      else if (!fs.readFileSync(abs).equals(f.data)) diffs.push(`differs: ${p}`)
    }
    for (const p of ownedExisting(root)) if (!all.has(p)) diffs.push(`stale: ${p}`)
    if (diffs.length) {
      console.error(`${diffs.length} generated file(s) are out of date. Run: node scripts/build-plugins.mjs  and commit the result.\n  ${diffs.slice(0, 40).join("\n  ")}`)
      return 1
    }
    console.log(`ok: ${all.size} generated files match the sources (v${VERSION})`)
    return 0
  }
  fs.rmSync(path.join(root, "plugins"), { recursive: true, force: true })
  for (const [p, f] of all) {
    const abs = path.join(root, p)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, f.data, { mode: f.mode })
    fs.chmodSync(abs, f.mode)
  }
  console.log(`built ${Object.keys(BUILDS).length} plugins, ${all.size} files, v${VERSION}`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (e) { console.error(e.message); process.exitCode = 1 }
}
