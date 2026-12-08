// A small YAML reader for the eval cases, so the evals need no dependency. It reads the subset the cases use:
// block maps and sequences by indentation, `- key: value` items, flow lists and maps on one line, quoted and plain
// scalars, `|` and `>` block scalars, and `#` comments. Anchors, tags, multi-document files and multi-line flow
// collections are refused with an error that names the line.

function fail(n, msg) {
  throw new Error(`yaml line ${n + 1}: ${msg}`)
}

function stripComment(s) {
  let quote = ""
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = ""
    } else if (c === '"' || c === "'") {
      if (i === 0 || /[\s[{,:]/.test(s[i - 1])) quote = c
    } else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i)
    }
  }
  return s
}

function scalar(raw) {
  const s = raw.trim()
  if (s === "" || s === "~" || s === "null") return null
  if (s === "true") return true
  if (s === "false") return false
  if (/^-?\d+$/.test(s)) return Number(s)
  if (/^-?\d*\.\d+$/.test(s)) return Number(s)
  if (s[0] === '"') {
    try {
      return JSON.parse(s)
    } catch {
      throw new Error(`bad double-quoted string: ${s}`)
    }
  }
  if (s[0] === "'") {
    if (s.at(-1) !== "'" || s.length < 2) throw new Error(`bad single-quoted string: ${s}`)
    return s.slice(1, -1).replace(/''/g, "'")
  }
  return s
}

// Flow collections: [a, b] and {k: v}, nested, on one line.
function flow(text) {
  let i = 0
  const ws = () => {
    while (i < text.length && /\s/.test(text[i])) i++
  }
  const value = () => {
    ws()
    if (text[i] === "[") {
      i++
      const out = []
      ws()
      while (text[i] !== "]") {
        out.push(value())
        ws()
        if (text[i] === ",") i++
        else if (text[i] !== "]") throw new Error(`expected , or ] in ${text}`)
        ws()
      }
      i++
      return out
    }
    if (text[i] === "{") {
      i++
      const out = {}
      ws()
      while (text[i] !== "}") {
        const k = token(":")
        if (text[i] !== ":") throw new Error(`expected : in ${text}`)
        i++
        out[String(scalar(k))] = value()
        ws()
        if (text[i] === ",") i++
        else if (text[i] !== "}") throw new Error(`expected , or } in ${text}`)
        ws()
      }
      i++
      return out
    }
    return scalar(token(",]}"))
  }
  const token = (stops) => {
    ws()
    const start = i
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i++]
      while (i < text.length && text[i] !== q) i += text[i] === "\\" && q === '"' ? 2 : 1
      i++
      return text.slice(start, i)
    }
    while (i < text.length && !stops.includes(text[i])) i++
    return text.slice(start, i)
  }
  const out = value()
  ws()
  if (i < text.length) throw new Error(`trailing text in flow value: ${text}`)
  return out
}

function inline(raw) {
  const s = raw.trim()
  if (s[0] === "[" || s[0] === "{") return flow(s)
  return scalar(s)
}

