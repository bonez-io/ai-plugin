import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildTrace } from "../lib/normalize.mjs"

export const stream = (name) => readFileSync(fileURLToPath(new URL(`../fixtures/streams/${name}`, import.meta.url)), "utf8")

// A trace from recorded stream files (one per turn) and a hand-written gateway log.
export function traceOf(harness, files, { gateway = [], turns, mode = "plugin" } = {}) {
  const list = [].concat(files)
  return {
    harness,
    mode,
    turns: turns ?? list.map((_, i) => ({ prompt: `turn ${i}` })),
    events: buildTrace(harness, list.map((f) => ({ text: stream(f) }))),
    gateway: gateway.map((g, i) => ({ seq: i + 1, turn: 0, ...g })),
    observable: true,
  }
}

export const tool = (name, extra = {}) => ({ kind: "tool", tool: name, args: {}, hook: false, ...extra })

export const trace = ({ harness = "claude", streams, ...rest }) => traceOf(harness, streams, rest)
