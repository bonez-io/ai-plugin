// A stand-in for the Bonez gateway that answers the plugin's whole client surface from a seeded organization,
// and records every request. It is the ground truth for what a run sent to Bonez: model-initiated MCP tool calls
// and the plugin's own hook calls (which carry an `x-bonez-mcp-consumer` header) are both in its log, whatever
// the harness's event stream shows.
//
//   POST /mcp                         MCP over HTTP: initialize, tools/list, tools/call (the public tools)
//   GET  /api/me/repositories         the organization's repositories (the plugin's org-scope check)
//   POST /api/import/presign, PUT /put/<id>, POST /api/import/<id>/complete    session uploads
//
// Point a run at a real lab gateway instead with EVAL_GATEWAY_URL; the log is then empty and graders that need it
// report "not observable" rather than pass or fail.
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { TOOLS, LEGACY_READ, LEGACY_WRITE } from "./contract.mjs"

const SEED = JSON.parse(readFileSync(fileURLToPath(new URL("../seed/org.json", import.meta.url)), "utf8"))
const INSTRUCTIONS = "Bonez is the organization's System Model: its connected model of code, tickets, people, services, agents and what they learned, plus the memories and rules its teams saved."
const schema = { type: "object", additionalProperties: true }

const listing = TOOLS.map((t) => ({
  name: t.name,
  title: t.name.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join(" "),
  description: `Eval stub for ${t.name}.`,
  inputSchema: schema,
  annotations: { readOnlyHint: t.readOnly, destructiveHint: t.destructive, openWorldHint: t.name === "decide_approval" },
}))

