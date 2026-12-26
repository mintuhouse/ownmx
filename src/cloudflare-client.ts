import { validAddress } from "./address.ts"
import { isObject, readText } from "./json.ts"

type Row = Record<string, unknown>

export function workerName(hostname: string) {
  return /^([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/.exec(hostname)?.[1]
}

export function isCloudflareId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/i.test(value)
}

// One delegated operation shares a deadline, including all pages and DNS retries.
export function cloudflare(token: string, timeout = 60000) {
  const signal = AbortSignal.timeout(timeout)

  async function request(method: "GET" | "POST" | "DELETE", path: string, body?: object) {
    const response = await fetch("https://api.cloudflare.com/client/v4/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json",
        ...(body && { "Content-Type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "manual",
      signal,
    })
    const data: unknown = JSON.parse((await readText(response, 1048576)) ?? "")
    if (!response.ok || !isObject(data) || data.success !== true) throw new Error("Cloudflare API")
    return data
  }

  // Never infer that a resource is absent from an incomplete inventory.
  async function pages(path: string, query: URLSearchParams): Promise<Row[] | null> {
    const rows: Row[] = []
    const exactZone = path === "zones" && query.has("name")
    let total: number | undefined
    for (let page = 1; page <= 20; page++) {
      query.set("page", String(page))
      // oxlint-disable-next-line no-await-in-loop -- Verify each page before continuing.
      const { result, result_info: info } = await request("GET", path + "?" + query.toString())
      if (!Array.isArray(result) || !result.every(isObject)) return null
      // Email Sending lists the whole zone. Exact zone lookups can also omit totals.
      if (page === 1 && info === undefined && path.endsWith("/email/sending/subdomains"))
        return result
      if (result.length > 50) return null
      if (exactZone && info === undefined) return result
      if (
        !isObject(info) ||
        info.page !== page ||
        typeof info.total_count !== "number" ||
        !Number.isSafeInteger(info.total_count) ||
        info.total_count < 0 ||
        info.total_count > 1000 ||
        (total !== undefined && total !== info.total_count) ||
        (info.count !== undefined && info.count !== result.length)
      )
        return null
      total = info.total_count
      rows.push(...result)
      if (
        rows.length === total &&
        (info.total_pages === undefined ||
          info.total_pages === page ||
          (!total && info.total_pages === 0))
      )
        return rows
      // Routing lists can explicitly declare a final empty page.
      if (
        exactZone ||
        !result.length ||
        rows.length > total ||
        (path === "zones" && rows.length === total)
      )
        break
    }
    return null
  }

  async function list(path: string, filters: Record<string, string> = {}) {
    const query = new URLSearchParams({ ...filters, per_page: "50" })
    const rows = await pages(path, query)
    if (rows) return rows
    // DNS totals can lag immediately after a write. Retry only incomplete
    // reads, always restarting at page one. Never replay mutations.
    if (path.endsWith("/dns_records")) {
      for (const delay of [500, 1500]) {
        // oxlint-disable-next-line no-await-in-loop -- Back off before the next read.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay)
        })
        // oxlint-disable-next-line no-await-in-loop -- Stop on the first complete inventory.
        const retry = await pages(path, query)
        if (retry) return retry
      }
    }
    throw new Error("Incomplete list")
  }

  function zones(account: string, name: string | null) {
    return list("zones", {
      "account.id": account,
      order: "name",
      match: "all",
      ...(name && { name }),
    })
  }

  // Only a confirmed empty lookup permits a read-only parent zone lookup.
  async function findZone(account: string, domain: string) {
    const result = await zones(account, domain)
    if (!result.length) return null
    const zone = result[0]
    if (
      result.length !== 1 ||
      !zone ||
      zone.name !== domain ||
      !isObject(zone.account) ||
      zone.account.id !== account ||
      !isCloudflareId(zone.id)
    )
      return undefined
    return {
      id: zone.id,
      path: "zones/" + zone.id + "/email/routing",
      active: zone.status === "active",
      full: zone.type === "full",
    }
  }

  async function verifiedInboxes(account: string) {
    const rows = await list("accounts/" + account + "/email/routing/addresses")
    const inboxes = new Map<string, string>()
    for (const { email, verified } of rows) {
      if (
        typeof email === "string" &&
        validAddress(email) &&
        typeof verified === "string" &&
        Number.isFinite(Date.parse(verified))
      )
        inboxes.set(email.toLowerCase(), email)
    }
    return inboxes
  }
  return {
    get: async (path: string) => (await request("GET", path)).result,
    post: async (path: string, body: object) => (await request("POST", path, body)).result,
    remove: async (path: string, body?: object) => (await request("DELETE", path, body)).result,
    list,
    zones,
    findZone,
    verifiedInboxes,
  }
}
