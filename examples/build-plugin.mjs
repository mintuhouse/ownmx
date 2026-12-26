import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { validDomain } from "../src/address.ts"

const origin = process.argv[2]
const url = URL.canParse(origin) ? new URL(origin) : null
if (
  process.argv.length !== 3 ||
  url?.protocol !== "https:" ||
  url.origin !== origin ||
  !validDomain(url.hostname)
) {
  console.error("Usage: node examples/build-plugin.mjs https://your-worker.example")
  process.exit(1)
}

const source = new URL("./plugin/", import.meta.url)
const target = new URL("../dist/ownmx-plugin/", import.meta.url)
const manifest = ".codex-plugin/plugin.json"
const config = readFileSync(new URL(".mcp.json", source), "utf8")
mkdirSync(new URL(".codex-plugin/", target), { recursive: true })
copyFileSync(new URL(manifest, source), new URL(manifest, target))
writeFileSync(new URL(".mcp.json", target), config.replaceAll("https://ownmx.example", origin))
