// Surplus reports charges as integer microdollars. Never infer a charge from a price.
export function validMicro(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return null
  const amount = Number(value)
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : null
}

export function affordableMtok(balance, price) {
  const funds = validMicro(balance)
  const rate = validMicro(price)
  return funds === null || rate === null || rate === 0 ? null : funds / rate
}

export function formatUsdMicro(micro) {
  const valid = validMicro(micro)
  return valid === null ? "?" : `$${(valid / 1e6).toFixed(4)}`
}

export function formatMtok(balance, micro) {
  const amount = affordableMtok(balance, micro)
  return amount === null ? "?" : amount.toFixed(2)
}

export function sortByVolume(rows) {
  return [...rows].sort((a, b) => {
    const av = validMicro(a.volume), bv = validMicro(b.volume)
    if (av === null) return bv === null ? 0 : 1
    if (bv === null) return -1
    return bv - av
  })
}

export function bestDiscountFloor(market) {
  const value = market?.depth?.best_live_discount_pct
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? Math.floor(value)
    : null
}

function finiteRank(offer) {
  const value = offer?.rank
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export function bestOffer(market) {
  if (!Array.isArray(market?.offers)) return null
  const eligible = market.offers.filter(
    (offer) =>
      offer &&
      offer.available === true &&
      offer.healthy === true &&
      typeof offer.discount_pct === "number" &&
      Number.isFinite(offer.discount_pct) &&
      offer.discount_pct >= 0 &&
      offer.discount_pct <= 100
  )
  eligible.sort((a, b) => {
    const byDiscount = b.discount_pct - a.discount_pct
    if (byDiscount !== 0) return byDiscount
    const ar = finiteRank(a)
    const br = finiteRank(b)
    // Rankless offers tie at 0 (never NaN); a concrete rank beats a missing one.
    if (ar === null && br === null) return 0
    if (ar === null) return 1
    if (br === null) return -1
    return ar - br
  })
  const offer = eligible[0]
  if (!offer) return null
  return {
    discount: offer.discount_pct,
    input: validMicro(offer.effective_input_per_1m),
    output: validMicro(offer.effective_output_per_1m),
    provider: typeof offer.provider === "string" ? offer.provider : "?",
    trusted: offer.trusted === true,
  }
}

export function settledMicro(row) {
  if (!row || !["accrued", "settled", "confirmed", "completed", "paid"].includes(row.settlement_status)) return null
  return validMicro(row.buyer_cost_micro)
}

export function summarize(records) {
  let micro = 0, settled = 0, pending = 0, directMicro = 0, comparedMicro = 0, compared = 0
  for (const record of records) {
    if (Number.isSafeInteger(record.micro) && record.micro >= 0) {
      micro += record.micro
      settled++
      if (Number.isSafeInteger(record.directMicro) && record.directMicro > 0) {
        directMicro += record.directMicro
        comparedMicro += record.micro
        compared++
      }
    } else pending++
  }
  return { micro, settled, pending, directMicro, comparedMicro, compared }
}

// Formats raw market snapshot rows (as produced by the server plugin's market
// lookup) into RPC market rows, sorted by discount then model. `balance` is
// the validated credit balance in microdollars, or null when unavailable.
export function formatMarketRows(rows, balance) {
  const formatted = rows.map((row) => row.offer ? {
    model: row.model,
    discount: row.offer.discount,
    provider: row.offer.provider,
    trusted: row.offer.trusted,
    ...(row.offer.input === null ? {} : { input: row.offer.input }),
    ...(row.offer.output === null ? {} : { output: row.offer.output }),
    ...(row.volume == null ? {} : { volume: row.volume }),
    text: `${row.offer.discount.toFixed(2)}% ${row.offer.provider}${row.offer.trusted ? " T" : " U"}\n  In ${formatUsdMicro(row.offer.input)} / Out ${formatUsdMicro(row.offer.output)}\n  Est. In ${formatMtok(balance, row.offer.input)}M / Out ${formatMtok(balance, row.offer.output)}M`,
  } : { model: row.model, text: row.text, ...(row.volume == null ? {} : { volume: row.volume }) })
  formatted.sort((a, b) => (b.discount ?? -Infinity) - (a.discount ?? -Infinity) || a.model.localeCompare(b.model))
  return { rows: formatted, ...(balance === null ? {} : { balance }) }
}

// Shared TTL cache with in-flight request deduplication. `load(key)` resolves
// to `{ value, cache, ttlMs? }`: the value is always returned to the caller,
// and it is stored in the cache when `cache` is true (using optional per-entry
// `ttlMs` override, e.g. for short negative caching). `refresh: true` bypasses
// both the cached entry and in-flight deduplication.
export function createTtlCache({ ttlMs, now, load }) {
  const cache = new Map()
  const inflight = new Map()
  async function lookup(key, { refresh = false } = {}) {
    if (!refresh) {
      const cached = cache.get(key)
      if (cached && now() - cached.updated < cached.ttlMs) return cached.value
      const existing = inflight.get(key)
      if (existing) return existing
    }
    const promise = (async () => {
      const { value, cache: cacheable, ttlMs: entryTtlMs } = await load(key)
      if (cacheable) cache.set(key, { value, updated: now(), ttlMs: entryTtlMs ?? ttlMs })
      return value
    })()
    inflight.set(key, promise)
    try {
      return await promise
    } finally {
      if (inflight.get(key) === promise) inflight.delete(key)
    }
  }
  return { lookup, clear: () => { cache.clear(); inflight.clear() } }
}
