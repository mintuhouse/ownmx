export function randomName() {
  return (
    "mx-" +
    Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")
  )
}
export function reviewUrl(dashboard, domain, name) {
  if (!/^https:\/\/[a-z0-9.-]+(:[0-9]+)?\/?$/i.test(dashboard) || !URL.canParse(dashboard))
    return null
  const host = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
  if (
    !host.test(new URL(dashboard).hostname) ||
    name.length + domain.length + 1 > 254 ||
    !host.test(domain) ||
    !/^mx-[0-9a-f]{16}$/.test(name)
  )
    return null
  return new URL(dashboard).origin + "/#new=" + name + "@" + domain
}
