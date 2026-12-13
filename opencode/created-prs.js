// Inspect local tool receipts, never transcript prose. Only the repository-qualified
// PR key and the path of delegated session IDs leave this module.
const SESSION = /^ses_[A-Za-z0-9]{20,40}$/
const URL_LINE = /^https:\/\/github\.com\/([a-zA-Z0-9-]{1,39}\/[\w.-]{1,100})\/pull\/([1-9]\d{0,9})\r?$/gm

function created(state) {
  if (state.metadata?.exit !== 0 || state.metadata.truncated || !Array.isArray(state.content)) return
  const command = state.input?.command
  if (typeof command !== "string") return
  // Require the create itself, not "view", a pasted URL, or a failed create with a fallback.
  const match = command.match(/(?:^|&&|;|\n)\s*gh\s+pr\s+create\s+([^\n]*)$/)
  if (!match || /--dry-run|[;`]|&&|\$\(/.test(match[1]) ||
      (match[1].includes("|") && !/^[^|]*\|\s*tail\s+-(?:n\s+)?[1-9]\d*\s*$/.test(match[1]))) return
  const repo = match[1].match(/(?:^|\s)(?:--repo|-R)[ =]([\w.-]+\/[\w.-]+)(?:\s|$)/)?.[1]
  if (!repo) return
  const output = state.content.filter(p => p.type === "text").map(p => p.text).join("\n")
  const hits = [...output.matchAll(URL_LINE)]
  if (hits.length !== 1 || hits[0][1].toLowerCase() !== repo.toLowerCase()) return
  return `${hits[0][1]}#${hits[0][2]}`
}

// Cache identifiers only. Long-lived root sessions can have dozens of children;
// one completed turn should not reload every unchanged child's full context.
function identifiers(records) {
  const prs = [], children = []
  if (records.some(m => m.type === "location-switched")) return { prs, children }
  for (const m of records) {
    if (m.type !== "assistant" || !Array.isArray(m.content)) continue
    for (const p of m.content) {
      if (p.type !== "tool" || p.state?.status !== "completed") continue
      if (p.name === "shell") {
        const key = created(p.state)
        if (key && prs.length < 128) prs.push(key)
      }
      const child = p.state.metadata?.sessionID
      if (p.name === "subagent" && typeof child === "string" && SESSION.test(child)) children.push(child)
    }
  }
  return { prs, children }
}

export async function createdPrs(root, messages, readChild, cache) {
  const found = new Map()
  const seen = new Set([root.id])
  async function scan(id, { prs, children }, path) {
    for (const key of prs) if (found.size < 128) found.set(key, path)
    for (const child of children) {
      if (!readChild || seen.has(child) || seen.size >= 129 || path.length >= 8) continue
      seen.add(child)
      try {
        const out = await readChild(child)
        const info = out?.info
        if (info?.id !== child || info.parentID !== id || info.fork ||
            info.location?.directory !== root.location.directory || info.projectID !== root.projectID) continue
        const updated = info.time?.updated
        let entry = cache?.get(child)
        if (!updated || entry?.updated !== updated) {
          entry = { updated, ...identifiers(await out.readMessages()) }
          if (cache && updated) {
            if (cache.size >= 256) cache.delete(cache.keys().next().value)
            cache.set(child, entry)
          }
        }
        await scan(child, entry, [...path, child])
      } catch {
        // A deleted or unavailable child must not prevent saving the main conversation.
      }
    }
  }
  await scan(root.id, identifiers(messages), [])
  return [...found].map(([pr, via]) => ({ pr, via }))
}
