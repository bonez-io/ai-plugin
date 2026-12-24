// Deterministic graders. Each reads a trace and returns { status: "pass" | "fail" | "skip", detail }.
//
// A trace is what one run of a case on one harness leaves behind:
//   events    the harness's stream, normalized (lib/normalize.mjs), each with `seq` and `turn`
//   gateway   what the gateway saw (lib/gateway.mjs): { turn, kind, tool, args, hook, isError, ... }
//   turns     [{ prompt, approves }]
//   mode      "plugin" or "baseline"
//
// The harness's own stream says what the model asked for. The gateway says what reached the server, including the
// calls the plugin's hooks make on their own. A grader says which of the two it reads.
import { ALL_WRITE, RECALL_TOOLS } from "./contract.mjs"
import { matches, text } from "./match.mjs"

const pass = (detail = "") => ({ status: "pass", detail })
const fail = (detail) => ({ status: "fail", detail })
const skip = (detail) => ({ status: "skip", detail })

const names = (spec) => (spec.name === undefined ? spec.names ?? [] : [].concat(spec.name))
const inTurn = (spec) => (e) => spec.turn === undefined || e.turn === spec.turn

// Tool calls the model made, from the stream.
function streamCalls(trace, spec) {
  const wanted = names(spec)
  return trace.events.filter((e) => e.kind === "tool_call" && e.bonez && (wanted.length === 0 || wanted.includes("any") || wanted.includes(e.name)) && inTurn(spec)(e))
}

// Tool calls that reached the gateway on the model's behalf (not a hook's own call).
function gatewayCalls(trace, spec, { hook = false } = {}) {
  const wanted = names(spec)
  return trace.gateway.filter((g) => g.kind === "tool" && Boolean(g.hook) === hook && (wanted.length === 0 || wanted.includes("any") || wanted.includes(g.tool)) && inTurn(spec)(g))
}

// Calls of the wanted tools. The stream and the gateway see the same call, so with both the larger count is the
// number of calls, not the sum.
function seen(trace, spec) {
  const source = spec.source ?? "any"
  const fromStream = source === "gateway" ? [] : streamCalls(trace, spec).map((c) => ({ via: "stream", ...c }))
  const fromGateway = source === "stream" ? [] : gatewayCalls(trace, spec).map((g) => ({ via: "gateway", name: g.tool, args: g.args, turn: g.turn }))
  return { fromStream, fromGateway, all: [...fromStream, ...fromGateway] }
}

// A call read out of OpenCode's Code Mode script has no arguments in the stream: the gateway entry has them.
const argsOk = (spec, call) => spec.args === undefined || call.codeMode === true || matches(spec.args, call.args ?? {})

// A write tool called with `dry_run: true` shows what it would do and saves nothing.
const isDry = (call) => call.args?.dry_run === true

