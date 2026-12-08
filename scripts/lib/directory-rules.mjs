// What a plugin directory refuses, as checks over a list of files. Used by the build (before it writes a
// directory package) and by scripts/check-directory-files.mjs (over what is committed).
//
// Anthropic refused the first submission on 7 December: "Remove CLAUDE.md, CLAUDE.local.md or AGENTS.md files...
// Rename a file that only shares such a name. The accepted types are Markdown, text, JSON, YAML, and PNG, JPEG,
// GIF, WebP, or ICO images". The portal is stricter than the published checklist, so these checks follow the
// refusal until the organization is verified.
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"

export const ALLOWED_EXTENSIONS = ["md", "txt", "json", "yaml", "yml", "png", "jpg", "jpeg", "gif", "webp", "ico"]
export const FORBIDDEN_NAMES = /^(claude\.md|claude\.local\.md|agents\.md)$/i
export const MAX_FILE_BYTES = 256 * 1024
export const MAX_FILES = 512

// `files` is [{ path (POSIX, relative to the package), size }]. Returns a list of problems.
export function checkDirectoryFiles(files, { allowedExtensions = ALLOWED_EXTENSIONS } = {}) {
  const problems = []
  if (files.length >= MAX_FILES) problems.push(`${files.length} files (the limit is under ${MAX_FILES})`)
  for (const { path, size } of files) {
    const parts = path.split("/")
    const base = parts[parts.length - 1]
    const stem = base.replace(/\.[^.]+$/, "")
    if (FORBIDDEN_NAMES.test(base)) problems.push(`${path}: a file named like CLAUDE.md, CLAUDE.local.md or AGENTS.md`)
    else if (/^(claude|agents)$/i.test(stem)) problems.push(`${path}: shares its name with CLAUDE.md or AGENTS.md (rename it)`)
    if (parts.includes(".claude") && parts.includes("rules")) problems.push(`${path}: nothing under .claude/rules`)
    const ext = base.includes(".") ? base.split(".").pop().toLowerCase() : ""
    if (!allowedExtensions.includes(ext)) problems.push(`${path}: file type ".${ext}" is not accepted (${allowedExtensions.join(", ")})`)
    if (size >= MAX_FILE_BYTES) problems.push(`${path}: ${size} bytes (the limit is under ${MAX_FILE_BYTES})`)
    if (/^(hooks|bin|scripts)$/.test(parts[0]) && parts.length > 1) problems.push(`${path}: a directory package holds no hooks, bin or scripts`)
  }
  return problems
}

// Texts that describe behaviour only a full build has. A directory package's skills and commands may not say them.
export const LOCAL_ONLY_TEXT = [/\bhooks?\b/i, /\bgate\b/i, /bonez-plugin/, /CLAUDE_PLUGIN_ROOT/, /creating-a-plugin/, /new-plugin/,
  /bonez_url/, /BONEZ_/, /\bbin\//, /session-sync/]

// Every file under a folder on disk, as [{ path, size }].
export function listFiles(dir) {
  const out = []
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(join(abs, e.name), p)
      else out.push({ path: p, size: statSync(join(abs, e.name)).size })
    }
  }
  walk(dir, "")
  return out.sort((a, b) => (a.path < b.path ? -1 : 1))
}
