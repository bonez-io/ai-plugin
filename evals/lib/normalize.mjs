// Turns one harness's headless event stream into one shape the graders read.
//
//   { kind: "tool_call",   id, name, raw, bonez, args, codeMode? }   name is the plain Bonez tool name, or null
//   { kind: "tool_result", id, ok, denied, text }
//   { kind: "edit",        tool, path }                              a file write or edit by the agent
//   { kind: "text",        text }                                    assistant text
//   { kind: "hook",        event, text }                             context a hook injected (where the stream shows it)
//   { kind: "session",     id }                                      the harness's own session id, for resuming
//   { kind: "end",         ok, text }                                the turn ended
//   { kind: "error",       text }                                    the harness could not run the model (not logged in, no credit)
//
// Every event gets `seq` (position in the whole run) and `turn` (0-based) from the caller. Lines that are not JSON,
// and event types nobody reads, are skipped: the formats grow fields, and a grader must not break on them.
import { bonezToolName } from "./contract.mjs"
import { text as asText } from "./match.mjs"

const DENIED = /permission|denied|not allowed|not permitted|requires approval|awaiting_approval|rejected|declined|blocked|user (?:did not|didn't) approve|approval/i
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "edit", "write", "patch", "apply_patch", "str_replace_editor", "create_file", "edit_file", "write_file"])

// An events list that stamps each pushed event with the arrival time of the line it came from.
function tagged() {
  const out = []
  out.push = function (...items) {
    for (const it of items) Array.prototype.push.call(this, { at: this.cur?.__at, ...it })
    return this.length
  }
  return out
}

const parse = (line) => {
  try {
    const v = JSON.parse(line)
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}

function resultText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : c?.text ?? asText(c))).join("\n")
  return asText(content)
}

function toolCall(id, raw, args, server) {
  const name = bonezToolName(raw, server)
  return { kind: "tool_call", id, name, raw, bonez: name !== null, args: args && typeof args === "object" ? args : {} }
}

// Claude Code's `--output-format stream-json`, which Grok Build's `streaming-messages-json` copies.
function claude(lines) {
  const out = tagged()
  const denials = new Set()
  for (const e of lines) {
    out.cur = e
    if (e.type === "system" && e.subtype === "init" && e.session_id) out.push({ kind: "session", id: e.session_id })
    else if (e.type === "system" && typeof e.subtype === "string" && e.subtype.startsWith("hook")) {
      const body = e.stdout ?? e.output ?? e.additional_context ?? e.additionalContext
      if (body !== undefined && body !== "") out.push({ kind: "hook", event: e.hook_event ?? e.hook_event_name ?? e.event ?? "", text: resultText(body) })
    } else if (e.type === "assistant" && e.message?.model === "<synthetic>") {
      // Claude Code's own message ("Not logged in", "Credit balance is too low"): the model never answered.
      out.push({ kind: "error", text: (e.message.content ?? []).map((b) => b.text ?? "").join(" ").trim() })
    } else if (e.type === "assistant") {
      for (const b of e.message?.content ?? []) {
        if (b.type === "text" && b.text) out.push({ kind: "text", text: b.text })
        else if (b.type === "tool_use") {
          if (EDIT_TOOLS.has(b.name)) out.push({ kind: "edit", tool: b.name, path: b.input?.file_path ?? b.input?.path ?? b.input?.notebook_path })
          out.push(toolCall(b.id, b.name, b.input))
        }
      }
    } else if (e.type === "user") {
      const content = e.message?.content
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type !== "tool_result") continue
          const t = resultText(b.content)
          out.push({ kind: "tool_result", id: b.tool_use_id, ok: !b.is_error, denied: Boolean(b.is_error) && DENIED.test(t), text: t })
        }
      }
    } else if (e.type === "result") {
      for (const d of e.permission_denials ?? []) denials.add(d.tool_use_id)
      if (e.is_error) out.push({ kind: "error", text: typeof e.result === "string" ? e.result : "the run failed" })
      out.push({ kind: "end", ok: !e.is_error, text: typeof e.result === "string" ? e.result : "" })
    }
  }
  for (const ev of out) if (ev.kind === "tool_result" && denials.has(ev.id)) Object.assign(ev, { ok: false, denied: true })
  return out
}

