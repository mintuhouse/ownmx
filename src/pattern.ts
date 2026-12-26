import { validAddress } from "./address.ts"

type Test = (char: string) => boolean
type State = { next: State[]; test?: Test }
type Build = (end: State) => State

function invalid(): never {
  throw new SyntaxError("Unsupported route pattern")
}

function valid(local: string) {
  return typeof local === "string" && local.length <= 64 && validAddress(local + "@example.org")
}

// Compile a small regular language to a Thompson NFA. Each state consumes one
// character or branches without consuming input. No user text runs as JS regex.
function parse(source: string) {
  let index = 0
  let budget = 512
  const peek = () => source.charAt(index)
  function take(text: string) {
    if (!source.startsWith(text, index)) return false
    index += text.length
    return true
  }

  function character(): string | Test {
    if (take("\\")) {
      if (take("d")) return (c) => /[0-9]/.test(c)
      if (take("w")) return (c) => /[a-z0-9_]/.test(c)
      if (!/[.+%-]/.test(peek())) invalid()
    } else if (!/[a-z0-9_+%.-]/i.test(peek())) invalid()
    return source.charAt(index++)
  }

  function characterClass(): Test {
    const negate = take("^")
    const tests: Test[] = []
    while (!take("]")) {
      const left = character()
      if (peek() === "-" && source.charAt(index + 1) !== "]") {
        index++
        const right = character()
        if (typeof left !== "string" || typeof right !== "string" || left > right) invalid()
        tests.push(
          (c) => (left <= c && c <= right) || (left <= c.toUpperCase() && c.toUpperCase() <= right),
        )
      } else {
        tests.push(typeof left === "string" ? (c) => c === left.toLowerCase() : left)
      }
    }
    if (!tests.length) invalid()
    return (c) => tests.some((test) => test(c)) !== negate
  }

  function atom(): Build {
    if (take("(")) {
      take("?:")
      const group = expression()
      if (!take(")")) invalid()
      return group
    }
    if (/[+*?]/.test(peek())) invalid()
    const part = take("[") ? characterClass() : take(".") ? () => true : character()
    const test: Test = typeof part === "string" ? (c) => c === part.toLowerCase() : part
    return (end) => {
      if (--budget < 0) invalid()
      return { test, next: [end] }
    }
  }

  function count() {
    const start = index
    while (/[0-9]/.test(peek())) index++
    const n = Number(source.slice(start, index))
    if (start === index || n > 64) invalid()
    return n
  }

  function repeat(part: Build): Build {
    let min = 0,
      max = Infinity
    if (take("+")) min = 1
    else if (take("?")) max = 1
    else if (take("{")) {
      min = count()
      max = take(",") ? (peek() === "}" ? Infinity : count()) : min
      if (!take("}") || max < min) invalid()
    } else if (!take("*")) return part
    return (end) => {
      if (max === Infinity) {
        const loop: State = { next: [end] }
        loop.next.push(part(loop))
        end = loop
      } else {
        for (let i = min; i < max; i++) end = { next: [end, part(end)] }
      }
      for (let i = 0; i < min; i++) end = part(end)
      return end
    }
  }

  // Count expanded terms, including empty repetitions, before building them.
  // This also bounds nested counted groups such as (a{64}){64}.
  function expression(): Build {
    const choices: Build[][] = []
    do {
      const terms: Build[] = []
      while (peek() && !")|$".includes(peek())) terms.push(repeat(atom()))
      if (!terms.length) invalid()
      choices.push(terms)
    } while (take("|"))
    return (end) => ({
      next: choices.map((terms) => {
        budget -= terms.length
        if (budget < 0) invalid()
        return terms.reduceRight((next, build) => build(next), end)
      }),
    })
  }

  take("^")
  const build = expression()
  take("$")
  if (peek()) invalid()
  const accept: State = { next: [] }
  const start = build(accept)
  return (local: string) => {
    let active = new Set([start])
    for (let i = 0; ; i++) {
      // Set iteration visits newly inserted states once, even for empty cycles.
      const next = new Set<State>()
      for (const state of active) {
        if (!state.test) for (const child of state.next) active.add(child)
        else if (i < local.length && state.test(local.charAt(i))) {
          for (const child of state.next) next.add(child)
        }
      }
      if (i === local.length) return active.has(accept)
      if (!next.size) return false
      active = next
    }
  }
}

export function compilePattern(kind: string, pattern: string): ((local: string) => boolean) | null {
  if (typeof pattern !== "string" || !pattern || pattern.length > 128 || pattern.includes("@"))
    return null
  if (kind === "catchall") return pattern === "*" ? valid : null
  if (kind === "wildcard") {
    if (!/^[a-z0-9_+%.*?-]+$/i.test(pattern) || !/[*?]/.test(pattern) || /^\*+$/.test(pattern))
      return null
    pattern = pattern.replace(/[.+]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")
  } else if (kind !== "regex") return null
  try {
    const match = parse(pattern)
    return (local) => valid(local) && match(local.toLowerCase())
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}
