import type { Plugin } from "@opencode/plugin"
import { Usage, type UsageResult, type UsageWindow } from "./rpc.ts"
import { limitsText, remainingPercent, warningLevel, windowLabel } from "./format.ts"

export default {
  id: "opencode-openai-usage",
  async setup(ctx) {
    let cached: { accountID: string; time: number; usage: UsageResult } | undefined

    async function readUsage(signal: AbortSignal): Promise<UsageResult> {
      const connection = await ctx.integration.connection.active("openai")
      const auth = connection ? await ctx.integration.connection.resolve(connection) : undefined
      if (auth?.type !== "oauth") return { windows: [] }

      const payload = JSON.parse(Buffer.from(auth.access.split(".")[1], "base64url").toString())
      const accountID = payload["https://api.openai.com/auth"]?.chatgpt_account_id
      if (typeof accountID !== "string") return { windows: [] }
      if (cached?.accountID === accountID && Date.now() - cached.time < 60_000) return cached.usage

      const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
        headers: {
          Authorization: `Bearer ${auth.access}`,
          "ChatGPT-Account-Id": accountID,
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      if (!response.ok) throw new Error(`ChatGPT usage request failed (${response.status})`)

      const body = (await response.json()) as {
        rate_limit?: { primary_window?: UsageWindow | null; secondary_window?: UsageWindow | null }
      }
      const windows = [body.rate_limit?.primary_window, body.rate_limit?.secondary_window].filter(
        (item): item is UsageWindow =>
          item != null &&
          Number.isFinite(item.used_percent) &&
          Number.isFinite(item.limit_window_seconds) &&
          Number.isFinite(item.reset_at),
      ).map(({ used_percent, limit_window_seconds, reset_at }) => ({
        used_percent, limit_window_seconds, reset_at,
      }))
      const usage = { windows }
      if (cached?.accountID !== accountID) warned.clear()
      cached = { accountID, time: Date.now(), usage }
      return usage
    }

    const warned = new Map<number, { reset: number; level: number }>()
    await ctx.rpc.register(Usage, {
      get: (_, { signal }) => readUsage(signal),
    })

    // Older servers can still use the terminal widgets.
    if (!ctx.session.form) return
    const forms = ctx.session.form
    const source = "opencode-openai-usage"
    async function show(sessionID: string, title: string, windows: UsageWindow[]) {
      const summary = windows.map(w => `${windowLabel(w.limit_window_seconds)}: ${remainingPercent(w.used_percent)}%`).join(", ")
      await forms.create({
        sessionID, title: summary ? `${title} · ${summary} left` : "OpenAI usage unavailable",
        metadata: { source },
        fields: [{
          key: "action",
          type: "string",
          title: windows.length ? "Remaining allowance" : "Connection status",
          description: limitsText(windows),
          options: [{ value: "done", label: "Done" }],
          default: "done",
          custom: false,
        }],
      })
    }

    await ctx.command.transform(editor => {
      editor.add({
        name: "limits",
        description: "Show remaining OpenAI allowance and reset times",
        async execute({ sessionID }) {
          const usage = await readUsage(AbortSignal.timeout(12_000)).catch(() => undefined)
          for (const form of await forms.list({ sessionID })) {
            if (form.metadata?.source === source) {
              await forms.cancel({ sessionID, formID: form.id, message: "Refreshed" })
            }
          }
          await show(sessionID, "OpenAI usage", usage?.windows ?? [])
        },
      })
    })

    const configured = ctx.options.warningThresholds
    const thresholds = Array.isArray(configured)
      ? configured.filter(n => Number.isInteger(n) && n >= 0 && n <= 100)
      : [25, 10]
    if (!thresholds.length) return

    let checking = false
    await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
      if (checking) return
      checking = true
      try {
        const session = await ctx.session.get({ sessionID })
        if (session.parentID || session.model?.providerID !== "openai") return
        const { windows } = await readUsage(AbortSignal.timeout(12_000))
        const alerts = windows.flatMap(window => {
          const level = warningLevel(window, thresholds, warned.get(window.limit_window_seconds))
          return level === undefined ? [] : [{ window, level }]
        })
        if (!alerts.length || (await forms.list({ sessionID })).length) return
        await show(sessionID, "Low OpenAI allowance", alerts.map(a => a.window))
        for (const { window, level } of alerts) {
          warned.set(window.limit_window_seconds, { reset: window.reset_at, level })
        }
      } catch {
        // A failed quota check must never fail a session.
      } finally {
        checking = false
      }
    })
  },
} satisfies Plugin.Plugin