function codex(lines) {
  const out = tagged()
  const seen = new Set()
  for (const e of lines) {
    out.cur = e
    if (e.type === "thread.started" && e.thread_id) out.push({ kind: "session", id: e.thread_id })
    else if (e.type === "turn.completed") out.push({ kind: "end", ok: true, text: "" })
    else if (e.type === "turn.failed" || e.type === "error") out.push({ kind: "error", text: asText(e.error?.message ?? e.message) })
    else if (e.type === "item.started" || e.type === "item.completed") {
      const i = e.item ?? {}
      const done = e.type === "item.completed"
      if (i.type === "agent_message" && done) out.push({ kind: "text", text: i.text ?? "" })
      else if (i.type === "mcp_tool_call") {
        if (!seen.has(i.id)) {
          seen.add(i.id)
          out.push(toolCall(i.id, i.tool, i.arguments, i.server ?? ""))
        }
        if (done) {
          const t = i.error ? asText(i.error.message ?? i.error) : resultText(i.result?.content ?? i.result)
          const ok = i.status === "completed" && !i.error && !i.result?.is_error && !i.result?.isError
          out.push({ kind: "tool_result", id: i.id, ok, denied: !ok && DENIED.test(t), text: t })
        }
      } else if (i.type === "file_change" && done) {
        for (const c of i.changes ?? []) out.push({ kind: "edit", tool: "file_change", path: c.path })
      } else if (i.type === "command_execution" && done && /\bapply_patch\b/.test(i.command ?? "")) {
        out.push({ kind: "edit", tool: "apply_patch", path: undefined })
      }
    }
  }
  return out
}

const CURSOR_EDIT = new Set(["edit", "write", "delete", "applyPatch", "strReplace"])

function cursor(lines) {
  const out = tagged()
  const started = new Set()
  for (const e of lines) {
    out.cur = e
    if (e.type === "system" && e.subtype === "init" && e.session_id) out.push({ kind: "session", id: e.session_id })
    else if (e.type === "assistant") {
      for (const b of e.message?.content ?? []) if (b.type === "text" && b.text) out.push({ kind: "text", text: b.text })
    } else if (e.type === "result") {
      if (e.is_error) out.push({ kind: "error", text: typeof e.result === "string" ? e.result : "the run failed" })
      out.push({ kind: "end", ok: !e.is_error, text: typeof e.result === "string" ? e.result : "" })
    } else if (e.type === "tool_call") {
      const call = e.tool_call ?? {}
      const key = Object.keys(call).find((k) => k.endsWith("ToolCall") && call[k] && typeof call[k] === "object")
      const kind = key ? key.slice(0, -"ToolCall".length) : call.function ? "function" : ""
      const payload = key ? call[key] : call.function ?? {}
      const id = e.call_id ?? call.toolCallId
      if (kind === "mcp") {
        const a = payload.args ?? {}
        if (e.subtype === "started" && !started.has(id)) {
          started.add(id)
          out.push(toolCall(id, a.toolName ?? a.name, a.args ?? a.arguments, a.providerIdentifier ?? a.server ?? ""))
        } else if (e.subtype === "completed") {
          if (!started.has(id)) {
            started.add(id)
            out.push(toolCall(id, a.toolName ?? a.name, a.args ?? a.arguments, a.providerIdentifier ?? a.server ?? ""))
          }
          const r = payload.result ?? {}
          const ok = Boolean(r.success) && !r.success.isError
          const t = resultText(r.success?.content ?? r.error ?? r.rejected ?? r)
          out.push({ kind: "tool_result", id, ok, denied: !ok && (Boolean(r.rejected) || DENIED.test(t)), text: t })
        }
      } else if (kind === "function") {
        if (e.subtype === "started") {
          let args = payload.arguments
          if (typeof args === "string") args = parse(args) ?? {}
          out.push(toolCall(id, payload.name, args))
        }
      } else if (CURSOR_EDIT.has(kind) && e.subtype === "started") {
        out.push({ kind: "edit", tool: kind, path: payload.args?.path })
      }
    }
  }
  return out
}

