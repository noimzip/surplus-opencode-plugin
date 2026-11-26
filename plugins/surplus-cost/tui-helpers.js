import { defaults, sorts, fields } from "./display.js"

export const RPC_TIMEOUT_MS = 15_000

export function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("rpc timeout")), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function normalizeSettings(raw) {
  const out = { ...defaults }
  if (typeof raw?.sort === "string" && Object.hasOwn(sorts, raw.sort)) out.sort = raw.sort
  for (const key of Object.keys(fields)) {
    if (typeof raw?.[key] === "boolean") out[key] = raw[key]
  }
  return out
}

export function marketFallbackText(markets, sessionID, marketsError) {
  if (!sessionID) return "No active session"
  if (marketsError) return markets ? "Market data unavailable (stale)" : "Market data unavailable (error)"
  if (markets && markets.rows.length === 0) return "No enabled surplus models"
  return "Loading market data"
}
