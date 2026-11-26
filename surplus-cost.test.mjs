import { describe, it } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { registerHooks } from "node:module"
import { fileURLToPath } from "node:url"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opencode/plugin") {
      return { shortCircuit: true, url: "virtual:opencode-plugin" }
    }
    if (specifier === "@opencode/plugin/rpc") {
      return { shortCircuit: true, url: "virtual:opencode-plugin-rpc" }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === "virtual:opencode-plugin") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const Plugin = { define: (def) => def }\n",
      }
    }
    if (url === "virtual:opencode-plugin-rpc") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const Rpc = { define: (def) => def }\n",
      }
    }
    return nextLoad(url, context)
  },
})

const { default: defaultPlugin, createSurplusCostPlugin } = await import("./plugins/surplus-cost/index.js")
const { SurplusCost } = await import("./plugins/surplus-cost/rpc.js")
const {
  validMicro,
  affordableMtok,
  formatUsdMicro,
  formatMtok,
  sortByVolume,
  bestDiscountFloor,
  bestOffer,
  settledMicro,
  summarize,
} = await import("./plugins/surplus-cost/core.js")
const { defaults, sorts, fields, sortRows, rowText } = await import("./plugins/surplus-cost/display.js")
const { RPC_TIMEOUT_MS, withTimeout, normalizeSettings, marketFallbackText } = await import(
  "./plugins/surplus-cost/tui-helpers.js"
)

const SURPLUS_ORIGIN = "https://api.surplusintelligence.ai"

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** Minimal JSON-schema-ish validator: objects, arrays, number/string/boolean, required, additionalProperties:false. */
function validateAgainstSchema(value, schema, path = "$") {
  const errors = []
  const fail = (message) => errors.push(`${path}: ${message}`)
  if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      fail(`expected object, got ${Array.isArray(value) ? "array" : String(value)}`)
      return errors
    }
    const properties = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!(key in value)) fail(`missing required property "${key}"`)
    }
    for (const key of Object.keys(value)) {
      if (!(key in properties)) {
        if (schema.additionalProperties === false) fail(`unexpected property "${key}" (additionalProperties: false)`)
        continue
      }
      errors.push(...validateAgainstSchema(value[key], properties[key], `${path}.${key}`))
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) {
      fail(`expected array, got ${String(value)}`)
      return errors
    }
    value.forEach((item, index) => errors.push(...validateAgainstSchema(item, schema.items, `${path}[${index}]`)))
  } else if (schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) fail(`expected number, got ${String(value)}`)
  } else if (schema.type === "string") {
    if (typeof value !== "string") fail(`expected string, got ${String(value)}`)
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") fail(`expected boolean, got ${String(value)}`)
  } else {
    fail(`unsupported schema type ${schema.type}`)
  }
  return errors
}

async function setupPlugin({
  fetch = async () => {
    throw new Error("unexpected fetch")
  },
  now = () => 1_000_000,
  env = {},
  models = () => ({ data: [{ id: "test", providerID: "surplus", enabled: true }] }),
} = {}) {
  const store = new Map()
  const hooks = new Map()
  let registered
  const ctx = {
    model: { list: async () => (typeof models === "function" ? models() : models) },
    session: {
      hook: async (name, fn, opts) => {
        hooks.set(name, { fn, opts })
      },
    },
    storage: {
      get: async (k) => store.get(k),
      set: async (k, v) => {
        store.set(k, v)
      },
      scan: async ({ prefix, after, limit = 100 }) => {
        const matching = [...store.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
        const start = after ? matching.findIndex(([k]) => k === after) + 1 : 0
        const slice = matching.slice(start, start + limit)
        const next = start + limit < matching.length ? slice[slice.length - 1]?.[0] : undefined
        return { entries: slice.map(([key, value]) => ({ key, value })), next }
      },
    },
    rpc: {
      register: async (contract, methods) => {
        registered = { contract, ...methods }
      },
    },
  }
  const plugin = createSurplusCostPlugin({ fetch, now, env })
  const cleanup = await plugin.setup(ctx)
  return {
    store,
    hooks: {
      request: hooks.get("http.request")?.fn,
      response: hooks.get("http.response")?.fn,
      requestOpts: hooks.get("http.request")?.opts,
      responseOpts: hooks.get("http.response")?.opts,
    },
    rpc: registered,
    cleanup,
    ctx,
  }
}

/**
 * Build an http.request hook event whose request POSTs `body` (object or raw
 * string) to the Surplus origin. `body` may be a non-JSON string to exercise
 * fail-closed parsing.
 */
function requestEvent(path, { sessionID = "s1", body, headers } = {}) {
  const init = { method: "POST" }
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body)
  if (headers) init.headers = headers
  return { sessionID, request: new Request(`${SURPLUS_ORIGIN}${path}`, init) }
}

/** Build an http.request hook event that carries an Authorization header. */
function authEvent(sessionID, bearer) {
  return {
    sessionID,
    request: new Request(`${SURPLUS_ORIGIN}/v1/models`, {
      headers: { authorization: `Bearer ${bearer}` },
    }),
  }
}

/** Build an http.response hook event, optionally carrying x-request-id. */
function responseEvent({ sessionID = "s1", status = 200, requestID, body = "ok" } = {}) {
  const headers = requestID ? { "x-request-id": requestID } : undefined
  return { sessionID, response: new Response(body, { status, headers }) }
}

/** Assert only the pathname of a request URL (host-agnostic check). */
function assertPathname(request, pathname) {
  assert.equal(new URL(request.url).pathname, pathname)
}

/**
 * Build a fetch stub that routes by URL substring. Values are JSON bodies
 * (wrapped in jsonResponse) or async functions returning a Response. The "*"
 * route matches any URL. Unmatched URLs throw.
 */
function routeFetch(routes) {
  return async (url, opts) => {
    for (const [route, handler] of Object.entries(routes)) {
      if (route === "*" || url.includes(route)) {
        return typeof handler === "function" ? handler(url, opts) : jsonResponse(handler)
      }
    }
    throw new Error(`unexpected fetch ${url}`)
  }
}

/** Set up a plugin whose fetch records Authorization headers seen on balance lookups. */
async function setupAuthCapture({ env, balance }) {
  const authHeaders = []
  const harness = await setupPlugin({
    env,
    models: () => [],
    fetch: async (url, opts) => {
      if (url.endsWith("/v1/payments/balance")) {
        authHeaders.push(opts.headers.Authorization)
        return jsonResponse({ credit_balance_usdc: balance })
      }
      return jsonResponse({ offers: [] })
    },
  })
  return { authHeaders, ...harness }
}