// `execute` is OpenCode's Code Mode: the model writes a script that calls `tools.bonez.<tool>(...)`.
const CODE_CALL = /tools(?:\.bonez|\[\s*["']bonez["']\s*\])(?:\.|\[\s*["'])([a-z_]+)/g

function opencode(lines) {
  const out = tagged()
  const seen = new Set()
  for (const e of lines) {
    out.cur = e
    if (e.sessionID && !seen.has("session")) {
      seen.add("session")
      out.push({ kind: "session", id: e.sessionID })
    }
    const p = e.part ?? {}
    if (e.type === "text" && p.text) out.push({ kind: "text", text: p.text })
    else if (e.type === "step_finish" && p.reason === "stop") out.push({ kind: "end", ok: true, text: "" })
    else if (e.type === "error") out.push({ kind: "error", text: asText(e.error?.message ?? e.error ?? e.message) })
    else if (e.type === "tool_use") {
      const id = p.id ?? p.callID ?? p.partID
      const st = p.state ?? {}
      const input = st.input ?? {}
      if (p.tool === "execute" && typeof input.code === "string") {
        for (const m of input.code.matchAll(CODE_CALL)) {
          out.push({ ...toolCall(`${id}:${m[1]}`, m[1], {}), codeMode: true, bonez: true, name: m[1] })
        }
      } else if (!seen.has(id)) {
        seen.add(id)
        if (EDIT_TOOLS.has(p.tool)) out.push({ kind: "edit", tool: p.tool, path: input.filePath ?? input.path })
        out.push(toolCall(id, p.tool, input))
      }
      if (st.status === "completed" || st.status === "error") {
        const t = resultText(st.output ?? st.error)
        const ok = st.status === "completed" && !st.metadata?.isError
        out.push({ kind: "tool_result", id, ok, denied: !ok && DENIED.test(t), text: t })
      }
    }
  }
  return out
}

// Grok's plain `streaming-json`: text / tool_call / end events (a ToolCall with a name and raw input).
function grokNative(lines) {
  const out = tagged()
  for (const e of lines) {
    out.cur = e
    if (e.type === "text" && typeof e.data === "string") out.push({ kind: "text", text: e.data })
    else if (e.type === "tool_call") out.push(toolCall(e.toolCallId ?? e.id, e.name ?? e.title, e.rawInput ?? e.input ?? e.arguments))
    else if (e.type === "end") out.push({ kind: "end", ok: e.stopReason === "EndTurn", text: "" }, ...(e.sessionId ? [{ kind: "session", id: e.sessionId }] : []))
  }
  return out
}

const FORMATS = { claude, grok: claude, codex, cursor, opencode, "grok-native": grokNative }

// `turn` is one turn's stream: { text } or { lines: [{ at, text }] } (arrival times, which let the graders order
// stream events against the gateway's log). Returns the events without `seq` / `turn`.
export function normalizeStream(harness, turn) {
  const raw = typeof turn === "string" ? [{ at: undefined, text: turn }] : turn.lines ?? [{ at: undefined, text: turn.text ?? "" }]
  const lines = []
  for (const { at, text } of raw) {
    for (const piece of String(text).split(/\r?\n/)) {
      const v = parse(piece.trim())
      if (!v) continue
      Object.defineProperty(v, "__at", { value: at, enumerable: false })
      lines.push(v)
    }
  }
  const fn = FORMATS[harness]
  if (!fn) throw new Error(`no stream format for harness ${harness}`)
  return fn(lines)
}

// All turns of a run, in order.
export function buildTrace(harness, turns) {
  const events = []
  turns.forEach((turn, i) => {
    for (const ev of normalizeStream(harness, turn)) events.push({ ...ev, turn: i, seq: events.length })
  })
  const results = new Map(events.filter((e) => e.kind === "tool_result").map((e) => [`${e.turn}:${e.id}`, e]))
  for (const ev of events) if (ev.kind === "tool_call") ev.result = results.get(`${ev.turn}:${ev.id}`)
  return events
}
