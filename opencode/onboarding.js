export const SIGN_IN_LINE =
  "The Bonez server is configured in OpenCode but not signed in yet. Signing in (/mcps, then bonez) adds the Bonez tools and the team context saved for this repository."

const PAUSED_LINE =
  "Bonez session saving is paused because its sign-in expired or was refused. Tell the user once that /bonez-setup login reconnects it with the existing settings."

// One line, once per session, in the session's context (never in a tool description) while the Bonez server
// waits for its sign-in.
//
// `takeNotices` returns the capture-health notices nobody has shown yet ({ kind, state, text }); each one is handed
// out once, to whichever main session builds its context first, so an incident is told once however many sessions run.
// A delegated (child) session never takes one: it has no one to tell, and the notice would be lost to the person.
// When a session cannot be told apart (OpenCode does not answer), the notice stays for the next context.
export async function registerOnboarding(ctx, capturePaused = () => false, takeNotices = () => []) {
  const told = new Set()
  const needsSignIn = async () => {
    try {
      const { data } = await ctx.mcp.list({ location: { directory: ctx.location.directory } }, { signal: AbortSignal.timeout(600) })
      return data.some(server => server.name === "bonez" && server.status.status === "needs_auth")
    } catch {
      return false
    }
  }
  const roots = new Map()
  const isRoot = async sessionID => {
    if (roots.has(sessionID)) return roots.get(sessionID)
    if (typeof ctx.session.get !== "function") return true
    try {
      const info = await ctx.session.get({ sessionID })
      if (!info) return false
      const root = !info.parentID
      roots.set(sessionID, root)
      if (roots.size > 300) roots.delete(roots.keys().next().value)
      return root
    } catch {
      return false
    }
  }
  await ctx.session.hook("context", async ({ sessionID, system }) => {
    let notices = []
    try { if (await isRoot(sessionID)) notices = takeNotices() } catch { /* advisory */ }
    const reconnect = capturePaused()
    // The pause line already says it for a refused sign-in.
    for (const { kind, text } of notices) {
      if (reconnect && kind === "refresh_rejected") continue
      system.push({ type: "text", text: `${text} Tell the user once, in one short sentence.` })
    }
    if (told.has(sessionID)) return
    if (!reconnect && !(await needsSignIn())) return
    told.add(sessionID)
    if (told.size > 300) told.delete(told.values().next().value)
    system.push({ type: "text", text: reconnect ? PAUSED_LINE : SIGN_IN_LINE })
  })
}