describe("core.js", () => {
  it("validates non-negative integer microdollars", () => {
    assert.equal(validMicro(0), 0)
    assert.equal(validMicro("12345"), 12345)
    assert.equal(validMicro(-1), null)
    assert.equal(validMicro("1.5"), null)
    assert.equal(validMicro(" 10 "), null)
    assert.equal(validMicro(NaN), null)
    assert.equal(validMicro(1.5), null)
    assert.equal(validMicro(Number.MAX_SAFE_INTEGER + 1), null)
  })

  it("formats USD microdollars and affordable Mtok", () => {
    assert.equal(formatUsdMicro(0), "$0.0000")
    assert.equal(formatUsdMicro(18500), "$0.0185")
    assert.equal(formatUsdMicro("1000000"), "$1.0000")
    assert.equal(formatUsdMicro(null), "?")
    assert.equal(formatUsdMicro(-5), "?")

    assert.equal(affordableMtok("1000000", 500000), 2)
    assert.equal(affordableMtok(0, 500000), 0)
    assert.equal(affordableMtok(null, 500000), null)
    assert.equal(affordableMtok(100, 0), null)

    assert.equal(formatMtok(1850000, 18500), "100.00")
    assert.equal(formatMtok(0, 18500), "0.00")
    assert.equal(formatMtok(undefined, 18500), "?")
    assert.equal(formatMtok(1850000, 0), "?")
  })

  it("computes bestDiscountFloor within 0..100", () => {
    assert.equal(bestDiscountFloor({ depth: { best_live_discount_pct: 98.15 } }), 98)
    assert.equal(bestDiscountFloor({ depth: { best_live_discount_pct: 0 } }), 0)
    assert.equal(bestDiscountFloor({ depth: { best_live_discount_pct: 100 } }), 100)
    assert.equal(bestDiscountFloor({ depth: { best_live_discount_pct: -0.1 } }), null)
    assert.equal(bestDiscountFloor({ depth: { best_live_discount_pct: 101 } }), null)
    assert.equal(bestDiscountFloor({ depth: { best_live_discount_pct: null } }), null)
  })

  it("enforces 0..100 discount bounds and filtering in bestOffer", () => {
    assert.equal(bestOffer({ offers: [] }), null)
    assert.equal(bestOffer(null), null)
    assert.deepEqual(
      bestOffer({
        offers: [
          { available: true, healthy: true, discount_pct: 100.1, provider: "bad-high" },
          { available: true, healthy: true, discount_pct: -1, provider: "bad-low" },
          { available: true, healthy: true, discount_pct: Number.NaN, provider: "bad-nan" },
          { available: false, healthy: true, discount_pct: 99, provider: "unavail" },
          { available: true, healthy: false, discount_pct: 99, provider: "unhealthy" },
          {
            available: true,
            healthy: true,
            discount_pct: 98,
            rank: 2,
            effective_input_per_1m: 123,
            effective_output_per_1m: 456,
            provider: "ranked-2",
            trusted: true,
            cap_remaining: 100,
          },
          {
            available: true,
            healthy: true,
            discount_pct: 98,
            rank: 1,
            effective_input_per_1m: 100,
            effective_output_per_1m: 400,
            provider: 42,
            trusted: false,
          },
        ],
      }),
      { discount: 98, input: 100, output: 400, provider: "?", trusted: false },
    )
    assert.deepEqual(
      bestOffer({
        offers: [
          { available: true, healthy: true, discount_pct: 0, provider: "zero", trusted: true },
        ],
      }),
      { discount: 0, input: null, output: null, provider: "zero", trusted: true },
    )
    assert.deepEqual(
      bestOffer({
        offers: [
          { available: true, healthy: true, discount_pct: 100, provider: "hundred", trusted: false },
        ],
      }),
      { discount: 100, input: null, output: null, provider: "hundred", trusted: false },
    )
  })

  it("extracts settledMicro and summarizes records", () => {
    for (const status of ["accrued", "settled", "confirmed", "completed", "paid"]) {
      assert.equal(settledMicro({ settlement_status: status, buyer_cost_micro: 1234 }), 1234)
    }
    assert.equal(settledMicro({ settlement_status: "settled", buyer_cost_micro: "0" }), 0)
    assert.equal(settledMicro({ settlement_status: "pending", buyer_cost_micro: 1234 }), null)
    assert.equal(settledMicro({ settlement_status: "accrued", buyer_cost_micro: null }), null)
    assert.equal(settledMicro({ settlement_status: "accrued", buyer_cost_micro: -1 }), null)
    assert.equal(settledMicro({ settlement_status: "accrued", buyer_cost_micro: "1.5" }), null)

    // Non-object rows hit the !row branch; unavailable stays null, never 0
    assert.equal(settledMicro(null), null)
    assert.equal(settledMicro("settled"), null)

    assert.deepEqual(
      summarize([{ micro: 100, directMicro: 200 }, { micro: 0, directMicro: 0 }, {}]),
      { micro: 100, settled: 2, pending: 1, directMicro: 200, comparedMicro: 100, compared: 1 },
    )

    // Negative directMicro is excluded from savings exactly like 0 is
    assert.deepEqual(
      summarize([{ micro: 100, directMicro: -50 }]),
      { micro: 100, settled: 1, pending: 0, directMicro: 0, comparedMicro: 0, compared: 0 },
    )
  })

  it("sorts by volume safely", () => {
    assert.deepEqual(
      sortByVolume([{ model: "missing" }, { model: "low", volume: 0 }, { model: "high", volume: "123" }, { model: "mid", volume: 5 }]).map((x) => x.model),
      ["high", "mid", "low", "missing"],
    )
  })
})

describe("display.js", () => {
  const sampleRows = [
    { model: "b", discount: 92, input: 10, output: 50, volume: 3 },
    { model: "a", discount: 99, input: 20, output: 5, volume: 9 },
    { model: "z", text: "Unknown" },
  ]

  it("sorts rows across all sort modes", () => {
    for (const [sort, expected] of Object.entries({
      discount: ["a", "b", "z"],
      input: ["b", "a", "z"],
      output: ["a", "b", "z"],
      model: ["a", "b", "z"],
    })) {
      assert.deepEqual(sortRows(sampleRows, sort).map((row) => row.model), expected)
    }
  })

  it("handles rowText edge cases (discount 0, balance 0/undefined, missing provider, toggles)", () => {
    assert.match(rowText({ ...sampleRows[0], provider: "Test", trusted: true }, defaults, 100), /92\.00% Test T/)
    assert.doesNotMatch(
      rowText({ ...sampleRows[0], provider: "Test", trusted: true }, { ...defaults, provider: false, prices: false }, 100),
      /Test|In \$/,
    )

    const zeroDiscount = rowText({ model: "m", discount: 0, provider: "ZeroCo", trusted: false, input: 1000, output: 2000 }, defaults, 1_000_000)
    assert.match(zeroDiscount, /0\.00% ZeroCo U/)
    assert.match(zeroDiscount, /In \$0\.0010 \/ Out \$0\.0020/)

    const zeroBalance = rowText({ model: "m", discount: 95, provider: "ZeroBal", trusted: true, input: 1000, output: 2000 }, defaults, 0)
    assert.match(zeroBalance, /Est\. In 0\.00M \/ Out 0\.00M/)

    const missingBalance = rowText({ model: "m", discount: 95, provider: "NoBal", trusted: true, input: 1000, output: 2000 }, defaults, undefined)
    assert.match(missingBalance, /Est\. In \?M \/ Out \?M/)

    const missingProvider = rowText({ model: "m", discount: 95, provider: "   ", trusted: true, input: 1000, output: 2000 }, defaults, 1_000_000)
    assert.equal(missingProvider.split("\n")[0], "  95.00% T")

    assert.equal(rowText({ model: "m", discount: -1, text: "Fallback" }, defaults, 100), "Fallback")
    assert.equal(rowText({ model: "m", discount: 105, text: "Too high" }, defaults, 100), "Too high")
    assert.equal(rowText(null, defaults, 100), "")
  })

  it("falls back to defaults when settings is null and omits non-string provider", () => {
    const row = { model: "m", discount: 95, provider: "NullSet", trusted: true, input: 1000, output: 2000 }
    assert.equal(rowText(row, null, 1_000_000), rowText(row, defaults, 1_000_000))

    const numericProvider = rowText({ model: "m", discount: 95, provider: 42, trusted: true, input: 1000, output: 2000 }, defaults, 1_000_000)
    assert.equal(numericProvider.split("\n")[0], "  95.00% T")
  })

  it("renders only price lines when all heading toggles are off", () => {
    const row = { model: "m", discount: 95, provider: "OffCo", trusted: true, input: 1000, output: 2000 }
    const text = rowText(row, { ...defaults, discount: false, provider: false, trust: false }, 1_000_000)
    const lines = text.split("\n")
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^  In \$0\.0010 \/ Out \$0\.0020$/)
    assert.match(lines[1], /^  Est\. In 1000\.00M \/ Out 500\.00M$/)
    assert.doesNotMatch(text, /95\.00%|OffCo|[TU]$/)
  })

  it("sortRows falls back to model compare for non-finite numeric keys", () => {
    const nonFiniteDiscount = [
      { model: "z", discount: Infinity },
      { model: "b", discount: NaN },
      { model: "a", discount: 92 },
    ]
    assert.deepEqual(sortRows(nonFiniteDiscount, "discount").map((row) => row.model), ["a", "b", "z"])

    const nonFiniteInput = [
      { model: "z", input: NaN },
      { model: "b", input: Infinity },
      { model: "a", input: 5 },
    ]
    assert.deepEqual(sortRows(nonFiniteInput, "input").map((row) => row.model), ["a", "b", "z"])
  })
})

