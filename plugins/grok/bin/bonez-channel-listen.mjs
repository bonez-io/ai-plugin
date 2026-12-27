#!/usr/bin/env node
// One owned channel, one HTTP wait. Stdout is a delivery, never an HTTP error or a credential.
import { parseArgs } from "node:util"
import { connection } from "./lib/system-model.mjs"

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    timeout: { type: "string", default: "30" }, "since-seq": { type: "string" },
  } })
  const [id] = positionals
  const since = values["since-seq"], timeout = Number(values.timeout)
  if (positionals.length !== 1 || !/^[0-9a-f]{32}$/.test(id) || !/^\d+$/.test(values.timeout) || timeout < 1 || timeout > 60 ||
      (since !== undefined && (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since))))) {
    throw new Error("invalid arguments")
  }
  const conn = connection()
  if (conn) {
    const url = new URL(`/memory/channels/${id}/listen`, conn.origin)
    url.searchParams.set("timeout", String(timeout))
    if (since !== undefined) url.searchParams.set("since_seq", since)
    const res = await fetch(url, { headers: { authorization: `Bearer ${conn.token}`, accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout((timeout + 3) * 1000) })
    if (res.ok) {
      const { status, block, next_since_seq } = await res.json()
      if (Number.isSafeInteger(next_since_seq) && next_since_seq >= Number(since || 0)) {
        if (status === "updates" && typeof block === "string" && /^<bonez_entity_update>\n[^<>]+\n<\/bonez_entity_update>$/.test(block) &&
            !/changed_since_written|re[- ]check (?:the )?code/i.test(block) && Buffer.byteLength(block) <= 8500) {
          console.log(`${block}\nnext_since_seq: ${next_since_seq}`)
        } else if (status === "timeout" || status === "closed") console.log(JSON.stringify({ status, next_since_seq }))
      }
    }
  }
} catch { /* unauthenticated, invalid, unavailable or timed out: do not advance the caller's cursor */ }
