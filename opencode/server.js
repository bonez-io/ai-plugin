import { captureOpenCode, takeHealthNotices } from "../bin/bonez-session-sync.mjs"
import { backfillOpenCode } from "./backfill.js"
import { delegation } from "./delegation.js"
import { registerContent } from "./content.js"
import { registerMcp } from "./mcp.js"
import { registerOnboarding } from "./onboarding.js"
import { registerSystemModel } from "./system-model.js"

const BACKFILL_DELAY_MS = 20_000

export default {
  id: "bonez",
  async setup(ctx) {
    await registerMcp(ctx)
    await registerContent(ctx)
    await registerSystemModel(ctx)
    let capturePaused = false
    await registerOnboarding(ctx, () => capturePaused, takeHealthNotices)
    const controller = new AbortController()
    const { signal } = controller
    const childReceipts = new Map()
    const events = ctx.event.subscribe({
      types: ["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"],
      signal,
    })
    const running = (async () => {
      for await (const event of events) {
        if (signal.aborted || (event.location && event.location.directory !== ctx.location.directory)) continue
        try {
          let session = await ctx.session.get({ sessionID: event.data.sessionID })
          // A child can finish after the root's final turn. Refresh the root, never upload the child.
          for (let i = 0; i < 8 && session.parentID && !session.fork &&
              session.location?.directory === ctx.location.directory; i++) {
            session = await ctx.session.get({ sessionID: session.parentID })
          }
          if (session.location?.directory !== ctx.location.directory || session.parentID) continue
          capturePaused = false
          await captureOpenCode(session, () => ctx.session.context({ sessionID: session.id }),
            records => delegation(session, records, async sessionID => ({
              info: await ctx.session.get({ sessionID }), readMessages: () => ctx.session.context({ sessionID }),
            }), childReceipts), () => { capturePaused = true })
        } catch {
          console.warn("Bonez: could not capture a completed OpenCode turn.")
        }
      }
    })().catch(() => { if (!signal.aborted) console.warn("Bonez: OpenCode event stream ended unexpectedly.") })
    const backfill = scheduleBackfill(ctx, signal)
    return async () => { controller.abort(); await Promise.allSettled([running, backfill]) }
  },
}

// The project's sessions of the last 14 days, from the OpenCode CLI (`session list`, `session export`; the database
// is never opened), shortly after start. What was sent is remembered per session, so a start with nothing new
// costs one `session list`.
async function scheduleBackfill(ctx, signal) {
  try {
    await new Promise(resolve => {
      const timer = setTimeout(resolve, BACKFILL_DELAY_MS)
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
    })
    if (signal.aborted) return
    await backfillOpenCode({ directory: ctx.location.directory, store: ctx.storage })
  } catch {
    /* optional: the next start tries again */
  }
}