describe("rpc.js", () => {
  it("defines SurplusCost contract shape", () => {
    assert.equal(SurplusCost.id, "surplus-cost")
    assert.deepEqual(SurplusCost.methods.session.input.required, ["sessionID"])
    assert.deepEqual(SurplusCost.methods.session.output.required, [
      "micro",
      "settled",
      "pending",
      "directMicro",
      "comparedMicro",
      "compared",
    ])
    assert.deepEqual(Object.keys(SurplusCost.methods.markets.input.properties).sort(), ["refresh", "sessionID"])
    assert.deepEqual(SurplusCost.methods.markets.input.required, ["sessionID"])
    assert.deepEqual(SurplusCost.methods.markets.output.required, ["rows", "updated"])
    assert.ok("balance" in SurplusCost.methods.markets.output.properties)
    // Pins: no extra keys, no extra methods, no events. A relaxation here
    // would let schema-validating clients accept payloads the TUI never reads.
    for (const scope of ["session", "markets"]) {
      for (const direction of ["input", "output"]) {
        assert.equal(SurplusCost.methods[scope][direction].additionalProperties, false)
      }
    }
    assert.deepEqual(SurplusCost.events, {})
    assert.deepEqual(Object.keys(SurplusCost.methods), ["session", "markets"])
  })
})

describe("plugin http.request hook", () => {
  it("upgrades /min95/v1/(chat/completions|completions|responses) when floor > 95", async () => {
    const { hooks, hooks: { requestOpts, responseOpts } } = await setupPlugin({
      fetch: async () => jsonResponse({ depth: { best_live_discount_pct: 98.15 } }),
    })

    // Both hooks must be registered for provider "surplus" only; dropping the
    // opts would make every provider's traffic flow through this plugin.
    assert.equal(requestOpts?.providerID, "surplus")
    assert.equal(responseOpts?.providerID, "surplus")

    for (const endpoint of ["chat/completions", "completions", "responses"]) {
      const event = requestEvent(`/min95/v1/${endpoint}`, {
        body: { model: "test/model", input: "hi" },
        headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
      })
      await hooks.request(event)
      assert.equal(event.request.url, `${SURPLUS_ORIGIN}/min98/v1/${endpoint}`)
      assert.deepEqual(await event.request.json(), { model: "test/model", input: "hi" })
    }
  })

  it("ignores non-Surplus origins without rewriting URL or capturing credentials", async () => {
    const seenHeaders = []
    const { hooks, rpc } = await setupPlugin({
      fetch: async (url, opts) => {
        seenHeaders.push({ url, auth: opts?.headers?.Authorization })
        return jsonResponse({ offers: [] })
      },
    })

    const originalReq = new Request("https://api.openai.com/min95/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer openai-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o" }),
    })
    const event = { sessionID: "s1", request: originalReq }
    await hooks.request(event)

    assert.equal(event.request, originalReq)
    assert.equal(event.request.url, "https://api.openai.com/min95/v1/chat/completions")

    await rpc.markets({ sessionID: "s1" })
    assert.equal(seenHeaders.some((call) => call.url.endsWith("/v1/payments/balance")), false)
  })

  it("does not downgrade /min95/ when best_live_discount_pct < 95 or === 95", async () => {
    for (const pct of [92.4, 95, 95.9]) {
      const { hooks } = await setupPlugin({
        fetch: async () => jsonResponse({ depth: { best_live_discount_pct: pct } }),
      })
      const event = requestEvent("/min95/v1/chat/completions", { body: { model: "test/model" } })
      const originalReq = event.request
      await hooks.request(event)
      assert.equal(event.request, originalReq)
      assertPathname(event.request, "/min95/v1/chat/completions")
    }
  })

  it("fails closed on malformed JSON, non-string body.model, and network errors", async () => {
    let fetchCalls = 0
    const { hooks } = await setupPlugin({
      fetch: async () => {
        fetchCalls++
        throw new Error("offline")
      },
    })

    for (const body of ["{not-json", JSON.stringify({ model: 123 }), JSON.stringify({ model: "" }), JSON.stringify({})]) {
      const event = requestEvent("/min95/v1/chat/completions", { body })
      const originalReq = event.request
      await hooks.request(event)
      assert.equal(event.request, originalReq)
    }
    assert.equal(fetchCalls, 0)

    const netFailEvent = requestEvent("/min95/v1/chat/completions", { body: { model: "test/model" } })
    await hooks.request(netFailEvent)
    assertPathname(netFailEvent.request, "/min95/v1/chat/completions")
    assert.equal(fetchCalls, 1)
  })

  it("caches model floor for 20s and deduplicates concurrent in-flight lookups", async () => {
    let time = 100_000
    let floorCalls = 0
    let releaseFirstFetch
    const firstFetchGate = new Promise((resolve) => {
      releaseFirstFetch = resolve
    })

    const { hooks } = await setupPlugin({
      now: () => time,
      fetch: async () => {
        floorCalls++
        if (floorCalls === 1) await firstFetchGate
        return jsonResponse({ depth: { best_live_discount_pct: floorCalls === 1 ? 97.5 : 99.1 } })
      },
    })

    const req1 = requestEvent("/min95/v1/chat/completions", { body: { model: "m1" } })
    const req2 = requestEvent("/min95/v1/responses", { body: { model: "m1" } })

    const p1 = hooks.request(req1)
    const p2 = hooks.request(req2)
    await flushAsync()
    assert.equal(floorCalls, 1)
    releaseFirstFetch()
    await Promise.all([p1, p2])

    assertPathname(req1.request, "/min97/v1/chat/completions")
    assertPathname(req2.request, "/min97/v1/responses")

    // Within 20s TTL: cache hit
    time += 19_999
    const req3 = requestEvent("/min95/v1/completions", { body: { model: "m1" } })
    await hooks.request(req3)
    assert.equal(floorCalls, 1)
    assertPathname(req3.request, "/min97/v1/completions")

    // After 20s TTL: cache expired -> fresh lookup
    time += 1
    const req4 = requestEvent("/min95/v1/completions", { body: { model: "m1" } })
    await hooks.request(req4)
    assert.equal(floorCalls, 2)
    assertPathname(req4.request, "/min99/v1/completions")
  })

  it("fails closed to /min95/ on non-thrown lookup failures: HTTP 503 and non-JSON body", async () => {
    let time = 700_000
    let call = 0
    const { hooks } = await setupPlugin({
      now: () => time,
      fetch: async () => {
        call++
        return call === 1
          ? new Response("down", { status: 503 })
          : new Response("<html>not json</html>", { status: 200, headers: { "content-type": "text/html" } })
      },
    })

    const makeEvent = () => ({
      sessionID: "s1",
      request: new Request("https://api.surplusintelligence.ai/min95/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "fail-model" }),
      }),
    })

    // HTTP 503 from the market lookup: lookup ran, routing still fails closed
    const first = makeEvent()
    await hooks.request(first)
    assert.equal(call, 1)
    assert.equal(new URL(first.request.url).pathname, "/min95/v1/chat/completions")

    // Non-JSON 200 body: json() rejects, also fails closed
    time += 5_001 // past the 5s negative cache left by the 503
    const second = makeEvent()
    await hooks.request(second)
    assert.equal(call, 2)
    assert.equal(new URL(second.request.url).pathname, "/min95/v1/chat/completions")

    // Non-JSON failure is negatively cached too: immediate retry does not refetch
    const third = makeEvent()
    await hooks.request(third)
    assert.equal(call, 2)
    assert.equal(new URL(third.request.url).pathname, "/min95/v1/chat/completions")
  })

  it("returns early when the request body was already consumed (req.bodyUsed)", async () => {
    let fetchCalls = 0
    const { hooks } = await setupPlugin({
      fetch: async () => {
        fetchCalls++
        return jsonResponse({ depth: { best_live_discount_pct: 99 } })
      },
    })

    const request = new Request("https://api.surplusintelligence.ai/min95/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "test/model" }),
    })
    await request.text() // consume the stream so req.bodyUsed is true
    const event = { sessionID: "s1", request }
    await hooks.request(event)

    assert.equal(event.request, request)
    assert.equal(new URL(event.request.url).pathname, "/min95/v1/chat/completions")
    assert.equal(fetchCalls, 0)
  })
})