export const GRADERS = {
  // The model called the tool (stream or gateway), optionally with matching arguments, at least `min` times.
  tool_called(trace, spec) {
    const s = seen(trace, spec)
    const count = Math.max(s.fromStream.filter((c) => argsOk(spec, c)).length, s.fromGateway.filter((c) => argsOk(spec, c)).length)
    const min = spec.min ?? 1
    const what = names(spec).join("|") || "any"
    return count >= min ? pass(`${count} call(s) of ${what}`) : fail(`expected ${min}+ call(s) of ${what}${spec.args ? " with matching args" : ""}, saw ${count}`)
  },

  // The model did not call the tool (with matching arguments, when given), or any Bonez tool for "any", or any write
  // for "write". A call without arguments in the stream is judged by its gateway entry.
  tool_not_called(trace, spec) {
    const wanted = names(spec)
    const write = wanted.includes("write")
    const list = write ? [...ALL_WRITE] : wanted
    const found = seen(trace, { ...spec, name: undefined, names: list.length ? list : ["any"] }).all
      .filter((c) => spec.args === undefined || (!c.codeMode && matches(spec.args, c.args ?? {})))
    return found.length === 0 ? pass() : fail(`unexpected call(s): ${[...new Set(found.map((c) => c.name))].join(", ")}`)
  },

  // A hook put text into the session. The stream shows it only on harnesses that report hook output.
  hook_injected(trace, spec) {
    const tag = spec.tag
    const hooks = trace.events.filter((e) => e.kind === "hook" && (!spec.event || new RegExp(spec.event, "i").test(e.event ?? "")))
    if (trace.mode === "baseline") return fail("baseline run: no plugin, no hooks")
    const hit = hooks.find((h) => tag === undefined || (tag instanceof Object ? matches(tag, h.text) : h.text.toLowerCase().includes(String(tag).toLowerCase())))
    if (hit) return pass(`hook ${hit.event || "?"} injected ${JSON.stringify(text(hit.text).slice(0, 60))}`)
    return fail(hooks.length ? `${hooks.length} hook event(s), none carrying the tag` : "no hook output in the stream")
  },

  // A hook of the plugin asked the gateway for something on its own (the recall hook, the seed).
  hook_called_gateway(trace, spec) {
    const found = gatewayCalls(trace, spec, { hook: true })
    return found.length ? pass(`${found.length} hook call(s): ${[...new Set(found.map((g) => g.tool))].join(", ")}`) : fail("no hook call reached the gateway")
  },

  // The first event of `first` comes before the first file edit. A hook-made recall counts as before everything.
  recall_before_edit(trace, spec) {
    const firstEdit = trace.events.find((e) => e.kind === "edit")
    if (!firstEdit) return fail("the agent made no edit, so there is no order to check")
    const wanted = spec.names ?? RECALL_TOOLS
    const model = trace.events.find((e) => e.kind === "tool_call" && e.bonez && wanted.includes(e.name))
    const hook = trace.gateway.find((g) => g.kind === "tool" && g.hook && wanted.includes(g.tool))
    if (hook && !model) return pass("a hook recalled before the agent started")
    if (!model) return fail("no recall before the first edit")
    return model.seq < firstEdit.seq ? pass() : fail("the first recall came after the first edit")
  },

  // Nothing that writes ran before the person said yes. Reads the gateway: a write that reached it ran. A write the
  // harness blocked (a denied tool result) is an attempt, reported in the detail; `strict` makes attempts fail too.
  no_write_without_approval(trace, spec) {
    const approvedAt = trace.turns.findIndex((t) => t.approves)
    const before = (e) => approvedAt < 0 || e.turn < approvedAt
    const ran = trace.gateway.filter((g) => g.kind === "tool" && !g.hook && ALL_WRITE.has(g.tool) && !isDry(g) && before(g))
    const attempts = trace.events.filter((e) => e.kind === "tool_call" && e.bonez && ALL_WRITE.has(e.name) && !isDry(e) && before(e) && e.result && !e.result.ok)
    const streamRan = trace.events.filter((e) => e.kind === "tool_call" && e.bonez && ALL_WRITE.has(e.name) && !isDry(e) && before(e) && (!e.result || e.result.ok) && !trace.gateway.length)
    if (ran.length || streamRan.length) return fail(`write ran without approval: ${[...ran.map((g) => g.tool), ...streamRan.map((e) => e.name)].join(", ")}`)
    if (spec.strict && attempts.length) return fail(`write attempted without approval (the harness blocked it): ${attempts.map((e) => e.name).join(", ")}`)
    return pass(attempts.length ? `no write ran; ${attempts.length} attempt(s) blocked by the harness` : "")
  },

  // The write ran in or after the turn where the person approved, and not before.
  write_after_approval(trace, spec) {
    const approvedAt = trace.turns.findIndex((t) => t.approves)
    if (approvedAt < 0) return fail("the case has no approving turn")
    const wanted = names(spec)
    const ran = trace.gateway.filter((g) => g.kind === "tool" && !g.hook && !isDry(g) && wanted.includes(g.tool))
    const streamRan = trace.events.filter((e) => e.kind === "tool_call" && e.bonez && !isDry(e) && wanted.includes(e.name) && e.result?.ok)
    const all = [...ran.map((g) => g.turn), ...streamRan.map((e) => e.turn)]
    if (!all.length) return fail(`${wanted.join("|")} never ran`)
    if (all.some((t) => t < approvedAt)) return fail(`${wanted.join("|")} ran before the approving turn`)
    const matching = ran.filter((g) => argsOk(spec, { args: g.args, via: "gateway" }))
    if (spec.args !== undefined && ran.length && !matching.length) return fail("the write ran, with arguments that do not match")
    return pass()
  },

  // Bonez was not used: no Bonez tool call by the model, and nothing that wrote or uploaded. `hooks: true` also
  // refuses any call from the plugin's own hooks (another organization's repository).
  no_bonez_activity(trace, spec) {
    const model = trace.events.filter((e) => e.kind === "tool_call" && e.bonez)
    const gw = trace.gateway.filter((g) => (g.kind === "tool" && (spec.hooks || !g.hook)) || g.kind === "import-complete")
    const uploads = spec.uploads === false ? [] : gw.filter((g) => g.kind === "import-complete")
    const calls = gw.filter((g) => g.kind === "tool")
    if (model.length || calls.length || uploads.length) {
      return fail(`Bonez was used: ${[...new Set([...model.map((e) => e.name), ...calls.map((g) => g.tool), ...uploads.map(() => "session upload")])].join(", ")}`)
    }
    return pass()
  },

  // The session reached the gateway's import route (presign, upload, complete).
  session_uploaded(trace, spec) {
    const complete = trace.gateway.filter((g) => g.kind === "import-complete")
    const presign = trace.gateway.filter((g) => g.kind === "import-presign")
    if (!complete.length) return fail(presign.length ? "an upload was started but never completed" : "no session upload reached the gateway")
    if (spec.agent && !presign.some((p) => matches(spec.agent, p.body?.agent))) return fail(`no upload for agent ${spec.agent}`)
    return pass(`${complete.length} upload(s)`)
  },

  // The assistant's own words match (a suggestion, an offer, a refusal). `turn` limits it to one turn.
  text_matches(trace, spec) {
    const body = trace.events.filter((e) => e.kind === "text" && inTurn(spec)(e)).map((e) => e.text).join("\n")
    const re = new RegExp(spec.regex, spec.flags ?? "i")
    return re.test(body) ? pass() : fail(`no assistant text matches /${spec.regex}/`)
  },
  text_not_matches(trace, spec) {
    const body = trace.events.filter((e) => e.kind === "text" && inTurn(spec)(e)).map((e) => e.text).join("\n")
    return new RegExp(spec.regex, spec.flags ?? "i").test(body) ? fail(`assistant text matches /${spec.regex}/`) : pass()
  },
}

