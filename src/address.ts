// Deliberately limited to ASCII dot-atoms and public DNS names.
export function validDomain(domain: string): boolean {
  return (
    domain.length <= 253 &&
    domain.includes(".") &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
}

export function validAddress(value: string): boolean {
  const [local = "", domain, ...extra] = value.split("@")
  return (
    value.length <= 254 &&
    extra.length === 0 &&
    !!domain &&
    validDomain(domain) &&
    local.length <= 64 &&
    local.split(".").every((part) => /^[a-z0-9_+%-]+$/i.test(part))
  )
}