describe("plugin http.response hook", () => {
  it("ignores non-OK responses, missing x-request-id, and deduplicates duplicate x-request-id", async () => {
    let reconcileCalls = 0
    const { hooks, store } = await setupPlugin({
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async () => {
        reconcileCalls++
        return jsonResponse({ settlement_status: "accrued", buyer_cost_micro: 100, direct_cost_micro: 200 })
      },
    })

    await hooks.response(responseEvent({ status: 500, requestID: "req-err", body: "err" }))
    assert.equal(store.size, 0)

    await hooks.response(responseEvent({}))
    assert.equal(store.size, 0)

    await hooks.response(responseEvent({ requestID: "req-1" }))
    await flushAsync()
    assert.equal(reconcileCalls, 1)
    assert.equal(store.get("requests/s1/req-1")?.micro, 100)

    // Duplicate x-request-id must be idempotent
    await hooks.response(responseEvent({ requestID: "req-1" }))
    await flushAsync()
    assert.equal(reconcileCalls, 1)
  })
})

describe("plugin reconcile & rpc.session", () => {
  it("reconciles multiple pending records concurrently without starving behind a failing first record", async () => {
    let time = 10_000
    let activeFetches = 0
    let maxConcurrent = 0
    const attempted = []

    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async (url) => {
        const id = url.split("/").pop()
        attempted.push(id)
        activeFetches++
        maxConcurrent = Math.max(maxConcurrent, activeFetches)
        await new Promise((resolve) => setTimeout(resolve, 10))
        activeFetches--
        if (id === "req-0-fail") return new Response("boom", { status: 500 })
        return jsonResponse({ settlement_status: "settled", buyer_cost_micro: 250, direct_cost_micro: 500 })
      },
    })

    store.set("requests/s1/req-0-fail", { requestID: "req-0-fail" })
    store.set("requests/s1/req-1-ok", { requestID: "req-1-ok" })
    store.set("requests/s1/req-2-ok", { requestID: "req-2-ok" })
    store.set("requests/s1/req-3-ok", { requestID: "req-3-ok" })
    store.set("requests/s1/req-4-ok", { requestID: "req-4-ok" })

    const initial = await rpc.session({ sessionID: "s1" })
    assert.equal(initial.pending, 5)
    assert.equal(initial.settled, 0)

    // Wait for concurrent batch (4 workers, 5 items, ~10ms each)
    await new Promise((resolve) => setTimeout(resolve, 150))
    await flushAsync()

    assert.ok(maxConcurrent > 1 && maxConcurrent <= 4, `expected 2..4 concurrent fetches, got ${maxConcurrent}`)

    const afterBatch = await rpc.session({ sessionID: "s1" })
    assert.deepEqual(afterBatch, {
      micro: 1000,
      settled: 4,
      pending: 1,
      directMicro: 2000,
      comparedMicro: 1000,
      compared: 4,
    })

    // Within 5s backoff cooldown, failing record is NOT retried
    attempted.length = 0
    time += 4_999
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.deepEqual(attempted, [])

    // Once 5s backoff expires, failing record IS retried
    time += 1
    await rpc.session({ sessionID: "s1" })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(attempted, ["req-0-fail"])
  })

  it("rechecks missing direct_cost_micro after the 15s cooldown until it arrives", async () => {
    let time = 50_000
    let callNum = 0
    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async () => {
        callNum++
        return jsonResponse(
          callNum === 1
            ? { settlement_status: "accrued", buyer_cost_micro: 300, direct_cost_micro: null }
            : { settlement_status: "accrued", buyer_cost_micro: 300, direct_cost_micro: 900 },
        )
      },
    })

    // Accrued with missing direct_cost_micro -> rechecked after 15s cooldown -> direct_cost_micro arrives
    store.set("requests/s1/req-delayed-direct", { requestID: "req-delayed-direct" })
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.deepEqual(store.get("requests/s1/req-delayed-direct"), {
      requestID: "req-delayed-direct",
      micro: 300,
      directMicro: null,
      directChecked: false,
      directAttempts: 1,
    })

    time += 10_000
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(callNum, 1) // still in 15s direct recheck cooldown

    time += 5_000
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(callNum, 2)
    assert.deepEqual(store.get("requests/s1/req-delayed-direct"), {
      requestID: "req-delayed-direct",
      micro: 300,
      directMicro: 900,
      directChecked: true,
      directAttempts: 2,
    })
  })

  it("marks directChecked immediately for finalized status without direct_cost_micro", async () => {
    const { store, rpc } = await setupPlugin({
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async () => jsonResponse({ settlement_status: "settled", buyer_cost_micro: 400, direct_cost_micro: null }),
    })

    store.set("requests/s2/req-finalized-no-direct", { requestID: "req-finalized-no-direct" })
    await rpc.session({ sessionID: "s2" })
    await flushAsync()
    assert.equal(store.get("requests/s2/req-finalized-no-direct")?.directChecked, true)
  })

  it("stops rechecking accrued records without direct_cost_micro after MAX_DIRECT_ATTEMPTS (5)", async () => {
    let time = 50_000
    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async () => jsonResponse({ settlement_status: "accrued", buyer_cost_micro: 100 }),
    })

    store.set("requests/s3/req-always-no-direct", { requestID: "req-always-no-direct" })
    for (let attempt = 1; attempt <= 6; attempt++) {
      time += 20_000
      await rpc.session({ sessionID: "s3" })
      await flushAsync()
    }
    assert.equal(store.get("requests/s3/req-always-no-direct")?.directAttempts, 5)
    assert.equal(store.get("requests/s3/req-always-no-direct")?.directChecked, true)
  })

  it("cleanup() clears credentials and stops in-flight or subsequent reconcile writes", async () => {
    let releaseFetch
    const fetchGate = new Promise((resolve) => {
      releaseFetch = resolve
    })
    let balanceCalls = 0
    const { hooks, store, rpc, cleanup } = await setupPlugin({
      fetch: routeFetch({
        "/v1/requests/": async () => {
          await fetchGate
          return jsonResponse({ settlement_status: "settled", buyer_cost_micro: 421, direct_cost_micro: 842 })
        },
        "/v1/payments/balance": async () => {
          balanceCalls++
          return jsonResponse({ credit_balance_usdc: "1000" })
        },
        "/api/markets/": { offers: [] },
      }),
    })

    // Capture credential in s1
    await hooks.request(authEvent("s1", "secret-token"))

    // Trigger reconcile and pause while fetch is in flight
    await hooks.response(responseEvent({ requestID: "req-inflight" }))
    await flushAsync()

    // Cleanup before fetch resolves
    cleanup()
    releaseFetch()
    await flushAsync()

    // Record should NOT have received settled micro after cleanup()
    assert.deepEqual(store.get("requests/s1/req-inflight"), { requestID: "req-inflight" })

    // Neither s1 nor new session s2 should have credentials anymore
    await rpc.markets({ sessionID: "s1" })
    await rpc.markets({ sessionID: "s2" })
    assert.equal(balanceCalls, 0)

    // Subsequent rpc.session should not trigger new reconcile writes
    store.set("requests/s1/req-after-cleanup", { requestID: "req-after-cleanup" })
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.deepEqual(store.get("requests/s1/req-after-cleanup"), { requestID: "req-after-cleanup" })
    assert.deepEqual(await rpc.session({ sessionID: "" }), {
      micro: 0,
      settled: 0,
      pending: 0,
      directMicro: 0,
      comparedMicro: 0,
      compared: 0,
    })
  })
})

