import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, onCleanup, For } from "solid-js"
import { SurplusCost } from "./rpc.js"
import { defaults, sorts, fields, sortRows, rowText } from "./display.js"
import { mutedColor, errorColor, discountColor, formatSessionCost, formatMarketsHeader } from "./tui-format.js"
import { RPC_TIMEOUT_MS, withTimeout, normalizeSettings, marketFallbackText } from "./tui-helpers.js"

const SESSION_POLL_INTERVAL_MS = 5_000
const MARKET_POLL_INTERVAL_MS = 60_000

type SessionValue = {
  micro: number
  settled: number
  pending: number
  directMicro: number
  comparedMicro: number
  compared: number
}

type MarketRow = {
  model: string
  text: string
  discount?: number
  input?: number
  output?: number
  volume?: number
  provider?: string
  trusted?: boolean
}

type MarketData = {
  rows: MarketRow[]
  updated: number
  balance?: number
}

type RefreshOptions = { force?: boolean; bypassCache?: boolean }
type Refresh = (opts?: RefreshOptions) => Promise<void>

type PollingOptions<T> = {
  sessionID: string | undefined
  intervalMs: number
  invoke: (bypassCache: boolean) => Promise<T>
  onReset: () => void
  onSuccess: (result: T) => void
  onError: () => void
}

function startPolling<T>(options: PollingOptions<T>): Refresh {
  const { sessionID, intervalMs, invoke, onReset, onSuccess, onError } = options
  let active = true
  let busy = false
  let seq = 0
  onReset()
  const refresh: Refresh = async ({ force = false, bypassCache = false } = {}) => {
    if (!sessionID) return
    if (!force && busy) return
    const id = ++seq
    busy = true
    try {
      const result = await withTimeout(invoke(bypassCache), RPC_TIMEOUT_MS)
      if (active && id === seq) onSuccess(result)
    } catch {
      if (active && id === seq) onError()
    } finally {
      busy = false
    }
  }
  void refresh({ force: true })
  const timer = setInterval(() => void refresh(), intervalMs)
  onCleanup(() => {
    active = false
    clearInterval(timer)
  })
  return refresh
}

export default Plugin.define({
  id: "surplus-cost.tui",
  setup(ctx) {
    const rpc = ctx.client.rpc(SurplusCost)
    const [settings, updateSettings] = ctx.storage.store("surplus-display", { initial: defaults })
    const display = () => normalizeSettings(settings as any)
    let triggerRefresh: (() => Promise<void>) | undefined

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "surplus.sort",
          title: "Surplus: Change sort order",
          palette: true,
          run: async () => {
            const chosen = await ctx.ui.dialog.select({
              title: "Surplus Sort Order",
              current: display().sort,
              options: Object.entries(sorts).map(([value, title]) => ({ value, title })),
            })
            if (chosen) await updateSettings((draft) => { draft.sort = chosen })
          },
        },
        {
          id: "surplus.fields",
          title: "Surplus: Change display fields",
          palette: true,
          run: async () => {
            let current: string | undefined
            while (true) {
              const chosen = await ctx.ui.dialog.select({
                title: "Surplus Display Fields (select to toggle, Esc to close)",
                ...(current ? { current } : {}),
                options: Object.entries(fields).map(([value, title]) => ({
                  value,
                  title: `${(display() as any)[value] ? "☑" : "☐"} ${title}`,
                })),
              })
              if (!chosen || !(chosen in fields)) break
              current = chosen
              await updateSettings((draft) => {
                ;(draft as any)[chosen] = !(display() as any)[chosen]
              })
            }
          },
        },
        {
          id: "surplus.refresh",
          title: "Surplus: Refresh",
          palette: true,
          run: async () => {
            await triggerRefresh?.()
          },
        },
      ],
    }))

    return ctx.ui.slot({
      append: "sidebar.content",
      render: (props) => {
        const [value, setValue] = createSignal<SessionValue>()
        const [sessionError, setSessionError] = createSignal(false)
        const [markets, setMarkets] = createSignal<MarketData>()
        const [marketsError, setMarketsError] = createSignal(false)

        let activeSessionRefresh: Refresh | undefined
        let activeMarketRefresh: Refresh | undefined

        const runManualRefresh = async () => {
          await Promise.all([
            activeSessionRefresh?.({ force: true }),
            activeMarketRefresh?.({ force: true, bypassCache: true }),
          ])
        }
        triggerRefresh = runManualRefresh
        onCleanup(() => {
          if (triggerRefresh === runManualRefresh) triggerRefresh = undefined
        })

        createEffect(() => {
          const sessionID = props.sessionID
          let prevSettled: number | undefined
          const refresh = startPolling({
            sessionID,
            intervalMs: SESSION_POLL_INTERVAL_MS,
            invoke: () => rpc.session({ sessionID }),
            onReset: () => {
              setValue(undefined)
              setSessionError(false)
            },
            onSuccess: (result) => {
              const settledIncreased = prevSettled !== undefined && result.settled > prevSettled
              prevSettled = result.settled
              setValue(result)
              setSessionError(false)
              if (settledIncreased) {
                void activeMarketRefresh?.({ force: true, bypassCache: false })
              }
            },
            onError: () => setSessionError(true),
          })
          activeSessionRefresh = refresh
          onCleanup(() => {
            if (activeSessionRefresh === refresh) activeSessionRefresh = undefined
          })
        })

        createEffect(() => {
          const sessionID = props.sessionID
          const refresh = startPolling<MarketData>({
            sessionID,
            intervalMs: MARKET_POLL_INTERVAL_MS,
            invoke: (bypassCache) =>
              (rpc.markets as (args: { sessionID: string; refresh?: boolean }) => Promise<MarketData>)(
                bypassCache ? { sessionID, refresh: true } : { sessionID },
              ),
            onReset: () => setMarketsError(false),
            onSuccess: (result) => {
              setMarkets(result)
              setMarketsError(false)
            },
            onError: () => setMarketsError(true),
          })
          activeMarketRefresh = refresh
          onCleanup(() => {
            if (activeMarketRefresh === refresh) activeMarketRefresh = undefined
          })
        })

        const sortedRows = createMemo(() => {
          const m = markets()
          return m ? sortRows(m.rows, display().sort) : undefined
        })

        return (
          <box flexDirection="column">
            <text fg={sessionError() && !value() ? errorColor(ctx.theme) : mutedColor(ctx.theme)}>
              {formatSessionCost(value(), props.sessionID, sessionError())}
            </text>
            <text fg={mutedColor(ctx.theme)}>
              {formatMarketsHeader(display(), markets(), marketsError())}
            </text>
            <For
              each={sortedRows()}
              fallback={
                <text fg={marketsError() && !markets() ? errorColor(ctx.theme) : mutedColor(ctx.theme)}>
                  {marketFallbackText(markets(), props.sessionID, marketsError())}
                </text>
              }
            >
              {(row) => {
                const line = createMemo(() => {
                  const detail = rowText(row, display(), markets()?.balance)
                  return detail ? `\n${row.model}\n${detail}` : `\n${row.model}`
                })
                return <text fg={discountColor(ctx.theme, row.discount)}>{line()}</text>
              }}
            </For>
          </box>
        )
      },
    })
  },
})
