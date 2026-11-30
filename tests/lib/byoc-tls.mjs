// A workspace's own Bonez server, for the session-capture tests: an https host name that is not Bonez's.
//
// `makeByocTls()` makes a throwaway self-signed certificate for `host` (with openssl, at run time: no key is
// committed) and a module the spawned CLI preloads (NODE_OPTIONS --import). That module resolves `host` to
// this machine, where the https stub gateway listens, and refuses to resolve any other name, writing the name
// down instead. So a test can tell from `lookups()` whether the CLI tried to reach any other server at all,
// Bonez's own included, without any network. Returns null when openssl is not installed (the tests skip).
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

export function makeByocTls(host = "bonez.byoc.test") {
  const dir = mkdtempSync(join(tmpdir(), "bonez-byoc-tls-"))
  const key = join(dir, "key.pem")
  const cert = join(dir, "cert.pem")
  const made = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
    "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`,
  ], { stdio: "ignore" })
  if (made.error || made.status !== 0) return null

  const log = join(dir, "lookups.log")
  const preload = join(dir, "resolve.mjs")
  writeFileSync(preload, `import dns from "node:dns"
import { appendFileSync } from "node:fs"
const lookup = dns.lookup
dns.lookup = function (name, opts, cb) {
  if (typeof opts === "function") { cb = opts; opts = {} }
  if (typeof opts === "number") opts = { family: opts }
  if (name === ${JSON.stringify(host)}) {
    return process.nextTick(() => opts?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4))
  }
  if (name === "localhost" || name === "127.0.0.1") return lookup.call(this, name, opts, cb)
  appendFileSync(${JSON.stringify(log)}, name + "\\n")
  const err = Object.assign(new Error("getaddrinfo ENOTFOUND " + name), { code: "ENOTFOUND", hostname: name })
  process.nextTick(() => cb(err))
}
`)
  return {
    host,
    key: readFileSync(key),
    cert: readFileSync(cert),
    env: {
      NODE_EXTRA_CA_CERTS: cert,
      NODE_OPTIONS: `--import ${JSON.stringify(pathToFileURL(preload).href)}`,
    },
    // The names the CLI tried to resolve other than the workspace's server, in order.
    lookups: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    clearLookups: () => writeFileSync(log, ""),
  }
}
