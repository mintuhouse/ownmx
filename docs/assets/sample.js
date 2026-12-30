// Shared by the public playground and the offline CLI. Only fictional aliases.
export const domain = "northpine.example"
export const aliases = [
  { name: "hello", enabled: true },
  { name: "shop", enabled: true },
  { name: "orders", enabled: true },
  { name: "shop-old", enabled: false },
]
export const rules = [
  { kind: "wildcard", pattern: "shop-*", target: "shop" },
  { kind: "regex", pattern: "^order-[0-9]+$", target: "orders" },
  { kind: "catchall", pattern: "*", target: "hello" },
]
export const samples = ["hello", "shop-old", "shop-launch", "order-1042", "mystery"]
