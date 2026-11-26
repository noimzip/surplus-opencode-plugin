// Pure formatting helpers extracted from tui.tsx so they are testable by
// node:test without a TUI runtime. Behavior is byte-identical to the
// original tui.tsx implementations.

import { defaults, sorts, validDiscount } from "./display.js"

const MICRO_PER_USD = 1_000_000

function mutedColor(theme) {
  return theme?.text?.muted ?? theme?.muted
}

function errorColor(theme) {
  return theme?.text?.error ?? theme?.error ?? theme?.status?.error ?? theme?.text?.danger ?? theme?.danger ?? mutedColor(theme)
}

function discountColor(theme, discount) {
  if (!validDiscount(discount)) {
    return mutedColor(theme)
  }
  if (discount > 95) {
    return theme?.text?.success ?? theme?.success ?? theme?.status?.success ?? theme?.text?.accent ?? theme?.accent ?? theme?.text?.primary
  }
  if (discount >= 90) {
    return theme?.text?.warning ?? theme?.warning ?? theme?.status?.warning ?? theme?.text?.secondary ?? mutedColor(theme)
  }
  return errorColor(theme)
}

function formatSessionCost(value, sessionID, sessionError) {
  if (!sessionID) return "Surplus cost: No active session"
  if (!value) return sessionError ? "Surplus cost: Unavailable (error)" : "Surplus cost: Loading"
  const stale = sessionError ? " [stale]" : ""
  if (!value.settled && !value.pending) return `Surplus cost: None recorded${stale}`
  const pendingText = value.pending ? ` / ${value.pending} pending` : ""
  const costLine = `Surplus cost: $${(value.micro / MICRO_PER_USD).toFixed(6)} (${value.settled} settled${pendingText})${stale}`
  let directLine = "vs. direct: Unknown"
  if (value.compared > 0 && value.directMicro > 0) {
    const pct = (1 - value.comparedMicro / value.directMicro) * 100
    const comparison = pct >= 0
      ? `${Math.max(0, pct).toFixed(1)}% saved`
      : `${Math.abs(pct).toFixed(1)}% higher`
    const suffix = value.compared < value.settled ? ` (${value.compared}/${value.settled})` : ""
    directLine = `vs. direct: ${comparison}${suffix}`
  }
  return `${costLine}\n${directLine}`
}

function formatUpdatedTime(updated) {
  if (typeof updated !== "number" || !Number.isFinite(updated) || updated <= 0) return undefined
  return new Date(updated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
}

function formatMarketsHeader(settings, markets, marketsError) {
  const lines = []
  if (settings.balance) {
    const balance = markets?.balance
    const balanceText = typeof balance === "number" && Number.isFinite(balance)
      ? `$${(balance / MICRO_PER_USD).toFixed(4)}`
      : "Unknown"
    lines.push(`\nBalance: ${balanceText}`)
  }
  lines.push("Surplus Max Discount (USD/1M)")
  lines.push(sorts[settings.sort] ?? sorts.discount)
  const updatedText = formatUpdatedTime(markets?.updated)
  if (updatedText) {
    lines.push(`Updated ${updatedText}${marketsError ? " (stale)" : ""}`)
  } else if (marketsError) {
    lines.push("Market refresh failed")
  }
  if (settings.estimates) lines.push("Est. assumes all-in or all-out")
  return lines.join("\n")
}

function marketFallbackText(markets, sessionID, marketsError) {
  if (markets && markets.rows.length === 0) return "No enabled surplus models"
  if (!sessionID) return "No active session"
  if (marketsError) return "Market data unavailable (error)"
  return "Loading market data"
}

export {
  MICRO_PER_USD,
  mutedColor,
  errorColor,
  discountColor,
  formatSessionCost,
  formatUpdatedTime,
  formatMarketsHeader,
  marketFallbackText,
}
