import { basename, dirname, isAbsolute, resolve } from "node:path"
import { gatewayBaseUrl, captureGatewayAllowed, hasCredential, loadConfig, orgVerdict } from "../bonez-session-sync.mjs"
import { git, originRepo } from "./git.mjs"
import { applyPatchFiles } from "./apply-patch.mjs"
import { callTool } from "./mcp.mjs"
import { savedReadToken } from "./signin.mjs"
import { SCOPE_READ, credentialFor, hasScope, readCredential } from "./credential.mjs"

const consumers = { claude: "claude-code-plugin", codex: "codex-plugin", cursor: "cursor-plugin", opencode: "opencode" }
const formats = { UserPromptSubmit: "claude_user_prompt_submit", PostToolUse: "claude_post_tool_use" }
const cap = 8500
const RECALL_TOOLS = ["recall_memories", "memory_recall"]

// What a standalone hook process may send recall requests with, and where. Hooks don't own the host's OAuth
// connection, so they use the computer credential (one sign-in for every harness: lib/credential.mjs), or a
// deliberately configured MCP bearer, or an opted-in, origin-bound CLI sign-in. Never an upload-only key.
// `credential` is the computer credential to consider (the saved one by default; computerConnection passes it
// refreshed). Sync, so a caller that cannot wait (OpenCode's hooks) can use it: a credential that needs a refresh
// is not used here.
export function connection(credential = readCredential()) {
  const env = process.env
  if (env.BONEZ_SYSTEM_MODEL === "0") return
  const override = env.BONEZ_TOKEN || env.BONEZ_API_KEY
  const computer = !override && credential && hasScope(credential, SCOPE_READ) &&
    (!credential.expires_at || Date.parse(credential.expires_at) > Date.now()) ? credential : undefined
  if (!override && !computer && env.BONEZ_SYSTEM_MODEL !== "1") return
  const normalize = value => value.replace(/\/+$/, "").replace(/\/mcp$/, "")
  const target = normalize(computer ? computer.server : env.BONEZ_URL || gatewayBaseUrl())
  if (!captureGatewayAllowed(target)) return
  const origin = new URL(target).origin
  // Never send a bearer (or task) when the selected harness and CLI point to different servers.
  if ([computer && env.BONEZ_URL, env.CLAUDE_PLUGIN_OPTION_BONEZ_URL, env.BONEZ_MCP_URL, env.BONEZ_GATEWAY_URL].filter(Boolean)
    .some(value => normalize(value) !== target)) return
  // The host option and install state choose a server, but cannot redirect a global key.
  if (override && ![env.BONEZ_URL, env.BONEZ_MCP_URL, env.BONEZ_GATEWAY_URL].some(Boolean) &&
      origin !== "https://gateway.bonez.io") return
  const token = override || computer?.token || (env.BONEZ_SYSTEM_MODEL === "1" && savedReadToken(origin))
  if (typeof token === "string" && token.trim()) return { origin, token: token.trim() }
}

// The same, with the computer credential refreshed first when its token is about to run out.
export async function computerConnection() {
  if (process.env.BONEZ_TOKEN || process.env.BONEZ_API_KEY) return connection()
  return connection(await credentialFor(SCOPE_READ))
}

// Whether `cwd` is a checkout of a repository the signed-in organization does not have (orgVerdict in
// bonez-session-sync.mjs): asked with session capture's credential when there is one, else with `credentials`
// (the hook's read credential, or OpenCode's own). `{}` when it cannot be told; callers then do as before.
export async function folderVerdict(cwd, credentials = computerConnection) {
  try {
    if (hasCredential(loadConfig())) return await orgVerdict(cwd)
    const conn = await credentials()
    if (!conn) return {}
    return await orgVerdict(cwd, { gatewayUrl: conn.origin, id: ["read", conn.token], bearer: async () => conn.token })
  } catch {
    return {}
  }
}

