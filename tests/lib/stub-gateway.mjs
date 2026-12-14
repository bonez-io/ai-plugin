// A minimal, dependency-free stand-in for the bonez gateway's import surface
// (POST /api/import/presign, PUT <presigned url>, POST /api/import/{id}/complete) —
// used so the tests need no deployed gateway and no sessions-scoped key.
// Records every call so tests can assert on headers, bodies, and call sequencing/counts.
//
// `tls` ({ key, cert, host }): serve https under that host name instead of http on 127.0.0.1, to stand in for a
// workspace's own Bonez server (the client resolves the name to this machine; see tests/lib/byoc-tls.mjs).
import { createServer } from "node:http"
import { createServer as createTlsServer } from "node:https"

export function startStubGateway({ tls } = {}) {
  const calls = { presign: [], put: [], complete: [], start: [], events: [], pairings: [], pairingJoin: [], pairingResult: [], pairingProgress: [], orgRepos: [], imports: [], telemetry: [], forbidden: [], discovery: [] }
  // The live-session routes answer with these; a test sets them to replay an old gateway (403).
  // `pairing` drives the connect flow's two public routes: each poll of /connect/pairing-result takes
  // the next of `steps` (the last one repeats); `sessions` is the answer, its key returned once.
  // `orgRepos`: the signed-in organization's repositories (GET /api/me/repositories); null answers 404, as a
  // server from before the route does. `{ status, body }` answers that.
  const answers = {
    start: 200, events: 200, authServer: null, pairingProgress: 200, orgRepos: null,
    // POST /api/import/status { upload_ids }: [{ upload_id, state }] for those ids; null answers 404, as an older server
    // does. `{ status, body }` answers that, `body` being a list or a function of the asked ids. A malformed request
    // (not at most 20 ids of 32 lowercase hex) is refused 422, so a test fails on it. The caller's whole import history
    // (GET /api/import) is closed to upload credentials: any such request is recorded in calls.forbidden and refused 403.
    // Telemetry counts are recorded in calls.telemetry (204).
    imports: null, presignStatus: 200, completeStatus: 200, putStatus: 200,
    pairing: { create: 201, join: 200, steps: ["waiting"], sessions: null, code: "K7QM-4XPA", secret: "s3cret-poll-token" },
  }
  let uploadSeq = 0

  const handler = (req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      const origin = base()
      // A sign-in refresh starts by asking where to refresh: recorded, so a test can show none was attempted.
      if (req.url.startsWith("/.well-known/") || req.url.startsWith("/oauth")) calls.discovery.push(req.url)

      if (req.method === "POST" && req.url === "/api/import/presign" && answers.presignStatus !== 200) {
        calls.presign.push({ headers: { ...req.headers }, body: JSON.parse(body.toString("utf8") || "{}"), refused: answers.presignStatus })
        res.writeHead(answers.presignStatus, { "content-type": "application/json" })
        res.end(JSON.stringify({ detail: "refused for a test" }))
        return
      }
      if (req.method === "POST" && req.url === "/api/import/presign") {
        uploadSeq += 1
        const uploadId = uploadSeq.toString(16).padStart(32, "0")
        let parsedBody = {}
        try {
          parsedBody = JSON.parse(body.toString("utf8") || "{}")
        } catch {
          /* leave {} — the assertion on parsedBody will just fail the test that cares */
        }
        calls.presign.push({ headers: { ...req.headers }, body: parsedBody })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            upload_id: uploadId,
            url: `${origin}/put/${uploadId}`,
            key: `imports/test-org/test-user/${parsedBody.agent ?? "all"}/${uploadId}.tar.gz`,
            bucket: "test-import-bucket",
            content_type: "application/gzip",
            expires_in: 900,
          }),
        )
        return
      }

      const putMatch = req.url.match(/^\/put\/([^/]+)$/)
      if (req.method === "PUT" && putMatch) {
        calls.put.push({ headers: { ...req.headers }, body, uploadId: putMatch[1] })
        res.writeHead(answers.putStatus)
        res.end()
        return
      }

      const completeMatch = req.url.match(/^\/api\/import\/([^/]+)\/complete$/)
      if (req.method === "POST" && completeMatch) {
        calls.complete.push({ headers: { ...req.headers }, uploadId: completeMatch[1] })
        res.writeHead(answers.completeStatus, { "content-type": "application/json" })
        res.end(JSON.stringify({ upload_id: completeMatch[1], status: "uploaded" }))
        return
      }

      // Names an authorization server when a test sets one, so an OAuth refresh can be exercised.
      if (req.url === "/.well-known/oauth-protected-resource" && answers.authServer) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [`${answers.authServer}/`] }))
        return
      }

      if (req.method === "POST" && req.url === "/connect/pairings") {
        const p = answers.pairing
        calls.pairings.push({ headers: { ...req.headers }, body: JSON.parse(body.toString("utf8") || "{}") })
        p.keyCollected = false
        res.writeHead(p.create, { "content-type": "application/json" })
        res.end(JSON.stringify(p.create === 201
          ? { code: p.code, secret: p.issuedSecret ?? p.secret, url: p.url ?? `${origin}/connect?pair=${p.code}`, expires_at: Date.now() / 1000 + 1800, poll_interval: 2 }
          : { code: "not_found" }))
        return
      }

      // The Settings page's pairing: the installer joins it with `CODE.SECRET` (BONEZ_PAIR).
      if (req.method === "POST" && req.url === "/connect/pairings/join") {
        const p = answers.pairing
        const asked = JSON.parse(body.toString("utf8") || "{}")
        calls.pairingJoin.push({ headers: { ...req.headers }, body: asked })
        p.keyCollected = false
        const ok = asked.pair === `${p.code}.${p.secret}`
        const status = ok ? (p.join ?? 200) : 404
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(status === 200
          ? { code: p.code, url: `${origin}/settings/connect-tools?pair=${p.code}`, expires_at: Date.now() / 1000 + 1800, poll_interval: 2 }
          : { code: status === 410 ? "pairing_expired" : "pairing_not_found" }))
        return
      }

      if (req.method === "POST" && req.url === "/connect/pairing-result") {
        const p = answers.pairing
        const asked = JSON.parse(body.toString("utf8") || "{}")
        calls.pairingResult.push(asked)
        if (asked.code !== p.code || asked.secret !== p.secret) {
          res.writeHead(404, { "content-type": "application/json" })
          res.end(JSON.stringify({ code: "pairing_not_found" }))
          return
        }
        const status = p.steps[Math.min(calls.pairingResult.length - 1, p.steps.length - 1)]
        let sessions = null
        if (status === "answered" && p.sessions) {
          sessions = { ...p.sessions, key: p.keyCollected ? null : (p.sessions.key ?? null) }
          p.keyCollected = true
        }
        res.writeHead(200, { "content-type": "application/json" })
        // `tools`: the per-tool sign-ins, a field the installer shows when the gateway sends it.
        res.end(JSON.stringify({ status, sessions, ...(p.tools && { tools: p.tools }) }))
        return
      }

      // The setup page's backfill progress: `answers.pairingProgress` is its status (404 replays an older server).
      if (req.method === "POST" && req.url === "/connect/pairing-progress") {
        calls.pairingProgress.push({ at: Date.now(), body: JSON.parse(body.toString("utf8") || "{}") })
        res.writeHead(answers.pairingProgress, { "content-type": "application/json" })
        res.end(JSON.stringify(answers.pairingProgress === 200 ? { ok: true } : { code: "not_found" }))
        return
      }

      if (req.method === "GET" && (req.url === "/api/import" || req.url.startsWith("/api/import?"))) {
        calls.forbidden.push({ headers: { ...req.headers }, url: req.url })
        res.writeHead(403, { "content-type": "application/json" })
        res.end(JSON.stringify({ detail: "an upload credential cannot read the import history" }))
        return
      }

      if (req.method === "POST" && req.url === "/api/import/status" && answers.imports) {
        let asked
        try { asked = JSON.parse(body.toString("utf8")) } catch { asked = undefined }
        const ids = asked?.upload_ids
        const valid = Object.keys(asked ?? {}).join() === "upload_ids" && req.headers["content-type"] === "application/json" &&
          Array.isArray(ids) && ids.length > 0 && ids.length <= 20 && ids.every(id => /^[0-9a-f]{32}$/.test(id)) && new Set(ids).size === ids.length
        calls.imports.push({ headers: { ...req.headers }, ids: Array.isArray(ids) ? ids : [], valid })
        if (!valid) {
          res.writeHead(422, { "content-type": "application/json" })
          res.end(JSON.stringify({ detail: "bad request" }))
          return
        }
        const rows = typeof answers.imports.body === "function" ? answers.imports.body(ids) : (answers.imports.body ?? [])
        res.writeHead(answers.imports.status ?? 200, { "content-type": "application/json" })
        res.end(JSON.stringify(rows))
        return
      }

      if (req.method === "POST" && req.url === "/api/plugin/telemetry") {
        calls.telemetry.push(JSON.parse(body.toString("utf8") || "{}"))
        res.writeHead(204)
        res.end()
        return
      }

      if (req.method === "GET" && req.url === "/api/me/repositories" && answers.orgRepos) {
        calls.orgRepos.push({ headers: { ...req.headers } })
        res.writeHead(answers.orgRepos.status ?? 200, { "content-type": "application/json" })
        res.end(JSON.stringify(answers.orgRepos.body ?? {}))
        return
      }

      const sessionsMatch = req.url.match(/^\/graph\/sessions\/(start|events)$/)
      if (req.method === "POST" && sessionsMatch) {
        const route = sessionsMatch[1]
        calls[route].push({ headers: { ...req.headers }, body: JSON.parse(body.toString("utf8") || "{}") })
        res.writeHead(answers[route], { "content-type": "application/json" })
        res.end(JSON.stringify(route === "start" ? { state: "started" } : { accepted: 1 }))
        return
      }

      res.writeHead(404)
      res.end()
    })
  }
  const server = tls ? createTlsServer({ key: tls.key, cert: tls.cert }, handler) : createServer(handler)
  const base = () => (tls ? `https://${tls.host}:${server.address().port}` : `http://127.0.0.1:${server.address().port}`)

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: base(),
        calls,
        answers,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}
