// The write gate's question (hooks/gate-write.sh): is the folder this tool call runs in a checkout of a
// repository the signed-in Bonez organization does not have? Reads the host's hook payload on stdin. When it
// is, prints the reason to refuse with, as the body of a JSON string (escaped, no quotes, one line); otherwise
// prints nothing. Anything that cannot be told prints nothing, and the gate asks as before.
import { readFileSync } from "node:fs"
import { folderVerdict } from "./lib/system-model.mjs"

// Under the gate's own 5-second limit, with room for Node to start.
const DEADLINE_MS = 3_000

function folderOf(event) {
  const roots = Array.isArray(event?.workspace_roots) ? event.workspace_roots : []
  const dir = typeof event?.cwd === "string" && event.cwd ? event.cwd : roots.find((r) => typeof r === "string" && r)
  return dir || process.env.CURSOR_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || undefined
}

try {
  const event = JSON.parse(readFileSync(0, "utf8") || "{}")
  let timer
  const verdict = await Promise.race([
    folderVerdict(folderOf(event)),
    new Promise((resolve) => { timer = setTimeout(() => resolve({}), DEADLINE_MS) }),
  ]).finally(() => clearTimeout(timer))
  if (verdict?.inOrg === false) {
    const who = verdict.org ? `${verdict.org}'s Bonez` : "the signed-in Bonez organization"
    const reason = `Bonez refused this write: this folder is a checkout of ${verdict.repo}, which is not one of the ` +
      `repositories of ${who}, so it would be saved into another organization. If ${verdict.repo} belongs there, ` +
      "an admin connects it in Bonez first."
    process.stdout.write(JSON.stringify(reason).slice(1, -1))
  }
} catch {
  // A malformed payload or a lookup failure: no verdict, the gate asks as before.
}
process.exit(0)