// What the agent is told in such a folder, instead of any Bonez guidance.
export function outsideNotice({ repo, org }) {
  const who = org ? `${org}'s Bonez` : "the signed-in Bonez organization"
  return `This folder is a checkout of ${repo}, which is not one of the repositories of ${who}. ` +
    "For work in this folder, do not call the Bonez tools: their records and memories belong to another organization, " +
    "and a memory_save or rules_write here would put this repository's facts into it. " +
    `If ${repo} should be part of ${who}, an admin connects it in Bonez first.`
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
// `from Bonez` opens every block: the agent and the person can tell what came from the team's System Model.
export const FROM_BONEZ = "From Bonez:"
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
  const lead = `${FROM_BONEZ}\n`
  const body = words((match ? clean.slice(0, match.index) : clean).trim(), cap - Buffer.byteLength(open + lead + close + update) - (update ? 1 : 0))
  return { brief: body ? open + lead + body + close : "", update }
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

// A hook's deadlines, scaled by BONEZ_HOOK_DEADLINE_SCALE (a number of at least 1; tests that run many processes at
// once on a busy machine use it so a deadline measures the server's answer, not the machine's load).
const scale = () => Math.max(1, Number(process.env.BONEZ_HOOK_DEADLINE_SCALE) || 1)

// `filter(text)` may drop what the session was already shown, before the page is cut to its budget.
export async function recall(host, { session, event, prompt, cwd, refs }, credentials = computerConnection, { filter } = {}) {
  try {
    if (process.env.BONEZ_SYSTEM_MODEL === "0") return
    if (!Object.hasOwn(consumers, host) || !formats[event] || typeof session !== "string" || !/^[\w-]{1,128}$/.test(session)) return
    if (event === "PostToolUse" && !refs?.length) return
    // Nothing to ask about: no file, no task and no repository. An empty call would only return the person's own seed.
    if (!refs && !prompt && !(cwd && (() => { try { return originRepo(cwd) } catch { return undefined } })())) return
    // The host may refresh an expired OAuth credential; its SDK doesn't accept a signal
    // for credential resolution. A stalled refresh must not stall prompt admission.
    let timer
    const conn = await Promise.race([credentials(), new Promise(resolve => { timer = setTimeout(resolve, 750 * scale()) })])
      .finally(() => clearTimeout(timer))
    if (!conn) return
    // Another organization's repository: its prompt and file paths are not sent to this one.
    if (cwd && (await folderVerdict(cwd, async () => conn)).inOrg === false) return
    let repo
    if (!refs && cwd) try { repo = originRepo(cwd) } catch { /* not a checkout */ }
    const rest = { format: formats[event], ...(refs ? { refs } : { repo, message: prompt?.slice(0, 4000) }) }
    // The public tool is recall_memories, which names the session `dedupe_key`; a server from before the rename still
    // serves it as memory_recall, which takes `session`.
    const args = (tool) => tool === "memory_recall" ? { session, ...rest } : { dedupe_key: session, ...rest }
    const result = await callTool(`${conn.origin}/mcp`, conn.token, RECALL_TOOLS, args, consumers[host], {
      sessionLabel: session, signal: AbortSignal.timeout((event === "UserPromptSubmit" ? 4200 : 2800) * scale()),
    })
    if (!result || result.isError) return
    const reply = JSON.parse(result.content?.find(part => part.type === "text")?.text)
    if (Object.keys(reply).length === 0) return { brief: "", update: "" }
    const output = reply.hookSpecificOutput
    if (output?.hookEventName === event && typeof output.additionalContext === "string") {
      const text = filter ? filter(output.additionalContext) : output.additionalContext
      return blocks(text, !!refs)
    }
  } catch { /* optional feature, including auth refusal and deadline */ }
}

// Said to the person (not the agent) at a session's start when this computer cannot recall: never signed in to
// Bonez, or signed in with a credential that can only save sessions. Without it recall is silently missing.
export function signInLine(credential = readCredential(), env = process.env) {
  if (env.BONEZ_TOKEN || env.BONEZ_API_KEY || env.BONEZ_SYSTEM_MODEL === "0") return
  if (credential && hasScope(credential, SCOPE_READ)) return
  return credential
    ? "Bonez: this computer's sign-in can save sessions but cannot recall your team's memory. Run /bonez:setup to sign in again."
    : "Bonez: this computer is not signed in, so your team's memory is not recalled. Run /bonez:setup to sign in."
}
