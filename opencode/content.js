import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const packageRoot = fileURLToPath(new URL("../", import.meta.url))

export function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { data: {}, body: text }
  const data = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (kv) data[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, "$2")
  }
  return { data, body: match[2] }
}

const safe = fn => { try { return fn() } catch { return undefined } }

// Every skills/<name>/SKILL.md of the package, whatever its name: nothing here knows a skill in advance.
export function readSkills(root = packageRoot) {
  const dir = join(root, "skills")
  return (safe(() => readdirSync(dir)) || []).sort().flatMap(name => {
    const path = join(dir, name, "SKILL.md")
    const text = existsSync(path) && safe(() => readFileSync(path, "utf8"))
    if (!text) return []
    const { data, body } = frontmatter(text)
    return data.name && data.description ? [{ id: data.name, name: data.name, description: data.description, path, content: body }] : []
  })
}

// Every commands/*.md of the package, named `bonez-<name>` (the Cursor convention: OpenCode shares one command namespace).
export function readCommands(root = packageRoot) {
  const dir = join(root, "commands")
  return (safe(() => readdirSync(dir)) || []).filter(f => f.endsWith(".md")).sort().flatMap(file => {
    const text = safe(() => readFileSync(join(dir, file), "utf8"))
    const stem = file.slice(0, -3)
    if (!text) return []
    const { data, body } = frontmatter(text)
    return [{ name: `bonez-${data.name || stem}`, description: data.description, template: body.replaceAll("${CLAUDE_PLUGIN_ROOT}", root.replace(/[\\/]+$/, "")) }]
  })
}

export async function registerContent(ctx, root = packageRoot) {
  const skills = readSkills(root)
  const commands = readCommands(root)
  await ctx.skill.transform(editor => { for (const skill of skills) editor.add(skill) })
  await ctx.command.transform(editor => {
    for (const { name, description, template } of commands) {
      editor.add({
        name,
        description,
        execute: async ({ sessionID, prompt, delivery }) => {
          await ctx.session.prompt({ ...prompt, sessionID, delivery, text: template.replaceAll("$ARGUMENTS", prompt?.text ?? "").trim() })
        },
      })
    }
  })
  return { skills: skills.map(s => s.name), commands: commands.map(c => c.name) }
}
