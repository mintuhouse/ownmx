import { readFileSync } from "node:fs"

// Check only the button template's DB binding before fetching Wrangler or migrating.
const databases = readFileSync("wrangler.toml", "utf8")
  .replace(/^[ \t]+/gm, "")
  .split(/(?=^\[)/m)
  .filter(
    (block) =>
      block.startsWith("[[d1_databases]]") && /^binding\s*=\s*(["'])DB\1\s*(?:#.*)?$/m.test(block),
  )
const id = databases[0]?.match(/^database_id\s*=\s*(["'])([^"']+)\1\s*(?:#.*)?$/m)?.[2] ?? ""
if (
  databases.length !== 1 ||
  !/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)
) {
  console.error("Missing or invalid D1 ID for DB in wrangler.toml. See docs/deploy.md.")
  process.exitCode = 1
}
