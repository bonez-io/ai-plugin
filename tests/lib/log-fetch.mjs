// Preloaded with --import in a spawned CLI: writes down every URL fetch is asked for (one per line, in
// BONEZ_TEST_FETCH_LOG), then makes the request as usual. Proves where a program sent things.
import { appendFileSync } from "node:fs"

const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  appendFileSync(process.env.BONEZ_TEST_FETCH_LOG, `${init?.method ?? "GET"} ${url}\n`)
  return real(url, init)
}
