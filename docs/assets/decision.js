import { compilePattern } from "./matcher.js"
import { aliases, rules } from "./sample.js"

const valid = compilePattern("catchall", "*")
const matchers = rules.map((rule) => compilePattern(rule.kind, rule.pattern))

export function decide(input, catchAll) {
  const name = input.trim().toLowerCase()
  if (!valid(name))
    return {
      kind: "invalid",
      description:
        "Enter up to 64 characters before the @. Use letters, numbers, underscores, plus signs, percent signs or hyphens. Use single dots between words.",
    }
  const exact = aliases.find((alias) => alias.name === name)
  if (exact)
    return exact.enabled
      ? {
          kind: "exact",
          target: exact.name,
          description: "Exact alias. OwnMX checks it before any pattern.",
        }
      : {
          kind: "paused",
          description: "This exact alias is paused. No wildcard or catch-all can pick up its mail.",
        }
  const hit = rules.find(
    (rule, index) => (catchAll || rule.kind !== "catchall") && matchers[index](name),
  )
  if (!hit)
    return {
      kind: "none",
      description:
        "No alias or pattern matches. Turn on the catch-all to route unknown names to hello.",
    }
  const description =
    hit.kind === "catchall"
      ? "No exact alias or pattern matches. The catch-all sends the rest to hello."
      : (hit.kind === "regex" ? "Regex " : "Wildcard ") +
        hit.pattern +
        " matches. Mail goes to the " +
        hit.target +
        " alias."
  return { kind: hit.kind, description, target: hit.target }
}
