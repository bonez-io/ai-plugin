// A recognizer, not a shell parser. The adapter must first pair a completed tool call and its own result.
// A receipt is never inferred from chat text or from an unverified exit status.
const URL_LINE = /^https:\/\/github\.com\/([a-zA-Z0-9-]{1,39}\/[\w.-]{1,100})\/pull\/([1-9]\d{0,9})\r?$/gm
const CREATE = /\bgh\s+pr\s+create\b/

export function creation({ command, output, exit, truncated }) {
  if (exit !== 0 || typeof command !== "string" || !CREATE.test(command) || /--dry-run/.test(command)) return
  const ambiguous = { ambiguous: true }
  if (truncated || typeof output !== "string") return ambiguous
  const match = command.trim().match(/^gh[ \t]+pr[ \t]+create[ \t]+([^\n\r]*)$/)
  if (!match) return ambiguous
  const args = match[1].replace(/\s+(?:2>&1\s*)?\|\s*tail\s+-(?:n\s+)?[1-9]\d*\s*$/, "")
  if (/[;&|`<>]|\$\(/.test(args)) return ambiguous
  // Ignore quoted values (a title or body might itself mention a repository option).
  const options = args.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " ")
  if (/['"\\]/.test(options)) return ambiguous
  const repos = [...options.matchAll(/(?:^|\s)(?:--repo|-R)[ =]([\w.-]+\/[\w.-]+)(?=\s|$)/g)]
  if (repos.length !== 1) return ambiguous
  const hits = [...output.matchAll(URL_LINE)]
  if (hits.length !== 1 || hits[0][1].toLowerCase() !== repos[0][1].toLowerCase()) return ambiguous
  return { key: `${hits[0][1]}#${hits[0][2]}` }
}