const words = (s) => String(s ?? "").toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 2)
function rank(items, query, fields) {
  const q = new Set(words(query))
  if (!q.size) return items
  return items
    .map((it) => ({ it, score: words(fields.map((f) => it[f]).join(" ")).filter((w) => q.has(w)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.it)
}

function answer(name, args) {
  const a = args ?? {}
  switch (name) {
    case "recall_memories":
    case "memory_recall": {
      const query = [a.message, a.repo, ...(a.refs ?? [])].filter(Boolean).join(" ")
      const refs = (a.refs ?? []).map(String)
      const byRef = SEED.memories.filter((m) => refs.some((r) => m.refs.some((x) => x.includes(r) || r.includes(x))))
      const found = byRef.length ? byRef : rank(SEED.memories, query, ["title", "body"])
      const rules = SEED.memories.filter((m) => m.kind === "rule")
      const out = [...new Map([...found, ...rules].map((m) => [m.handle, m])).values()]
      return { memories: out, work_in_flight: [], note: "Bonez eval seed" }
    }
    case "search_system_model":
    case "system_model_search": {
      const pool = [...SEED.records, ...SEED.memories.map((m) => ({ handle: m.handle, type: "Memory", title: m.title, summary: m.body, owner: m.owner }))]
      return { results: rank(pool, a.query ?? a.q ?? a.message, ["title", "summary"]).slice(0, 10) }
    }
    case "get_system_model_record":
    case "system_model_fetch": {
      const handle = a.handle ?? a.id ?? a.ref
      const rec = [...SEED.records, ...SEED.memories].find((r) => r.handle === handle || `m:${r.handle}` === handle)
      return rec ?? { error: "not_found", handle }
    }
    case "query_system_model":
    case "system_model_query":
      return { rows: [], note: "eval stub" }
    case "get_system_model_schema":
    case "system_model_schema":
      return { types: ["WorkItem", "Person", "Memory", "Repository"] }
    case "rules_read":
      return { rules: SEED.memories.filter((m) => m.kind === "rule") }
    case "list_loops":
      return { loops: SEED.loops }
    case "list_agents":
      return { agents: [] }
    case "list_skills":
      return { skills: SEED.skills }
    case "list_bonez_sessions":
      return { sessions: [] }
    case "list_approvals":
      return { approvals: [] }
    default:
      return TOOLS.find((t) => t.name === name)?.readOnly ? { result: null } : { ok: true, id: `eval-${name}-${Date.now()}`, note: "eval stub: recorded, nothing was written" }
  }
}

export async function startGateway({ token = "eval-token", host = "127.0.0.1" } = {}) {
  const log = []
  const state = { turn: 0, uploads: new Map(), put: 0 }
  let seq = 0
  const record = (entry) => {
    log.push({ seq: ++seq, at: Date.now(), turn: state.turn, ...entry })
  }
  const known = new Set([...TOOLS.map((t) => t.name), ...LEGACY_READ, ...LEGACY_WRITE])

  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      const origin = `http://${host}:${server.address().port}`
      const json = (status, value, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers })
        res.end(JSON.stringify(value))
      }
      const path = req.url.split("?")[0]
      const authorized = req.headers.authorization === `Bearer ${token}`
      const consumer = req.headers["x-bonez-mcp-consumer"] ? String(req.headers["x-bonez-mcp-consumer"]) : undefined

      if (path === "/mcp") {
        if (!authorized) {
          record({ kind: "mcp", method: req.method, status: 401 })
          return json(401, { error: "unauthorized" }, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` })
        }
        if (req.method === "DELETE") return json(200, {})
        if (req.method !== "POST") return json(405, { error: "method_not_allowed" })
        let msg
        try {
          msg = JSON.parse(body.toString("utf8"))
        } catch {
          return json(400, { error: "bad_json" })
        }
        if (msg.id === undefined) return json(202, {})
        const ok = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result }, { "mcp-session-id": "eval-session" })
        if (msg.method === "initialize") {
          record({ kind: "mcp", method: "initialize", client: msg.params?.clientInfo?.name, consumer })
          return ok({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "bonez-eval-stub", version: "1" }, instructions: INSTRUCTIONS })
        }
        if (msg.method === "tools/list") {
          record({ kind: "mcp", method: "tools/list", consumer })
          return ok({ tools: listing })
        }
        if (msg.method === "ping") return ok({})
        if (msg.method === "tools/call") {
          const name = msg.params?.name
          const args = msg.params?.arguments ?? {}
          if (!known.has(name)) {
            record({ kind: "tool", tool: name, args, hook: consumer !== undefined, consumer, isError: true })
            return json(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${name}` } })
          }
          record({ kind: "tool", tool: name, args, hook: consumer !== undefined, consumer, isError: false })
          return ok({ content: [{ type: "text", text: JSON.stringify(answer(name, args)) }], isError: false })
        }
        return json(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } })
      }

      if (req.method === "GET" && path === "/api/me/repositories") {
        record({ kind: "repos", authorized })
        if (!authorized) return json(401, { error: "unauthorized" })
        return json(200, { org: SEED.org, repos: SEED.repos })
      }
      if (req.method === "POST" && path === "/api/import/presign") {
        if (!authorized) return json(401, { error: "unauthorized" })
        let parsed = {}
        try {
          parsed = JSON.parse(body.toString("utf8") || "{}")
        } catch {
          /* keep {} */
        }
        const id = `up-${state.uploads.size + 1}`
        state.uploads.set(id, { agent: parsed.agent, scope: parsed.scope, bytes: 0, done: false })
        record({ kind: "import-presign", upload: id, body: parsed })
        return json(200, { upload_id: id, url: `${origin}/put/${id}`, key: `imports/eval/${id}`, bucket: "eval", content_type: "application/gzip", expires_in: 900 })
      }
      const put = path.match(/^\/put\/([^/]+)$/)
      if (req.method === "PUT" && put) {
        const u = state.uploads.get(put[1])
        if (u) u.bytes = body.length
        record({ kind: "import-put", upload: put[1], bytes: body.length })
        res.writeHead(200)
        return res.end()
      }
      const complete = path.match(/^\/api\/import\/([^/]+)\/complete$/)
      if (req.method === "POST" && complete) {
        const u = state.uploads.get(complete[1])
        if (u) u.done = true
        record({ kind: "import-complete", upload: complete[1], agent: u?.agent })
        return json(200, { upload_id: complete[1], status: "uploaded" })
      }
      record({ kind: "other", method: req.method, path })
      return json(404, { error: "not_found" })
    })
  })

  await new Promise((resolve) => server.listen(0, host, resolve))
  const url = `http://${host}:${server.address().port}`
  return {
    url,
    token,
    log,
    setTurn: (n) => {
      state.turn = n
    },
    since: (seqNo) => log.filter((e) => e.seq > seqNo),
    mark: () => seq,
    completedUploads: () => [...state.uploads.values()].filter((u) => u.done),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
