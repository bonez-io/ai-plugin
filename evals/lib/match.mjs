// Argument matching for graders. An expectation value matches an actual value when:
//   a plain scalar          equals it (strings compare case-insensitively after trimming)
//   { regex, flags? }       the actual value, as text, matches
//   { contains }            the actual value, as text, contains it (case-insensitive)
//   { any: [...] }          any of the alternatives matches
//   { exists: true }        the key is present
//   an object               every listed key matches (extra keys are fine)
//   a list                  every listed item matches some item of the actual list
export function matches(expected, actual) {
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    if ("regex" in expected) return new RegExp(expected.regex, expected.flags ?? "i").test(text(actual))
    if ("contains" in expected) return text(actual).toLowerCase().includes(String(expected.contains).toLowerCase())
    if ("any" in expected) return expected.any.some((alt) => matches(alt, actual))
    if ("exists" in expected) return (actual !== undefined) === Boolean(expected.exists)
    if (actual === null || typeof actual !== "object") return false
    return Object.entries(expected).every(([k, v]) => matches(v, actual[k]))
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every((e) => actual.some((a) => matches(e, a)))
  }
  if (typeof expected === "string") return typeof actual === "string" && actual.trim().toLowerCase() === expected.trim().toLowerCase()
  return expected === actual
}

export function text(value) {
  if (value === undefined || value === null) return ""
  return typeof value === "string" ? value : JSON.stringify(value)
}
