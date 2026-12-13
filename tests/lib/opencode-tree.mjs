// Builders for OpenCode sessions in tests: tool parts as OpenCode records them, a delegation tree, and a stand-in for
// the `opencode` CLI (`session list`, `session export`) that serves it. No real OpenCode, no network.
export const sid = (c) => `ses_${c.repeat(26)}`

export const turn = (...content) => ({ type: "assistant", content })
export const user = (text, created = 1_800_000_000_000) => ({ type: "user", text, time: { created } })
export const said = (text) => ({ type: "text", text })
export const subagent = (sessionID, status = "completed") => ({ type: "tool", name: "subagent", state: { status, metadata: { sessionID } } })
export const shell = (command, output = "", exit = 0, extra = {}) => ({
  type: "tool", name: "shell",
  state: { status: "completed", metadata: { exit, ...extra }, input: { command }, content: [{ type: "text", text: output }] },
})
// A completed creation, as `gh pr create` prints it.
export const create = (number, repo = "acme/app", flags = "") =>
  shell(`gh pr create --repo ${repo} --title 'private title' ${flags}`.trim(), `Creating pull request\nhttps://github.com/${repo}/pull/${number}\n`)

// spec: { [id]: { parent?, messages?, outcome?, created?, updated?, fork?, directory?, project?, title? } }, the root first.
export function tree(spec, { directory = "/work/app", project = "proj_1", rootId } = {}) {
  const root = rootId ?? Object.keys(spec)[0]
  const info = (id) => {
    const s = spec[id]
    return {
      id, projectID: s.project ?? project, title: s.title ?? "private session title",
      location: { directory: s.directory ?? directory },
      ...(s.parent && { parentID: s.parent }), ...(s.fork && { fork: { sessionID: "ses_original" } }),
      ...(s.outcome && { outcome: s.outcome }),
      time: { created: s.created ?? 1_800_000_000_000, updated: s.updated ?? 1_800_000_060_000 },
    }
  }
  const reads = []
  return {
    root: info(root), messages: spec[root].messages ?? [], reads, info,
    readChild: async (id) => {
      reads.push(id)
      if (!spec[id]) throw new Error("deleted")
      return { info: info(id), readMessages: async () => spec[id].messages ?? [] }
    },
  }
}

// A fake `opencode` CLI over sessions: [{ id, updated, directory, info?, messages }]. Counts its calls.
export function fakeCli(sessions, { failExport = new Set(), log = [] } = {}) {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const exec = async (args) => {
    log.push(args.join(" "))
    if (args[1] === "list") {
      return sessions.map(({ id, updated, directory, title = "t", created = updated - 1000 }) => ({ id, title, updated, created, projectId: "global", directory }))
    }
    const s = byId.get(args[2])
    if (!s || failExport.has(args[2])) throw new Error("export failed")
    return { info: s.info ?? { id: s.id, projectID: "proj_1", time: { created: s.updated - 1000, updated: s.updated }, location: { directory: s.directory } },
      messages: s.messages }
  }
  return { exec, log, exports: () => log.filter((l) => l.startsWith("session export")).length }
}