describe("plugin failure paths (routing, storage, retries, credentials)", () => {
  it("reconcile network rejection leaves the record pending with backoff recorded", async () => {
    let time = 2_000_000
    let settlementCalls = 0
    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async (url) => {
        if (url.includes("/v1/requests/")) {
          settlementCalls++
          throw new Error("network unreachable")
        }
        return jsonResponse({ offers: [] })
      },
    })
    store.set("requests/s1/req-netfail", { requestID: "req-netfail" })

    const summary = await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 1)
    assert.equal(summary.pending, 1)
    assert.deepEqual(store.get("requests/s1/req-netfail"), { requestID: "req-netfail" })

    // Within the 5s base backoff the rejected lookup is not retried
    time += 4_999
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 1)

    time += 1
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 2)
    assert.deepEqual(store.get("requests/s1/req-netfail"), { requestID: "req-netfail" })
  })

  it("doubles reconcile backoff on consecutive failures and caps growth at 300s", async () => {
    let time = 3_000_000
    let settlementCalls = 0
    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async (url) => {
        if (url.includes("/v1/requests/")) {
          settlementCalls++
          return new Response("gateway down", { status: 503 })
        }
        return jsonResponse({ offers: [] })
      },
    })
    store.set("requests/s1/req-backoff", { requestID: "req-backoff" })

    // Attempt 1 -> 5s backoff: 4_999ms later no retry, at exactly 5s a retry
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 1)
    time += 4_999
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 1)
    time += 1
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 2)

    // Attempt 2 -> 10s (doubled): 9_999ms later no retry, at exactly 10s a retry
    time += 9_999
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 2)
    time += 1
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 3)

    // Attempts 3..6 (20s, 40s, 80s, 160s): each jump lands well past the next attempt
    for (let attempt = 4; attempt <= 6; attempt++) {
      time += 400_000
      await rpc.session({ sessionID: "s1" })
      await flushAsync()
      assert.equal(settlementCalls, attempt)
    }

    // Attempt 7 hits the 300s cap instead of the uncapped 320s (5000 * 2^6):
    // 299_999ms later it must not have retried yet...
    time += 400_000
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 7)
    time += 299_999
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 7)
    // ...but exactly 300s after the 7th failure it retries
    time += 1
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(settlementCalls, 8)
  })

  it("http.response swallows storage get/set errors so accounting never breaks the stream", async () => {
    let settlementCalls = 0
    const { hooks, ctx, store } = await setupPlugin({
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async (url) => {
        if (url.includes("/v1/requests/")) {
          settlementCalls++
          return jsonResponse({ settlement_status: "settled", buyer_cost_micro: 10, direct_cost_micro: 20 })
        }
        return jsonResponse({ offers: [] })
      },
    })

    // storage.get throws: hook resolves, nothing recorded, response untouched
    const getError = new Error("storage get failed")
    ctx.storage.get = async () => {
      throw getError
    }
    const getEvent = {
      sessionID: "s1",
      response: new Response("ok", { status: 200, headers: { "x-request-id": "req-get" } }),
    }
    await assert.doesNotReject(hooks.response(getEvent))
    await flushAsync()
    assert.equal(getEvent.response.status, 200)
    assert.equal(store.size, 0)
    assert.equal(settlementCalls, 0)

    // storage.set throws: hook resolves, nothing recorded, reconcile never started
    ctx.storage.get = async () => undefined
    ctx.storage.set = async () => {
      throw new Error("storage set failed")
    }
    const setEvent = {
      sessionID: "s1",
      response: new Response("ok", { status: 200, headers: { "x-request-id": "req-set" } }),
    }
    await assert.doesNotReject(hooks.response(setEvent))
    await flushAsync()
    assert.equal(store.size, 0)
    assert.equal(settlementCalls, 0)
  })

  it("markets() omits balance when the balance lookup fails or is non-OK (never reports 0)", async () => {
    let balanceAttempts = 0
    const { rpc } = await setupPlugin({
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async (url) => {
        if (url.endsWith("/v1/payments/balance")) {
          balanceAttempts++
          if (balanceAttempts === 1) return new Response("unavailable", { status: 503 })
          if (balanceAttempts === 2) throw new Error("balance network error")
          return jsonResponse({ credit_balance_usdc: "0" })
        }
        return jsonResponse({ offers: [] })
      },
    })

    // Non-OK balance response: omitted, not zero
    const nonOk = await rpc.markets({ sessionID: "s1" })
    assert.equal("balance" in nonOk, false)
    assert.equal(nonOk.balance, undefined)

    // Balance fetch rejection: omitted, not zero
    const rejected = await rpc.markets({ sessionID: "s1" })
    assert.equal("balance" in rejected, false)
    assert.equal(rejected.balance, undefined)

    // A real zero balance is reported as 0 once the lookup succeeds
    const zero = await rpc.markets({ sessionID: "s1" })
    assert.equal(zero.balance, 0)
    assert.equal(balanceAttempts, 3)
  })

  it("never rewrites bodyless GET or already-consumed-body requests (no floor lookup)", async () => {
    let marketCalls = 0
    const { hooks } = await setupPlugin({
      fetch: async (url) => {
        if (url.includes("/api/markets/")) {
          marketCalls++
          return jsonResponse({ depth: { best_live_discount_pct: 98.15 } })
        }
        return jsonResponse({ offers: [] })
      },
    })

    // A bodyless GET carries no JSON body.model to route on: the hook fails closed to /min95/
    // (empty-body json() rejects inside the fail-safe try/catch) and never hits the market.
    const getReq = new Request("https://api.surplusintelligence.ai/min95/v1/chat/completions")
    const getEvent = { sessionID: "s1", request: getReq }
    await hooks.request(getEvent)
    assert.equal(getEvent.request, getReq)
    assert.equal(new URL(getEvent.request.url).pathname, "/min95/v1/chat/completions")

    // A request whose body was already consumed returns early: no rewrite, no floor lookup
    const consumedReq = new Request("https://api.surplusintelligence.ai/min95/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "test/model" }),
    })
    await consumedReq.json()
    const consumedEvent = { sessionID: "s1", request: consumedReq }
    await hooks.request(consumedEvent)
    assert.equal(consumedEvent.request, consumedReq)
    assert.equal(new URL(consumedEvent.request.url).pathname, "/min95/v1/chat/completions")

    assert.equal(marketCalls, 0)
  })

  it("captures case-insensitive and padded bearer tokens, ignores empty tokens", async () => {
    const authHeaders = []
    const { hooks, rpc } = await setupPlugin({
      env: {},
      models: () => [],
      fetch: async (url, opts) => {
        if (url.endsWith("/v1/payments/balance")) {
          authHeaders.push(opts?.headers?.Authorization)
          return jsonResponse({ credit_balance_usdc: "100" })
        }
        return jsonResponse({ offers: [] })
      },
    })

    // Whitespace-only token is ignored: no credential, so no balance lookup at all
    await hooks.request({
      sessionID: "s-empty",
      request: new Request("https://api.surplusintelligence.ai/v1/models", {
        headers: { authorization: "Bearer   " },
      }),
    })
    const empty = await rpc.markets({ sessionID: "s-empty" })
    assert.equal(authHeaders.length, 0)
    assert.equal(empty.balance, undefined)

    // Lowercase "bearer " prefix and surrounding whitespace are handled
    await hooks.request({
      sessionID: "s-lower",
      request: new Request("https://api.surplusintelligence.ai/v1/models", {
        headers: { authorization: "bearer   padded-token   " },
      }),
    })
    const lower = await rpc.markets({ sessionID: "s-lower" })
    assert.deepEqual(authHeaders, ["Bearer padded-token"])
    assert.equal(lower.balance, 100)
  })
})