// A `key: value` split on the first `: ` (or a trailing `:`), honouring a quoted key.
function splitKey(s) {
  let i = 0
  if (s[0] === '"' || s[0] === "'") {
    const q = s[0]
    i = 1
    while (i < s.length && s[i] !== q) i += s[i] === "\\" && q === '"' ? 2 : 1
    i++
    if (s[i] !== ":" || (i + 1 < s.length && s[i + 1] !== " ")) return null
    return [String(scalar(s.slice(0, i))), s.slice(i + 1)]
  }
  const m = s.match(/^([^\s:#[\]{},][^:]*?):(?:\s+(.*))?$/)
  if (!m) return null
  return [m[1].trim(), m[2] ?? ""]
}

export function parseYaml(source) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n")
  const items = []
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n]
    if (/^\t/.test(raw)) fail(n, "tabs are not allowed for indentation")
    items.push({ n, raw })
  }
  let pos = 0

  const blank = (l) => stripComment(l.raw).trim() === ""
  const skip = () => {
    while (pos < items.length && blank(items[pos])) pos++
  }
  const indentOf = (l) => l.raw.match(/^ */)[0].length

  function blockScalar(style, parentIndent) {
    const out = []
    let indent = -1
    while (pos < items.length) {
      const l = items[pos]
      if (l.raw.trim() === "") {
        out.push("")
        pos++
        continue
      }
      const ind = indentOf(l)
      if (ind <= parentIndent) break
      if (indent < 0) indent = ind
      if (ind < indent) break
      out.push(l.raw.slice(indent))
      pos++
    }
    while (out.length && out.at(-1) === "") out.pop()
    if (style[0] === ">") {
      const folded = []
      for (const line of out) {
        if (line === "") folded.push("\n")
        else folded.push(folded.length && !folded.at(-1).endsWith("\n") ? " " + line : line)
      }
      return folded.join("") + "\n"
    }
    return out.join("\n") + "\n"
  }

  function valueAfter(rest, indent, n) {
    const body = stripComment(rest).trim()
    if (/^[|>][+-]?$/.test(body)) {
      const text = blockScalar(body, indent)
      return body.endsWith("-") ? text.replace(/\n$/, "") : text
    }
    if (body === "") {
      skip()
      if (pos < items.length) {
        const next = items[pos]
        const ind = indentOf(next)
        const isSeq = /^- |^-$/.test(next.raw.trim())
        if (ind > indent || (isSeq && ind === indent)) return block(ind)
      }
      return null
    }
    if (/^[&*!]/.test(body)) fail(n, "anchors and tags are not supported")
    try {
      return inline(body)
    } catch (e) {
      return fail(n, e.message)
    }
  }

  function block(indent) {
    skip()
    const first = items[pos]
    if (!first) return null
    return /^- |^-$/.test(first.raw.trim()) ? sequence(indent) : mapping(indent)
  }

  function sequence(indent) {
    const out = []
    for (;;) {
      skip()
      const l = items[pos]
      if (!l || indentOf(l) !== indent || !/^- |^-$/.test(l.raw.trim())) break
      const after = stripComment(l.raw.trim().slice(1)).replace(/^\s/, "")
      const childIndent = indent + 2 + (after.length - after.trimStart().length)
      const text = after.trimStart()
      pos++
      if (text === "") {
        skip()
        out.push(pos < items.length && indentOf(items[pos]) > indent ? block(indentOf(items[pos])) : null)
      } else if (!/^[[{"']/.test(text) && splitKey(text)) {
        // `- key: value` opens a map whose later keys sit at childIndent: put the first line back as one.
        items.splice(pos, 0, { n: l.n, raw: " ".repeat(childIndent) + text })
        out.push(mapping(childIndent))
      } else {
        out.push(valueAfter(text, indent, l.n))
      }
    }
    return out
  }

  function mapping(indent) {
    const out = {}
    for (;;) {
      skip()
      const l = items[pos]
      if (!l) break
      const ind = indentOf(l)
      if (ind < indent) break
      if (ind > indent) fail(l.n, "unexpected indentation")
      const text = stripComment(l.raw).trim()
      if (/^- |^-$/.test(text)) break
      const kv = splitKey(text)
      if (!kv) fail(l.n, `expected "key: value", got: ${text}`)
      if (Object.hasOwn(out, kv[0])) fail(l.n, `duplicate key ${kv[0]}`)
      pos++
      out[kv[0]] = valueAfter(kv[1], indent, l.n)
    }
    return out
  }

  skip()
  if (pos >= items.length) return null
  if (items[pos].raw.trim() === "---") pos++
  const result = block(indentOf(items[pos] ?? { raw: "" }))
  skip()
  if (pos < items.length) fail(items[pos].n, "unexpected content")
  return result
}
