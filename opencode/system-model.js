import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import { connection, fileRefs, folderVerdict, outsideNotice, recall, joined } from "../bin/lib/system-model.mjs"
import { captureGatewayAllowed } from "../bin/bonez-session-sync.mjs"

export async function registerSystemModel(ctx) {
  const cwd = ctx.location.directory
  // The installer configures the `bonez` MCP server separately. Read its URL without
  // overwriting it, and resolve its OAuth access token through OpenCode, not its keychain.
  let endpoint
  await ctx.mcp.transform(editor => {
    const server = editor.get("bonez")
    endpoint = !server ? undefined : server.type === "remote" && !server.disabled ? server.url : null
  })
  const credentials = async () => {
    const configured = connection()
    if (endpoint === undefined) return configured
    if (!endpoint) return
    const url = new URL(endpoint)
    if (!captureGatewayAllowed(url.origin) || url.username || url.password || url.search || url.hash || url.pathname !== "/mcp") return
    if (configured) return configured.origin === url.origin ? configured : undefined
    const { data } = await ctx.mcp.list({ location: { directory: cwd } }, { signal: AbortSignal.timeout(600) })
    const server = data.find(s => s.name === "bonez" && s.status.status === "connected")
    if (!server?.integrationID) return
    const active = await ctx.integration.connection.active(server.integrationID)
    const value = active && await ctx.integration.connection.resolve(active)
    if (value?.type !== "oauth" || !value.access) return
    // A project can override the MCP URL. Never forward a credential unless it names this
    // exact resource as its audience. The gateway still authenticates every request.
    const claims = JSON.parse(Buffer.from(value.access.split(".")[1], "base64url").toString())
    if ([].concat(claims.aud).includes(url.href)) return { origin: url.origin, token: value.access }
  }
  const pending = new Map()
  const latest = new Map()
  const enqueue = (session, text) => {
    if (!text) return
    pending.set(session, [...(pending.get(session) || []), text].slice(-6))
    if (pending.size > 300) pending.delete(pending.keys().next().value)
  }

  await ctx.session.hook("prompt", async ({ sessionID, prompt }) => {
    // Another organization's repository: no recall (recall() refuses it too), and the agent is told why once.
    const verdict = await folderVerdict(cwd, credentials)
    if (verdict.inOrg === false) {
      if (latest.has(sessionID)) return
      const notice = outsideNotice(verdict)
      latest.set(sessionID, notice)
      if (latest.size > 300) latest.delete(latest.keys().next().value)
      await ctx.session.instructions.entry.put({ sessionID, key: "bonez-system-model", value: notice },
        { signal: AbortSignal.timeout(1000) }).catch(() => {})
      return
    }
    const page = await recall("opencode", { session: sessionID, event: "UserPromptSubmit", prompt: prompt.text, cwd }, credentials)
    if (!page) return
    enqueue(sessionID, page.update)
    if (page.brief) {
      latest.set(sessionID, page.brief)
      if (latest.size > 300) latest.delete(latest.keys().next().value)
      await ctx.session.instructions.entry.put({ sessionID, key: "bonez-system-model", value: page.brief },
        { signal: AbortSignal.timeout(1000) }).catch(() => {})
    }
  })
  await ctx.session.hook("context", ({ sessionID, system }) => {
    const brief = latest.get(sessionID)
    if (brief && !system.some(part => part.text?.includes(brief))) system.push({ type: "text", text: brief })
    for (const text of pending.get(sessionID) || []) system.push({ type: "text", text })
    pending.delete(sessionID)
  })
  await ctx.tool.hook("execute.before", event => {
    // Both tools accept session attribution, but use different argument names.
    if (/^bonez[._-]memory_recall$/.test(event.tool)) event.input = { ...event.input, session: event.sessionID }
    if (/^bonez[._-]channel_create$/.test(event.tool)) event.input = { ...event.input, session_id: event.sessionID, harness: "opencode" }
  })
  await ctx.tool.hook("execute.after", async event => {
    if (event.status !== "completed" || !["read", "edit", "write", "patch"].includes(event.tool)) return
    const refs = fileRefs(event.tool, event.input, cwd)
    const page = await recall("opencode", { event: "PostToolUse", session: event.sessionID, cwd, refs }, credentials)
    const text = page && joined(page)
    if (!text) return
    const content = event.result?.content
    if (!event.codemode && (typeof content === "string" || Array.isArray(content))) {
      event.result = { ...event.result, content: typeof content === "string" ? `${content}\n\n${text}` : [...content, { type: "text", text }] }
    } else enqueue(event.sessionID, text)
  })

  const path = fileURLToPath(new URL("../skills/channel-subscribe/SKILL.md", import.meta.url))
  const [, description, content] = readFileSync(path, "utf8").match(/^---\r?\nname: channel-subscribe\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n([\s\S]*)$/)
  await ctx.skill.transform(editor => editor.add({ id: "channel-subscribe", name: "channel-subscribe", path, description, content }))
}
