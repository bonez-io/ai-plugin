import { readFileSync } from "node:fs"
import { captureGatewayAllowed } from "../bin/bonez-session-sync.mjs"
import { SHIPPED_CLIENT_ID, gatewayClientId } from "../bin/lib/client-id.mjs"
import { readComputerCredential } from "../bin/lib/credential.mjs"

export const DEFAULT_SERVER = "https://gateway.bonez.io"
export const SCOPES = "bonez:read bonez:memory bonez:write"
// The same fixed loopback callback the Codex and Cursor configs register on the Bonez CLI application.
const CALLBACK = { callback_port: 8787, redirect_uri: "http://localhost:8787/callback" }

export const pluginVersion = () => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
  } catch {
    return "0"
  }
}

// The server this computer uses: an explicit address, else the one the computer's credential was issued by.
export function bonezServer(env = process.env) {
  const explicit = env.BONEZ_MCP_URL?.replace(/\/mcp\/?$/, "") || env.BONEZ_GATEWAY_URL
  const candidate = (explicit || readComputerCredential()?.server || DEFAULT_SERVER).replace(/\/+$/, "")
  return captureGatewayAllowed(candidate) ? candidate : DEFAULT_SERVER
}

// The OAuth client for `origin`: the shipped Bonez CLI client for Bonez's own cloud, and for any other server the
// one its /auth/config names for its authorization server. Never throws, never leaves the client unpinned.
export async function clientIdFor(origin) {
  if (origin === DEFAULT_SERVER) return SHIPPED_CLIENT_ID
  try {
    const res = await fetch(`${origin}/.well-known/oauth-protected-resource`, {
      headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(3000),
    })
    const issuer = res.status === 200 && (await res.json())?.authorization_servers?.[0]
    return (issuer && (await gatewayClientId(origin, issuer))) || SHIPPED_CLIENT_ID
  } catch {
    return SHIPPED_CLIENT_ID
  }
}

export function serverConfig(origin, clientId, version = pluginVersion()) {
  return {
    type: "remote",
    url: `${origin}/mcp`,
    headers: { "x-bonez-mcp-consumer": "opencode", "x-bonez-plugin-version": version },
    oauth: { client_id: clientId, scope: SCOPES, ...CALLBACK },
  }
}

// Adds the Bonez remote server with a pinned OAuth client, so OpenCode never registers a client of its own
// (dynamic registration creates third-party clients, and the tenant caps them). A server the person or the
// installer already configured keeps its URL and headers; only a missing `oauth` setting is filled in, and
// `oauth: false` (an API key) is left alone.
export async function registerMcp(ctx) {
  const origin = bonezServer()
  const clientId = await clientIdFor(origin)
  const wanted = serverConfig(origin, clientId)
  await ctx.mcp.transform(editor => {
    const existing = editor.get("bonez")
    if (!existing) return editor.set("bonez", wanted)
    if (existing.type !== "remote" || existing.disabled || existing.oauth !== undefined) return
    let url
    try { url = new URL(existing.url) } catch { return }
    if (captureGatewayAllowed(url.origin) && url.pathname === "/mcp" && !url.search && !url.hash)
      editor.update("bonez", server => { server.oauth = wanted.oauth })
  })
  return { origin, clientId }
}
