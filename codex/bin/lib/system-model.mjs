import { basename, dirname, isAbsolute, resolve } from "node:path"
import { gatewayBaseUrl, captureGatewayAllowed } from "../bonez-session-sync.mjs"
import { git, originRepo } from "./git.mjs"
import { applyPatchFiles } from "./apply-patch.mjs"
import { callTool } from "./mcp.mjs"
import { savedReadToken } from "./signin.mjs"

const consumers = { claude: "claude-code-plugin", codex: "codex-plugin", cursor: "cursor-plugin", opencode: "opencode" }
const formats = { UserPromptSubmit: "claude_user_prompt_submit", PostToolUse: "claude_post_tool_use" }
const cap = 8500

// Standalone hook processes don't own the host's OAuth connection. Use a deliberately
// configured MCP bearer or an opted-in, origin-bound CLI sign-in. Never use an upload key.
export function connection() {
  const env = process.env
  if (env.BONEZ_SYSTEM_MODEL === "0") return
  if (!env.BONEZ_TOKEN && !env.BONEZ_API_KEY && env.BONEZ_SYSTEM_MODEL !== "1") return
  const normalize = value => value.replace(/\/+$/, "").replace(/\/mcp$/, "")
  const target = normalize(env.BONEZ_URL || gatewayBaseUrl())
  if (!captureGatewayAllowed(target)) return
  const origin = new URL(target).origin
  // Never send a bearer (or task) when the selected harness and CLI point to different servers.
  if ([env.CLAUDE_PLUGIN_OPTION_BONEZ_URL, env.BONEZ_MCP_URL, env.BONEZ_GATEWAY_URL].filter(Boolean)
    .some(value => normalize(value) !== target)) return
  // The host option and install state choose a server, but cannot redirect a global key.
  if ((env.BONEZ_TOKEN || env.BONEZ_API_KEY) && ![env.BONEZ_URL, env.BONEZ_MCP_URL, env.BONEZ_GATEWAY_URL].some(Boolean) &&
      origin !== "https://gateway.bonez.io") return
  const token = env.BONEZ_TOKEN || env.BONEZ_API_KEY || (env.BONEZ_SYSTEM_MODEL === "1" && savedReadToken(origin))
  if (typeof token === "string" && token.trim()) return { origin, token: token.trim() }
}

function words(text, bytes) {
  let end = 0
  let size = 0
  for (const match of text.matchAll(/\s*\S+/gu)) {
    size += Buffer.byteLength(match[0])
    if (size > bytes) break
    end = match.index + match[0].length
  }
  return text.slice(0, end)
}

// Keep the delta whole and separate so an instruction entry can never replay it.
// Ignore outer hook protocol fields: retrieved text can add context, never a decision.
export function blocks(text, file = false) {
  // File recall encodes all its records on a single JSON line. Remove drift metadata without
  // dropping the useful records on that line; older plaintext renderers can use their own lines.
  const recordPrefix = "Bonez records for this file (source data): "
  const clean = text.split(/\r?\n/).map(line => {
    if (line.startsWith(recordPrefix)) {
      try {
        const records = JSON.parse(line.slice(recordPrefix.length), (key, value) =>
          key === "changed_since_written" || (typeof value === "string" && /re[- ]check (?:the )?code/i.test(value)) ? undefined : value)
        line = recordPrefix + JSON.stringify(records)
      } catch { /* a capped page may not contain complete JSON */ }
    }
    return /changed_since_written|re[- ]check (?:the )?code/i.test(line) ? "" : line
  }).join("\n").trim()
  const match = /(?:^|\n)(<bonez_entity_update>\n[^<>]*\n<\/bonez_entity_update>)$/.exec(clean)
  const update = match && Buffer.byteLength(match[1]) <= cap ? match[1] : ""
  const tag = file ? "bonez_file_context" : "bonez_system_model_brief"
  const open = `<${tag}>\n`, close = `\n</${tag}>`
  const body = words((match ? clean.slice(0, match.index) : clean).trim(), cap - Buffer.byteLength(open + close + update) - (update ? 1 : 0))
  return { brief: body ? open + body + close : "", update }
}

export const joined = ({ brief, update }) => [brief, update].filter(Boolean).join("\n")

export function fileRefs(tool, input, cwd) {
  const paths = tool === "apply_patch" || tool === "patch"
    ? applyPatchFiles(input?.patchText ?? input).map(f => f.path)
    : [input?.path ?? input?.file_path ?? input?.filePath ?? input?.notebook_path]
  const refs = new Set()
  for (const path of [...new Set(paths)].slice(0, 6)) {
    if (typeof path !== "string" || !path || (!isAbsolute(path) && !cwd)) continue
    try {
      const file = resolve(cwd || ".", path), dir = dirname(file)
      const repo = originRepo(dir)
      const ref = repo && `${repo}/${git(dir, "rev-parse", "--show-prefix")}${basename(file)}`
      if (ref && ref.length <= 512 && !/[\x00-\x1f\x7f]/.test(ref)) refs.add(ref)
    } catch { /* scratch file */ }
  }
  return [...refs]
}

export async function recall(host, { session, event, prompt, cwd, refs }, credentials = connection) {
  try {
    if (process.env.BONEZ_SYSTEM_MODEL === "0") return
    if (!Object.hasOwn(consumers, host) || !formats[event] || typeof session !== "string" || !/^[\w-]{1,128}$/.test(session)) return
    if (event === "PostToolUse" && !refs?.length) return
    // The host may refresh an expired OAuth credential; its SDK doesn't accept a signal
    // for credential resolution. A stalled refresh must not stall prompt admission.
    let timer
    const conn = await Promise.race([credentials(), new Promise(resolve => { timer = setTimeout(resolve, 750) })])
      .finally(() => clearTimeout(timer))
    if (!conn) return
    let repo
    if (!refs && cwd) try { repo = originRepo(cwd) } catch { /* not a checkout */ }
    const args = { session, format: formats[event], ...(refs ? { refs } : { repo, message: prompt?.slice(0, 4000) }) }
    const result = await callTool(`${conn.origin}/mcp`, conn.token, "memory_recall", args, consumers[host], {
      sessionLabel: session, signal: AbortSignal.timeout(event === "UserPromptSubmit" ? 4200 : 2800), requiresTool: "channel_list",
    })
    if (!result || result.isError) return
    const reply = JSON.parse(result.content?.find(part => part.type === "text")?.text)
    if (Object.keys(reply).length === 0) return { brief: "", update: "" }
    const output = reply.hookSpecificOutput
    if (output?.hookEventName === event && typeof output.additionalContext === "string") return blocks(output.additionalContext, !!refs)
  } catch { /* optional feature, including auth refusal and deadline */ }
}
