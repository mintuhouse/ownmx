import { randomBytes } from "node:crypto"
import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { validDomain } from "../src/address.ts"

const usage =
  "For interactive setup, run one of these commands in a terminal.\n" +
  "  node scripts/init.mjs --discover\n" +
  "  node scripts/init.mjs --headless\n" +
  "Usage: node scripts/init.mjs <domain|--discover> <D1 UUID> <https://worker.account.workers.dev> [--headless]"

export async function setupConfig(args, input = process.stdin, output = process.stderr) {
  const [mode] = args
  if (args.length !== 1 || !["--discover", "--headless"].includes(mode)) return config(args)
  if (!input.isTTY || !output.isTTY) throw new Error(usage)

  const terminal = createInterface({ input, output })
  const lines = terminal[Symbol.asyncIterator]()
  terminal.on("SIGINT", () => terminal.close())
  async function ask(prompt) {
    terminal.setPrompt(prompt + ": ")
    if (!terminal.closed) terminal.prompt()
    const { value, done } = await lines.next()
    if (done || !value.trim()) throw new Error("Setup cancelled. No files were created.")
    return value.trim()
  }
  try {
    const domain = mode === "--headless" ? await ask("Initial mail domain") : mode
    const id = await ask("D1 database UUID")
    const origin = await ask("Worker HTTPS origin (no trailing slash)")
    return config([domain, id, origin, mode === "--headless" ? mode : undefined])
  } finally {
    terminal.close()
  }
}

function config([domain, id, origin, flag, ...extra]) {
  if (extra.length || (flag !== undefined && flag !== "--headless") || !origin)
    throw new Error(usage)
  if (domain === "--discover" && flag)
    throw new Error("Choose an initial domain for a headless installation.")
  if (domain !== "--discover" && (!validDomain(domain) || !/\.[a-z][a-z0-9-]*$/i.test(domain)))
    throw new Error("Use one email domain without an address, wildcard or scheme.")
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
    throw new Error("Use the database UUID returned by wrangler d1 create ownmx.")
  const name = /^https:\/\/([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/.exec(origin)?.[1]
  if (!name || !validDomain(new URL(origin).hostname))
    throw new Error(
      "Use the exact https://worker.account.workers.dev origin without a trailing slash.",
    )

  // The checked-in template uses whole-line comments. Only copy public defaults.
  const file = new URL("../wrangler.example.jsonc", import.meta.url)
  const template = JSON.parse(readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""))
  return {
    name,
    main: template.main,
    compatibility_date: template.compatibility_date,
    triggers: template.triggers,
    assets: flag ? undefined : template.assets,
    d1_databases: [{ ...template.d1_databases[0], database_id: id.toLowerCase() }],
    vars: {
      DOMAINS: domain === "--discover" ? "" : domain.toLowerCase(),
      CF_ACCOUNT_ID: template.vars.CF_ACCOUNT_ID,
      // Empty enables only the ID lookup. A placeholder would disable even that.
      CF_ADMIN_ID: "",
      CF_CLIENT_ID: template.vars.CF_CLIENT_ID,
      CF_ADMIN_ORIGIN: origin,
      MCP_ORIGIN: origin,
      MCP_WEBHOOK_ORIGINS: "discover",
    },
  }
}

const paths = ["wrangler.jsonc", ".env.ownmx"]
const exists =
  "Setup stopped. Keep your existing wrangler.jsonc or .env.ownmx and configure manually."

function init(settings) {
  // Reserve both paths exclusively before generating or writing the secret.
  const opened = []
  try {
    for (const path of paths) opened.push(openSync(path, "wx", 0o600))
    writeFileSync(opened[0], JSON.stringify(settings, null, 2) + "\n")
    const secret = randomBytes(32).toString("hex")
    writeFileSync(
      opened[1],
      "OWNMX_ORIGIN=" + settings.vars.MCP_ORIGIN + "\nSESSION_SECRET=" + secret + "\n",
    )
  } catch (error) {
    for (const index of opened.keys()) unlinkSync(paths[index])
    throw new Error(
      error.code === "EEXIST" ? exists : "Setup failed. Check local file permissions.",
      { cause: error },
    )
  } finally {
    for (const fd of opened) closeSync(fd)
  }
}

if (import.meta.main && process.argv[2] === "--help") console.log(usage)
else if (import.meta.main) {
  try {
    if (paths.some((path) => lstatSync(path, { throwIfNoEntry: false }))) throw new Error(exists)
    const settings = await setupConfig(process.argv.slice(2))
    init(settings)
    console.log(
      [
        "Created wrangler.jsonc and .env.ownmx locally. Keep both private.",
        "Follow docs/cloudflare.md to create a private Cloudflare OAuth client.",
        "Register the callback " + settings.vars.CF_ADMIN_ORIGIN + "/api/cloudflare/callback",
        "Set CF_ACCOUNT_ID and CF_CLIENT_ID in wrangler.jsonc. Set CF_ADMIN_ID if you know your user ID.",
        "1. wrangler d1 migrations apply DB --remote --config wrangler.jsonc",
        "2. wrangler deploy --config wrangler.jsonc",
        "3. wrangler secret put SESSION_SECRET --config wrangler.jsonc",
        "   Enter only the SESSION_SECRET value from .env.ownmx at the prompt. Never upload the whole file.",
        "4. If CF_ADMIN_ID is blank, sign in as the owner at " +
          settings.vars.CF_ADMIN_ORIGIN +
          "/api/cloudflare/identify",
        "   Save your user ID as CF_ADMIN_ID in wrangler.jsonc. Access stays locked until you redeploy.",
        "   wrangler deploy --config wrangler.jsonc",
        ...(!settings.vars.DOMAINS
          ? ["5. Sign in at " + settings.vars.CF_ADMIN_ORIGIN + "/#domains and choose a domain."]
          : [
              "5. Open " + settings.vars.CF_ADMIN_ORIGIN + "/api/cli and sign in with Cloudflare.",
              "   Set OWNMX_SESSION in your shell to the short-lived CLI credential.",
              "6. OWNMX_ORIGIN=" +
                settings.vars.CF_ADMIN_ORIGIN +
                " node scripts/doctor.mjs " +
                settings.vars.DOMAINS,
            ]),
      ].join("\n"),
    )
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