describe("plugin marketOffers & rpc.markets", () => {
  it("caches for 60s, supports refresh: true bypass, and deduplicates in-flight requests", async () => {
    let time = 200_000
    let marketFetchCount = 0
    let releaseFirst
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve
    })

    const { hooks, rpc } = await setupPlugin({
      now: () => time,
      fetch: routeFetch({
        "/api/markets/": async () => {
          marketFetchCount++
          if (marketFetchCount === 1) await firstGate
          return jsonResponse({
            depth: { best_live_discount_pct: 98.15 },
            offers: [
              {
                available: true,
                healthy: true,
                discount_pct: 98.15,
                effective_input_per_1m: 18500,
                effective_output_per_1m: 92500,
                provider: "Test",
                trusted: false,
              },
            ],
          })
        },
        "/v1/payments/balance": { credit_balance_usdc: "1850000" },
      }),
    })

    await hooks.request(authEvent("s1", "test-secret"))

    // Concurrent calls deduplicate in-flight market fetch
    const p1 = rpc.markets({ sessionID: "s1" })
    const p2 = rpc.markets({ sessionID: "s1" })
    await flushAsync()
    assert.equal(marketFetchCount, 1)
    releaseFirst()
    const [m1, m2] = await Promise.all([p1, p2])
    assert.equal(m1.rows.length, 1)
    assert.equal(m2.rows.length, 1)
    assert.match(m1.rows[0].text, /98\.15% Test U/)
    assert.match(m1.rows[0].text, /Est\. In 100\.00M \/ Out 20\.00M/)
    assert.equal(m1.balance, 1850000)

    // Within 60s: uses cached market data
    time += 59_999
    await rpc.markets({ sessionID: "s1" })
    assert.equal(marketFetchCount, 1)

    // refresh: true bypasses cache even within 60s
    await rpc.markets({ sessionID: "s1", refresh: true })
    assert.equal(marketFetchCount, 2)

    // After 60s: cache expires
    time += 60_000
    await rpc.markets({ sessionID: "s1" })
    assert.equal(marketFetchCount, 3)
  })

  it("does not cache all-failed market responses for 60s", async () => {
    let time = 300_000
    let attempt = 0
    const { rpc } = await setupPlugin({
      now: () => time,
      fetch: async () => {
        attempt++
        if (attempt === 1) return new Response("down", { status: 503 })
        return jsonResponse({
          offers: [
            {
              available: true,
              healthy: true,
              discount_pct: 96,
              effective_input_per_1m: 1000,
              effective_output_per_1m: 2000,
              provider: "Recovered",
              trusted: true,
            },
          ],
        })
      },
    })

    const failed = await rpc.markets({ sessionID: "s1" })
    assert.equal(failed.rows[0].text, "Market data unavailable")

    // Immediately retry within 60s — must NOT serve stale failed cache
    time += 1000
    const recovered = await rpc.markets({ sessionID: "s1" })
    assert.equal(attempt, 2)
    assert.match(recovered.rows[0].text, /96\.00% Recovered T/)
  })

  it("resolves credentials in priority order: session > SURPLUS_API_KEY > latestCredential", async () => {
    const { hooks, rpc, cleanup, authHeaders } = await setupAuthCapture({
      env: { SURPLUS_API_KEY: "env-key" },
      balance: "500000",
    })

    // No session key -> uses env SURPLUS_API_KEY
    await rpc.markets({ sessionID: "s-env" })
    assert.equal(authHeaders.at(-1), "Bearer env-key")

    // Capture session key for s1 -> takes priority over env key
    await hooks.request(authEvent("s1", "s1-key"))
    await rpc.markets({ sessionID: "s1" })
    assert.equal(authHeaders.at(-1), "Bearer s1-key")
    cleanup()

    // Without SURPLUS_API_KEY env, latestCredential acts as cross-session fallback
    const p2 = await setupAuthCapture({ env: {}, balance: "700000" })
    await p2.hooks.request(authEvent("s1", "session-1-key"))
    const newSessionMarket = await p2.rpc.markets({ sessionID: "s2" })
    assert.equal(p2.authHeaders.at(-1), "Bearer session-1-key")
    assert.equal(newSessionMarket.balance, 700000)
    p2.cleanup()
  })

  it("handles ctx.model.list() returning array, { data }, or invalid shapes", async () => {
    for (const [shape, expectedCount] of [
      [[{ id: "m1", providerID: "surplus", enabled: true }, { id: "m2", providerID: "other", enabled: true }], 1],
      [{ data: [{ id: "m1", providerID: "surplus", enabled: true }, { id: "m2", providerID: "surplus", enabled: false }] }, 1],
      [null, 0],
    ]) {
      const { rpc } = await setupPlugin({
        models: () => shape,
        fetch: async () => jsonResponse({ offers: [] }),
      })
      const res = await rpc.markets({ sessionID: "s1" })
      assert.equal(res.rows.length, expectedCount)
    }
  })

  it("never writes credentials to storage", async () => {
    const { hooks, store, rpc, cleanup } = await setupPlugin({
      fetch: routeFetch({
        "/api/markets/": { depth: { best_live_discount_pct: 98.15 }, offers: [] },
        "/v1/payments/balance": { credit_balance_usdc: "100" },
        "/v1/requests/": { settlement_status: "accrued", buyer_cost_micro: 10, direct_cost_micro: 20 },
      }),
    })

    await hooks.request(
      requestEvent("/min95/v1/chat/completions", {
        body: { model: "test" },
        headers: { authorization: "Bearer super-secret-token" },
      }),
    )
    await hooks.response(responseEvent({ requestID: "req-sec" }))
    await flushAsync()
    await rpc.markets({ sessionID: "s1" })
    assert.equal(JSON.stringify([...store]).includes("super-secret-token"), false)
    cleanup()
  })

  it("omits the balance key entirely when the balance endpoint returns 503 (never zero)", async () => {
    const { rpc } = await setupPlugin({
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async (url) => {
        if (url.endsWith("/v1/payments/balance")) return new Response("down", { status: 503 })
        return jsonResponse({
          offers: [
            {
              available: true,
              healthy: true,
              discount_pct: 95,
              effective_input_per_1m: 1000,
              effective_output_per_1m: 2000,
              provider: "NoBal",
              trusted: false,
            },
          ],
        })
      },
    })

    const result = await rpc.markets({ sessionID: "s1" })
    assert.equal(Object.hasOwn(result, "balance"), false)
    assert.equal(result.balance, undefined)
    // Unavailable balance renders as "?" in the row text, never as 0
    assert.match(result.rows[0].text, /Est\. In \?M \/ Out \?M/)
  })
})

describe("RPC output contract conformance", () => {
  it("session and markets handler outputs validate against the rpc.js schemas", async () => {
    const time = 800_000
    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      models: () => ({
        data: [
          { id: "test", providerID: "surplus", enabled: true },
          { id: "empty", providerID: "surplus", enabled: true },
        ],
      }),
      fetch: async (url) => {
        if (url.endsWith("/v1/payments/balance")) {
          return jsonResponse({ credit_balance_usdc: "1850000" })
        }
        if (url.includes("/api/markets/empty")) {
          return jsonResponse({ offers: [] })
        }
        if (url.includes("/api/markets/")) {
          return jsonResponse({
            depth: { best_live_discount_pct: 98.15 },
            volume_24h: { volume_usd: "5000" },
            offers: [
              {
                available: true,
                healthy: true,
                discount_pct: 98.15,
                rank: 1,
                effective_input_per_1m: 18500,
                effective_output_per_1m: 92500,
                provider: "Conform",
                trusted: true,
              },
            ],
          })
        }
        return jsonResponse({ settlement_status: "settled", buyer_cost_micro: 1000, direct_cost_micro: 2500 })
      },
    })

    store.set("requests/s1/req-conf", { requestID: "req-conf" })
    const initial = await rpc.session({ sessionID: "s1" })
    assert.equal(initial.pending, 1)
    await flushAsync()
    // Reconcile is fire-and-forget: the settled summary appears on a later poll
    const session = await rpc.session({ sessionID: "s1" })
    const markets = await rpc.markets({ sessionID: "s1" })

    // Sanity: the handlers returned real data, not empty defaults
    assert.equal(session.settled, 1)
    assert.equal(session.micro, 1000)
    assert.equal(markets.balance, 1850000)
    assert.equal(markets.rows.length, 2)

    // The validator is not vacuous: an extra key is caught when additionalProperties is false
    assert.ok(validateAgainstSchema({ ...session, extra: 1 }, SurplusCost.methods.session.output).length > 0)
    assert.ok(validateAgainstSchema({ rows: "nope" }, SurplusCost.methods.markets.output).length > 0)

    // The actual handler outputs must conform, including row keys being a subset
    // of the schema's row properties (model/text-only rows included).
    assert.deepEqual(validateAgainstSchema(session, SurplusCost.methods.session.output), [])
    assert.deepEqual(validateAgainstSchema(markets, SurplusCost.methods.markets.output), [])
    assert.deepEqual(Object.keys(markets.rows.find((row) => row.discount !== undefined) ?? {}).sort(), [
      "discount",
      "input",
      "model",
      "output",
      "provider",
      "text",
      "trusted",
      "volume",
    ])
    assert.deepEqual(Object.keys(markets.rows.find((row) => row.discount === undefined) ?? {}).sort(), [
      "model",
      "text",
    ])
  })
})

