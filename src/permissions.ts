import type { Provider } from "./delivery.ts"

// Null means preserve the current database value in the same UPDATE. An old
// client editing a destination must never undo an administrator's revocation.
export function sendingPermissions(
  input: Record<string, unknown>,
  provider: Provider | null,
  creating: boolean,
) {
  const { sendApi, sendSmtp } = input
  if (
    (sendApi !== undefined && typeof sendApi !== "boolean") ||
    (sendSmtp !== undefined && typeof sendSmtp !== "boolean") ||
    (!provider && (sendApi || sendSmtp))
  )
    return null
  if (!provider) return { api: 0, smtp: 0 }
  // Legacy POST clients only select a provider. For new clients choosing a
  // single channel, the unselected channel starts disabled.
  const omitted = creating ? Number(sendApi === undefined && sendSmtp === undefined) : null
  return {
    api: sendApi === undefined ? omitted : Number(sendApi),
    smtp: sendSmtp === undefined ? omitted : Number(sendSmtp),
  }
}