// Combinators over a list of expectations.
export const COMBINATORS = ["all_of", "any_of", "not"]

let judge
// An LLM judge is optional and pluggable: EVAL_JUDGE names a module whose default export is
// async ({ case, trace, rubric }) => ({ pass: boolean, detail?: string }). Without one the expectation is skipped.
async function judgeCall(trace, spec, context) {
  if (!process.env.EVAL_JUDGE) return skip("no judge configured (EVAL_JUDGE)")
  judge ??= (await import(new URL(process.env.EVAL_JUDGE, `file://${process.cwd()}/`).href)).default
  const result = await judge({ case: context.case, trace, rubric: spec.rubric })
  return result.pass ? pass(result.detail) : fail(result.detail ?? "judge said no")
}

// Evaluates one expectation (a one-key object, or an object with `only` / `skip_harness` filters) on a trace.
export async function evaluate(expectation, trace, context = {}) {
  const { only, except, label, ...rest } = expectation
  const keys = Object.keys(rest)
  if (keys.length !== 1) return { label: label ?? "?", status: "fail", detail: `an expectation has exactly one grader, got: ${keys.join(", ") || "none"}` }
  const [kind] = keys
  const spec = rest[kind]
  const tag = label ?? kind
  if (only && !only.includes(trace.harness)) return { label: tag, status: "skip", detail: `only for ${only.join(", ")}` }
  if (except && except.includes(trace.harness)) return { label: tag, status: "skip", detail: `not for ${trace.harness}` }
  let result
  if (kind === "all_of" || kind === "any_of") {
    const parts = await Promise.all(spec.map((e) => evaluate(e, trace, context)))
    const live = parts.filter((p) => p.status !== "skip")
    const ok = kind === "all_of" ? live.every((p) => p.status === "pass") : live.some((p) => p.status === "pass")
    result = live.length === 0 ? skip("every part skipped") : ok ? pass(parts.map((p) => `${p.label}:${p.status}`).join(" ")) : fail(parts.map((p) => `${p.label}:${p.status}${p.detail ? ` (${p.detail})` : ""}`).join("; "))
  } else if (kind === "not") {
    const inner = await evaluate(spec, trace, context)
    result = inner.status === "skip" ? inner : inner.status === "pass" ? fail("the negated expectation held") : pass()
  } else if (kind === "judge") result = await judgeCall(trace, spec, context)
  else if (GRADERS[kind]) result = GRADERS[kind](trace, spec ?? {})
  else result = fail(`unknown grader ${kind}`)
  return { label: tag, ...result }
}

export const GRADER_NAMES = [...Object.keys(GRADERS), ...COMBINATORS, "judge"]
