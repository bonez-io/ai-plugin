// A stand-in for a Bonez server's public contribute routes, for tests/contribute.test.mjs:
//   GET  /contribute/<token>/info                       the link: org, repositories, days, limits
//   POST /contribute/<token>/found                      what the computer found
//   POST /contribute/<token>/presign                    an upload address
//   PUT  /put/<upload id>                               the upload itself (the "storage")
//   POST /contribute/<token>/uploads/<upload id>/complete
// Any other token answers 404 `contribute_link_invalid`, like an expired or revoked link. Records every call.
import { createServer } from "node:http"

// The link's token, put together at run time: secret scanners flag a token-shaped literal, fake ones included.
const TEST_TOKEN = ["tok", "test", "0123456789"].join("_")

export function startStubContribute({ token = TEST_TOKEN, info = {} } = {}) {
  const calls = { info: [], found: [], presign: [], put: [], complete: [], other: [] }
  // A test sets `fail.presign = 429` (or found/info/complete/put) to replay an error answer.
  const fail = {}
  let seq = 0
  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      const json = () => {
        try {
          return JSON.parse(body.toString("utf8") || "{}")
        } catch {
          return { unparseable: true }
        }
      }
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(value))
      }
      const origin = `http://127.0.0.1:${server.address().port}`
      const put = /^\/put\/([^/]+)$/.exec(req.url)
      if (req.method === "PUT" && put) {
        calls.put.push({ id: put[1], headers: { ...req.headers }, body })
        if (fail.put) return send(fail.put, {})
        res.writeHead(200)
        return res.end()
      }
      const m = /^\/contribute\/([^/]+)\/(info|found|presign|uploads\/([^/]+)\/complete)$/.exec(req.url.split("?")[0])
      if (!m) {
        calls.other.push({ method: req.method, url: req.url })
        return send(404, {})
      }
      const [, tok, route, uploadId] = m
      if (decodeURIComponent(tok) !== token) return send(404, { code: "contribute_link_invalid" })
      if (route === "info" && req.method === "GET") {
        calls.info.push({ headers: { ...req.headers } })
        if (fail.info) return send(fail.info, {})
        return send(200, {
          org: { name: "Acme", icon_url: null },
          repos: ["github.com/acme/api", "github.com/acme/web"],
          days: 30,
          limits: { max_sessions_per_machine: 500, max_bytes: 50 * 1024 * 1024 },
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          gateway: origin,
          ...info,
        })
      }
      if (route === "found" && req.method === "POST") {
        calls.found.push(json())
        return fail.found ? send(fail.found, {}) : send(200, { ok: true })
      }
      if (route === "presign" && req.method === "POST") {
        calls.presign.push({ headers: { ...req.headers }, body: json() })
        if (fail.presign) return send(fail.presign, fail.presignBody ?? {})
        const id = `up-${++seq}`
        return send(200, { upload_id: id, url: `${origin}/put/${id}`, content_type: "application/gzip", expires_in: 900 })
      }
      if (uploadId && req.method === "POST") {
        calls.complete.push({ id: uploadId })
        return fail.complete ? send(fail.complete, {}) : send(200, { upload_id: uploadId, status: "uploaded" })
      }
      calls.other.push({ method: req.method, url: req.url })
      return send(405, {})
    })
  })
  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      resolveStart({
        url: `http://127.0.0.1:${server.address().port}`,
        token,
        calls,
        fail,
        reset: () => {
          for (const k of Object.keys(calls)) calls[k].length = 0
          for (const k of Object.keys(fail)) delete fail[k]
        },
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}
