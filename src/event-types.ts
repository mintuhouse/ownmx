export const eventNames = [
  "mail.forwarded",
  "mail.failed",
  "mail.submitted",
  "alias.changed",
] as const

export interface RouteEvent {
  eventId: string
  name: (typeof eventNames)[number]
  timestamp: string
  data: { alias: string; action: string; succeeded: number; failed: number }
  cursor: null
}