describe("server fixes: settlement backoff, negative floor cache, rankless ties, teardown", () => {
  it("pending settlement is backed off exponentially and not re-polled every cycle", async () => {
    let time = 400_000
    let fetchCalls = 0
    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async () => {
        fetchCalls++
        return jsonResponse({ settlement_status: "pending", buyer_cost_micro: null })
      },
    })

    store.set("requests/s1/req-pending", { requestID: "req-pending" })
    const first = await rpc.session({ sessionID: "s1" })
    assert.equal(first.pending, 1)
    await flushAsync()
    assert.equal(fetchCalls, 1)
    assert.deepEqual(store.get("requests/s1/req-pending"), { requestID: "req-pending" })

    // Within the 5s base backoff: no re-fetch despite the record still pending
    time += 4_999
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(fetchCalls, 1)

    // After 5s: retried once, and backoff doubles for the next cycle
    time += 1
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(fetchCalls, 2)

    time += 5_000 // inside the second (10s) backoff window
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(fetchCalls, 2)

    time += 5_001 // second window expires
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(fetchCalls, 3)
  })

  it("pending record settles on a later retry and then clears its backoff", async () => {
    let time = 450_000
    let callNum = 0
    const { store, rpc } = await setupPlugin({
      now: () => time,
      env: { SURPLUS_API_KEY: "env-key" },
      fetch: async () => {
        callNum++
        return jsonResponse(
          callNum === 1
            ? { settlement_status: "pending", buyer_cost_micro: null }
            : { settlement_status: "settled", buyer_cost_micro: 700, direct_cost_micro: 1400 },
        )
      },
    })

    store.set("requests/s1/req-late", { requestID: "req-late" })
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.deepEqual(store.get("requests/s1/req-late"), { requestID: "req-late" })

    time += 5_001
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.deepEqual(store.get("requests/s1/req-late"), {
      requestID: "req-late",
      micro: 700,
      directMicro: 1400,
      directChecked: true,
      directAttempts: 1,
    })

    // Settled + directChecked: never reconciled again
    callNum = 0
    time += 60_000
    await rpc.session({ sessionID: "s1" })
    await flushAsync()
    assert.equal(callNum, 0)
  })

  it("failed floor lookups are negatively cached under a short TTL and still fail closed", async () => {
    let time = 500_000
    let fetchCalls = 0
    const { hooks } = await setupPlugin({
      now: () => time,
      fetch: async () => {
        fetchCalls++
        throw new Error("market API down")
      },
    })

    const makeEvent = () => ({
      sessionID: "s1",
      request: new Request("https://api.surplusintelligence.ai/min95/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "down-model" }),
      }),
    })

    const first = makeEvent()
    await hooks.request(first)
    assert.equal(fetchCalls, 1)
    assert.equal(new URL(first.request.url).pathname, "/min95/v1/chat/completions")

    // Immediately after: negative cache hit, no refetch, still fails closed
    const second = makeEvent()
    await hooks.request(second)
    assert.equal(fetchCalls, 1)
    assert.equal(new URL(second.request.url).pathname, "/min95/v1/chat/completions")

    // Past the 5s negative TTL: refetch attempted (and still fails closed)
    time += 5_001
    const third = makeEvent()
    await hooks.request(third)
    assert.equal(fetchCalls, 2)
    assert.equal(new URL(third.request.url).pathname, "/min95/v1/chat/completions")
  })

  it("bestOffer: equal-discount rankless offers are a stable tie; rank beats rankless", () => {
    const rankless = [
      { available: true, healthy: true, discount_pct: 96, provider: "a" },
      { available: true, healthy: true, discount_pct: 96, provider: "b" },
    ]
    // NaN comparator would make order unspecified; 0 keeps input order
    assert.deepEqual(bestOffer({ offers: [...rankless] }).provider, "a")
    assert.deepEqual(bestOffer({ offers: [...rankless] }).provider, "a")

    const rankedFirst = bestOffer({
      offers: [
        { available: true, healthy: true, discount_pct: 96, provider: "rankless" },
        { available: true, healthy: true, discount_pct: 96, rank: 1, provider: "ranked" },
      ],
    })
    assert.equal(rankedFirst.provider, "ranked")
  })

  it("teardown clears market cache: markets() after cleanup does not refetch", async () => {
    let time = 600_000
    let marketFetchCount = 0
    const { rpc, cleanup } = await setupPlugin({
      now: () => time,
      fetch: async (url) => {
        if (url.includes("/api/markets/")) {
          marketFetchCount++
          return jsonResponse({ offers: [] })
        }
        throw new Error(`unexpected ${url}`)
      },
    })

    await rpc.markets({ sessionID: "s1" })
    assert.equal(marketFetchCount, 1)

    cleanup()
    time += 120_000 // well past the 60s TTL
    const result = await rpc.markets({ sessionID: "s1" })
    assert.equal(marketFetchCount, 1)
    assert.deepEqual(result.rows, [])
    assert.equal(typeof result.updated, "number")
  })
})

describe("tui-helpers.js", () => {
  it("withTimeout resolves with the promise value and rejects with the promise error", async () => {
    assert.equal(await withTimeout(Promise.resolve(42), 500), 42)
    await assert.rejects(
      withTimeout(Promise.reject(new Error("rpc failure")), 500),
      (error) => error.message === "rpc failure",
    )
    assert.equal(RPC_TIMEOUT_MS, 15_000)
  })

  it("withTimeout rejects at the timeout when the promise never settles", async () => {
    const start = performance.now()
    await assert.rejects(withTimeout(new Promise(() => {}), 20), (error) => error.message === "rpc timeout")
    assert.ok(performance.now() - start >= 15, "rejection happened at the timeout, not instantly")
  })

  it("withTimeout clears the timer on both settle paths (no leaked handles)", async () => {
    const before = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length
    await withTimeout(Promise.resolve("ok"), 60)
    await withTimeout(Promise.reject(new Error("x")), 60).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 5))
    const after = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length
    assert.equal(after, before)
  })

  it("normalizeSettings keeps valid persisted settings, fills missing keys from defaults, drops unknown keys", () => {
    const valid = { sort: "volume", provider: false, trust: true, discount: false, prices: true, estimates: false, balance: true }
    assert.deepEqual(normalizeSettings(valid), { ...defaults, ...valid })
    const partial = { sort: "input" }
    assert.deepEqual(normalizeSettings(partial), { ...defaults, sort: "input" })
    const unknown = { sort: "discount", bogus: true, provider: true }
    const result = normalizeSettings(unknown)
    assert.equal("bogus" in result, false)
    assert.deepEqual(result, { ...defaults, provider: true })
    assert.deepEqual(normalizeSettings(undefined), { ...defaults })
  })

  it("normalizeSettings falls back to the default sort for invalid, unknown, and prototype-chain keys", () => {
    assert.equal(normalizeSettings({ sort: "toString" }).sort, defaults.sort)
    assert.equal(normalizeSettings({ sort: "valueOf" }).sort, defaults.sort)
    assert.equal(normalizeSettings({ sort: "not-a-sort" }).sort, defaults.sort)
    assert.equal(normalizeSettings({ sort: 123 }).sort, defaults.sort)
  })

  it("marketFallbackText covers all precedence branches", () => {
    const markets = (rows) => ({ rows, updated: 1_000 })
    assert.equal(marketFallbackText(markets([]), undefined, false), "No active session")
    assert.equal(marketFallbackText(markets([]), "s1", true), "Market data unavailable (stale)")
    assert.equal(marketFallbackText(undefined, "s1", true), "Market data unavailable (error)")
    assert.equal(marketFallbackText(markets([]), "s1", false), "No enabled surplus models")
    assert.equal(marketFallbackText(undefined, "s1", false), "Loading market data")
    assert.equal(marketFallbackText(markets([{ model: "m", text: "" }]), "s1", false), "Loading market data")
  })
})

describe("default plugin export & tui.tsx transpile", () => {
  it("exports defaultPlugin created via Plugin.define(createSurplusCostPlugin())", async () => {
    assert.equal(defaultPlugin.id, "surplus-cost")
    assert.equal(typeof defaultPlugin.setup, "function")
  })

  it("tui.tsx transpiles cleanly when bun is installed", (t) => {
    const tuiPath = fileURLToPath(new URL("./plugins/surplus-cost/tui.tsx", import.meta.url))
    const res = spawnSync(
      "bun",
      [
        "-e",
        'import { readFileSync } from "node:fs"; const t = new Bun.Transpiler({ loader: "tsx" }); const out = t.transformSync(readFileSync(process.argv[1], "utf8")); if (!out.includes("surplus-cost.tui")) process.exit(1);',
        tuiPath,
      ],
      { encoding: "utf8" },
    )
    if (res.error?.code === "ENOENT") {
      t.skip("bun not installed")
      return
    }
    assert.equal(res.status, 0, res.stderr || res.stdout)
  })
})

const {
  mutedColor,
  errorColor,
  discountColor,
  formatSessionCost,
  formatUpdatedTime,
  formatMarketsHeader,
} = await import("./plugins/surplus-cost/tui-format.js")

describe("tui-format.js: formatSessionCost", () => {
  it("returns no-session / loading / error lines when value is missing", () => {
    assert.equal(formatSessionCost(undefined, undefined, false), "Surplus cost: No active session")
    assert.equal(formatSessionCost(undefined, "s1", false), "Surplus cost: Loading")
    assert.equal(formatSessionCost(undefined, "s1", true), "Surplus cost: Unavailable (error)")
  })

  it("renders zero-cost with pending and stale suffix", () => {
    const value = { micro: 0, settled: 0, pending: 2, directMicro: 0, comparedMicro: 0, compared: 0 }
    assert.equal(
      formatSessionCost(value, "s1", true),
      "Surplus cost: $0.000000 (0 settled / 2 pending) [stale]\nvs. direct: Unknown",
    )
  })

  it("renders None recorded with and without stale suffix", () => {
    const value = { micro: 0, settled: 0, pending: 0, directMicro: 0, comparedMicro: 0, compared: 0 }
    assert.equal(formatSessionCost(value, "s1", false), "Surplus cost: None recorded")
    assert.equal(formatSessionCost(value, "s1", true), "Surplus cost: None recorded [stale]")
  })

  it("renders savings vs. direct with partial compared count and pending", () => {
    const value = { micro: 1_500_000, settled: 3, pending: 1, directMicro: 2_000_000, comparedMicro: 1_400_000, compared: 2 }
    assert.equal(
      formatSessionCost(value, "s1", false),
      "Surplus cost: $1.500000 (3 settled / 1 pending)\nvs. direct: 30.0% saved (2/3)",
    )
    const full = { micro: 1_500_000, settled: 3, pending: 0, directMicro: 2_000_000, comparedMicro: 1_400_000, compared: 3 }
    assert.equal(
      formatSessionCost(full, "s1", true),
      "Surplus cost: $1.500000 (3 settled) [stale]\nvs. direct: 30.0% saved",
    )
  })

  it("renders higher-than-direct, including beyond 100%", () => {
    const higher = { micro: 2_500_000, settled: 2, pending: 0, directMicro: 2_000_000, comparedMicro: 2_400_000, compared: 2 }
    assert.equal(
      formatSessionCost(higher, "s1", false),
      "Surplus cost: $2.500000 (2 settled)\nvs. direct: 20.0% higher",
    )
    const over = { micro: 0, settled: 1, pending: 0, directMicro: 1_000_000, comparedMicro: 3_000_000, compared: 1 }
    assert.match(formatSessionCost(over, "s1", false), /200\.0% higher/)
  })

  it("leaves vs. direct Unknown when no compared requests or zero directMicro", () => {
    const noCompared = { micro: 1_000_000, settled: 1, pending: 0, directMicro: 2_000_000, comparedMicro: 500_000, compared: 0 }
    assert.equal(formatSessionCost(noCompared, "s1", false), "Surplus cost: $1.000000 (1 settled)\nvs. direct: Unknown")
    const noDirect = { micro: 1_000_000, settled: 1, pending: 0, directMicro: 0, comparedMicro: 500_000, compared: 1 }
    assert.equal(formatSessionCost(noDirect, "s1", false), "Surplus cost: $1.000000 (1 settled)\nvs. direct: Unknown")
  })
})

describe("tui-format.js: formatMarketsHeader & formatUpdatedTime", () => {
  it("renders balance value vs Unknown and respects settings.balance=false", () => {
    const withBalance = { balance: true, sort: "discount", estimates: false }
    const withValue = { rows: [{ model: "m" }], updated: 1_000_000_000_000, balance: 2_500_000 }
    assert.equal(
      formatMarketsHeader(withBalance, withValue, false),
      "\nBalance: $2.5000\nSurplus Max Discount (USD/1M)\nBy discount\nUpdated 10:46:40",
    )
    assert.equal(
      formatMarketsHeader(withBalance, { rows: [], updated: 0 }, false),
      "\nBalance: Unknown\nSurplus Max Discount (USD/1M)\nBy discount",
    )
    const noBalance = { balance: false, sort: "discount", estimates: false }
    assert.ok(!formatMarketsHeader(noBalance, withValue, false).includes("Balance"))
  })

  it("renders sort label, falls back to discount for unknown sort keys", () => {
    const settings = { balance: false, sort: "volume", estimates: false }
    assert.equal(
      formatMarketsHeader(settings, undefined, false),
      "Surplus Max Discount (USD/1M)\nBy 24h volume",
    )
    const unknown = { balance: false, sort: "bogus", estimates: false }
    assert.equal(
      formatMarketsHeader(unknown, undefined, false),
      "Surplus Max Discount (USD/1M)\nBy discount",
    )
  })

  it("appends (stale) to Updated line on error, or Market refresh failed when no timestamp", () => {
    const settings = { balance: false, sort: "discount", estimates: false }
    const markets = { rows: [{ model: "m" }], updated: 1_000_000_000_000 }
    assert.ok(formatMarketsHeader(settings, markets, true).endsWith("Updated 10:46:40 (stale)"))
    const noUpdated = { rows: [{ model: "m" }], updated: 0 }
    assert.ok(formatMarketsHeader(settings, noUpdated, true).endsWith("Market refresh failed"))
    assert.ok(!formatMarketsHeader(settings, noUpdated, false).includes("Market refresh failed"))
  })

  it("appends the estimates hint only when settings.estimates is on", () => {
    const on = { balance: false, sort: "discount", estimates: true }
    assert.ok(formatMarketsHeader(on, undefined, false).endsWith("Est. assumes all-in or all-out"))
    const off = { balance: false, sort: "discount", estimates: false }
    assert.ok(!formatMarketsHeader(off, undefined, false).includes("Est. assumes"))
  })

  it("formatUpdatedTime returns undefined for non-finite, non-number, and non-positive inputs", () => {
    for (const bad of [undefined, NaN, Infinity, -Infinity, 0, -1, "1000", null]) {
      assert.equal(formatUpdatedTime(bad), undefined)
    }
    const stamp = 1_000_000_000_000
    const formatted = formatUpdatedTime(stamp)
    assert.match(formatted, /^\d{2}:\d{2}:\d{2}$/)
    assert.equal(formatted, new Date(stamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }))
  })
})

describe("tui-format.js: theme colors", () => {
  it("discountColor tier boundaries: >95 success, 90-95 warning, <90 error, invalid muted", () => {
    const theme = {
      text: { muted: "muted", error: "err", success: "ok", warning: "warn" },
    }
    assert.equal(discountColor(theme, 100), "ok")
    assert.equal(discountColor(theme, 95.5), "ok")
    assert.equal(discountColor(theme, 95), "warn")
    assert.equal(discountColor(theme, 90), "warn")
    assert.equal(discountColor(theme, 89.9), "err")
    assert.equal(discountColor(theme, 0), "err")
    for (const bad of [undefined, NaN, Infinity, -1, 101]) {
      assert.equal(discountColor(theme, bad), "muted")
    }
  })

  it("color helpers fall back through theme token chains", () => {
    assert.equal(mutedColor({ text: { muted: "tm" } }), "tm")
    assert.equal(mutedColor({ muted: "m" }), "m")
    assert.equal(mutedColor({}), undefined)
    assert.equal(errorColor({ text: { error: "te" } }), "te")
    assert.equal(errorColor({ error: "e" }), "e")
    assert.equal(errorColor({ status: { error: "se" } }), "se")
    assert.equal(errorColor({ danger: "d" }), "d")
    assert.equal(errorColor({}), undefined)
    assert.equal(discountColor({ text: { muted: "m" } }, 42), "m")
  })
})
