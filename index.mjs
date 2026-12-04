// OpenKodo as an OpenCode / magpie provider.
//
// An account is an OpenKodo API key (`ok_live_...`). The plugin validates it
// against /api/plugin/usage, declares the live model catalog, and exposes the
// credit balance and 5-hour request window to magpie's account card.

const ID = "openkodo"
const BASE = "https://api.openkodo.dev/v1"
const ICON = "https://openkodo.dev/favicon.svg"
const PUBLIC_MODELS = "https://api.openkodo.dev/api/public/models"
const USAGE = "https://api.openkodo.dev/api/plugin/usage"

// OpenKodo's windows are rolling, not calendar-based, so the reset time is
// when the oldest spend in the window falls out — not a fixed midnight.
const FIVE_HOURS = 5 * 60 * 60_000
const SEVEN_DAYS = 7 * 24 * 60 * 60_000
// Offline fallback only. The live catalogs are authoritative; these are the
// official standard (off-peak) USD list rates. They exist so a host that
// cannot reach either catalog still shows the models we serve today, with
// their real context windows and thinking levels, instead of stale cards
// with a 200k ceiling and no effort picker.
const FALLBACK = {
  "deepseek-v4.1-flash-1017": { name: "DeepSeek V4.1 Flash 1017", context: 1_000_000, output: 65_536, input: 0.15, outputPrice: 0.6, cache: 0.003, efforts: ["none", "low", "high", "max"], vision: true },
  "deepseek-v4.1-flash-economy": { name: "DeepSeek V4.1 Flash Economy", context: 1_000_000, output: 65_536, input: 0.12, outputPrice: 0.48, cache: 0.0024, efforts: ["none", "low", "high", "max"], vision: true },
  "deepseek-v4-pro-0813": { name: "DeepSeek V4 Pro 0813", context: 1_000_000, output: 131_072, input: 0.66, outputPrice: 1.98, cache: 0.022, efforts: ["none", "low", "high", "max"] },
  "glm-5.3": { name: "GLM-5.3", context: 1_000_000, output: 131_072, input: 1.4, outputPrice: 4.4, cache: 0.26, efforts: ["low", "medium", "high"] },
  "glm-5.3-flash": { name: "GLM-5.3 Flash", context: 1_000_000, output: 131_072, input: 0.15, outputPrice: 0.5, cache: 0.03, efforts: ["low", "medium", "high"] },
  "glm-5.3-flashx": { name: "GLM-5.3 FlashX", context: 131_072, output: 98_304, input: 0.3944, outputPrice: 1.3803, cache: 0.1124, efforts: ["low", "medium", "high"] },
  hy4: { name: "Hunyuan 4", context: 1_000_000, output: 65_536, input: 0.8333, outputPrice: 2.5, cache: 0.0417, efforts: ["low", "medium", "high"] },
  "hy4-flash": { name: "Hunyuan 4 Flash", context: 1_000_000, output: 131_072, input: 0.0694, outputPrice: 0.2778, cache: 0.0028, efforts: ["low", "medium", "high"] },
  "gpt-6.2-sol": { name: "GPT 6.2 Sol", context: 1_052_672, output: 128_000, input: 0.2778, outputPrice: 1.3889, cache: 0.0139, efforts: ["low", "medium", "high", "xhigh", "max"], vision: true },
  "gpt-6.2-astra": { name: "GPT 6.2 Astra", context: 1_052_672, output: 128_000, input: 1.1111, outputPrice: 5.5556, cache: 0.0556, efforts: ["low", "medium", "high", "xhigh", "max"], vision: true },
  "gpt-6.1-terra": { name: "GPT 6.1 Terra", context: 1_050_000, output: 128_000, input: 0.1389, outputPrice: 0.6944, cache: 0.0069, efforts: ["low", "medium", "high", "xhigh", "max"], vision: true },
  "MiniMax-M4": { name: "MiniMax M4", context: 1_000_000, output: 131_072, input: 0.8, outputPrice: 3.1, cache: 0.05, efforts: ["low", "medium", "high", "max"], vision: true },
}

const effortsOf = (m) => {
  const list = m?.reasoning?.efforts ?? m?.reasoning_efforts
  return Array.isArray(list) ? list.map(String).filter(Boolean) : []
}

// Magpie turns each variant into an OpenCode reasoning level. "none" is a
// real level for the DeepSeek models, so it stays in the list: selecting it
// is the off switch.
const variantsOf = (efforts) =>
  Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))

const modalitiesOf = (m) => {
  const input = m?.architecture?.input_modalities
  return Array.isArray(input) && input.length ? input.map(String) : ["text"]
}

const modelRecord = ({ name, context, output, input, outputPrice, cache, efforts, inputModalities, reasoning }) => {
  const levels = efforts ?? []
  const thinks = reasoning ?? levels.length > 0
  const ctx = context || 1_000_000
  return {
    name,
    limit: { context: ctx, input: ctx, output: output || 131_072 },
    cost: { input, output: outputPrice, cache: { read: cache } },
    tool_call: true,
    attachment: inputModalities.includes("image"),
    modalities: { input: inputModalities.length ? inputModalities : ["text"], output: ["text"] },
    // OpenCode reads `reasoning`/`variants`; magpie's internalOf folds them
    // into capabilities.reasoning. Both hosts then see the same levels.
    ...(thinks ? { reasoning: true } : {}),
    ...(levels.length ? { variants: variantsOf(levels) } : {}),
  }
}

const fallbackModels = () =>
  Object.fromEntries(
    Object.entries(FALLBACK).map(([id, m]) => [
      id,
      modelRecord({
        name: m.name,
        context: m.context,
        output: m.output,
        input: m.input,
        outputPrice: m.outputPrice,
        cache: m.cache,
        efforts: m.efforts,
        inputModalities: m.vision ? ["text", "image"] : ["text"],
      }),
    ]),
  )

const keyOf = (auth) => String(auth?.key ?? auth?.access ?? "").trim()

async function fetchUsage(key) {
  const res = await fetch(USAGE, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const error = new Error(body?.error?.message || `OpenKodo usage failed (${res.status})`)
    error.status = res.status
    throw error
  }
  return body
}

async function fetchModelList(url, headers, signal) {
  const res = await fetch(url, { headers, signal })
  if (!res.ok) throw new Error(`OpenKodo model list failed (${res.status})`)
  const body = await res.json()
  const models = body?.data ?? body?.models
  if (!Array.isArray(models)) throw new Error("OpenKodo model list was not valid")
  return models.filter(m => typeof (m?.code || m?.id) === "string" && (m.code || m.id).trim())
}

async function fetchModels(key, signal) {
  // The account list supplies efforts and available IDs. The public catalog
  // supplies prices and limits even when /v1/models only gives descriptors.
  const [accountResult, publicResult] = await Promise.allSettled([
    key
      ? fetchModelList(`${BASE}/models`, { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal)
      : Promise.resolve([]),
    fetchModelList(PUBLIC_MODELS, { Accept: "application/json" }, signal),
  ])
  const account = accountResult.status === "fulfilled" ? accountResult.value : []
  const catalog = publicResult.status === "fulfilled" ? publicResult.value : []
  const byID = new Map(catalog.map(m => [m.code || m.id, m]))
  const models = account.length ? account : catalog
  if (!models.length) throw new Error("OpenKodo model list was empty or unavailable")
  const out = {}
  for (const descriptor of models) {
    const id = descriptor.code || descriptor.id
    const m = { ...byID.get(id), ...descriptor }
    const declared = m.reasoning?.efforts ?? m.reasoning_efforts
    const efforts = Array.isArray(declared) ? [...new Set(declared.filter(e => typeof e === "string" && e.trim()))] : []
    const reasoning = efforts.length > 0 || m.reasoning === true || m.reasoning?.supported === true
      || m.capabilities?.reasoning === true || (Array.isArray(m.capabilities) && m.capabilities.includes("reasoning"))
    // `limit` is the shape OpenCode/Magpie read. Keep context/output at the
    // top level too: older OpenCode hosts read those.
    const context = m.context_length ?? m.limit?.context ?? m.context_window ?? 1_000_000
    const output = m.max_completion_tokens ?? m.max_output_tokens ?? m.limit?.output ?? m.max_output ?? 131_072
    const inputModalities = modalitiesOf(m)
    out[id] = {
      name: m.name || id,
      context,
      output,
      limit: { context, input: context, output },
      // Config readers use the top-level flag. Model hooks use capabilities.
      reasoning,
      capabilities: {
        reasoning,
        toolcall: true,
        attachment: inputModalities.includes("image"),
        input: Object.fromEntries(["text", "image", "audio", "video", "pdf"].map((k) => [k, inputModalities.includes(k)])),
        output: { text: true, image: false, audio: false, video: false, pdf: false },
      },
      modalities: { input: inputModalities, output: ["text"] },
      tool_call: true,
      attachment: inputModalities.includes("image"),
      ...(efforts.length ? { variants: variantsOf(efforts) } : {}),
      cost: {
        // Show the standard (off-peak) list rate for most of the day, not the
        // peak rate.
        input: Number(m.offpeak_input_price_micros_per_mtok || m.input_price_micros_per_mtok || 0) / 1_000_000,
        output: Number(m.offpeak_output_price_micros_per_mtok || m.output_price_micros_per_mtok || 0) / 1_000_000,
        cache: { read: Number(m.offpeak_cached_input_price_micros_per_mtok || m.cached_input_price_micros_per_mtok || 0) / 1_000_000 },
      },
    }
  }

  return Object.keys(out).length ? out : fallbackModels()
}

export const OpenKodoAuthPlugin = async () => {
  // The last key the host validated. provider.models() has no credential
  // argument, so this is what lets it read the authenticated descriptor (the
  // only source that carries reasoning.efforts) instead of the public
  // catalog. Per plugin instance, so tests and hosts never share a key.
  let sessionKey = ""

  return {
  config: async (cfg) => {
    cfg.provider ??= {}
    const p = (cfg.provider[ID] ??= {})
    p.name ??= "OpenKodo"
    p.icon ??= ICON
    p.npm ??= "@ai-sdk/openai-compatible"
    p.api ??= BASE
    p.models = { ...fallbackModels(), ...(p.models ?? {}) }
  },

  provider: {
    id: ID,
    async models(provider, { auth, signal } = {}) {
      try {
        return await fetchModels(keyOf(auth) || sessionKey, signal)
      } catch {
        return provider?.models && Object.keys(provider.models).length ? provider.models : fallbackModels()
      }
    },
  },

  auth: {
    provider: ID,
    // magpie reads the provider mark from auth.icon, not from config.provider.
    // Declaring it here is what turns the generic provider box into our logo.
    icon: ICON,

    methods: [
      {
        type: "api",
        label: "OpenKodo API key",
        keyless: true,
        prompts: [
          {
            type: "password",
            key: "apiKey",
            message: "OpenKodo API key (Console → API keys)",
            placeholder: "ok_live_...",
            validate: (v) => (String(v ?? "").trim().startsWith("ok_live_") ? undefined : "Enter an OpenKodo API key"),
          },
        ],
        async authorize(inputs) {
          const key = String(inputs?.apiKey ?? "").trim()
          if (!key.startsWith("ok_live_")) return { type: "failed", error: "Enter an OpenKodo API key" }
          try {
            const usage = await fetchUsage(key)
            if (!usage?.plan) throw new Error("OpenKodo usage response was not valid")
            sessionKey = key
            return {
              type: "success",
              key,
              metadata: { plan: usage.plan, email: usage.email },
            }
          } catch (e) {
            return { type: "failed", error: e?.message || "OpenKodo rejected this key" }
          }
        },
      },
    ],

    async loader(getAuth) {
      const auth = await getAuth()
      const key = keyOf(auth)
      if (!key) return {}
      sessionKey = key
      return { baseURL: BASE, apiKey: key }
    },

    async usage(getAuth) {
      const auth = await getAuth()
      const key = keyOf(auth)
      if (!key) return { error: "not signed in", signIn: "expired" }
      try {
        const d = await fetchUsage(key)
        // Plan credits are OpenKodo's usage unit, not dollars.
        const credits = (micros) => Math.round(Number(micros || 0) / 10_000) / 100
        const remaining = credits(d.credits_remaining_micros)
        const included = credits(d.credits_included_micros)
        const spent = Math.max(0, Math.round((included - remaining) * 100) / 100)
        const used5h = credits(d.cost_5h_micros)
        const cap5h = credits(d.credits_per_5h_micros)
        const used7d = credits(d.cost_7d_micros)
        const cap7d = credits(d.credits_per_week_micros)
        // The card can estimate how many requests are left at the account's
        // current burn rate. This makes a large agent request legible.
        const requests5h = Number(d.requests_5h ?? d.model_window?.used ?? 0)
        const avgCredit5h = requests5h > 0 ? used5h / requests5h : 0
        const requestsLeft5h = avgCredit5h > 0 ? Math.max(0, Math.floor((cap5h - used5h) / avgCredit5h)) : null
        const periodEnd = d.period_end ? new Date(d.period_end).toISOString() : undefined
        // Each window is rolling: the cap frees up when the oldest spend in it
        // ages out. A window with no spend has nothing to expire.
        const rollingReset = (oldest, span) =>
          oldest ? new Date(new Date(oldest).getTime() + span).toISOString() : undefined

        // Magpie's UsageWindow contract: `used` is a 0–100 percentage,
        // `amount` is the used count in the window's unit, `limit` is the
        // cap, and `span` is in seconds. Credits are the plan's unit.
        const windowOf = (name, amount, limit, unit, extra = {}) => {
          if (!(limit > 0)) return null
          return {
            name,
            used: Math.round(Math.min(100, Math.max(0, (100 * amount) / limit)) * 100) / 100,
            amount,
            limit,
            unit,
            ...extra,
          }
        }
        const window5h = cap5h > 0
          ? windowOf("5 hours", used5h, cap5h, "credits", {
              span: FIVE_HOURS / 1000,
              display: `${used5h.toFixed(2)} / ${cap5h.toFixed(2)} credits${requestsLeft5h !== null ? ` · ~${requestsLeft5h.toLocaleString()} left` : ""}`,
              ...(requestsLeft5h !== null ? {
                note: `At your recent average of ${avgCredit5h.toFixed(2)} credits per request, about ${requestsLeft5h.toLocaleString()} requests remain in this window.`,
              } : {}),
              ...(rollingReset(d.oldest_5h, FIVE_HOURS) ? { resetsAt: rollingReset(d.oldest_5h, FIVE_HOURS) } : {}),
            })
          : null
        const window7d = cap7d > 0
          ? windowOf("7 days", used7d, cap7d, "credits", {
              span: SEVEN_DAYS / 1000,
              display: `${used7d.toFixed(2)} / ${cap7d.toFixed(2)} credits`,
              ...(rollingReset(d.oldest_7d, SEVEN_DAYS) ? { resetsAt: rollingReset(d.oldest_7d, SEVEN_DAYS) } : {}),
            })
          : null
        const monthWindow = included > 0
          ? windowOf("Month", spent, included, "credits", {
              display: `${remaining.toFixed(2)} credits left of ${included.toFixed(2)}`,
              ...(periodEnd ? { resetsAt: periodEnd } : {}),
            })
          : {
              // Welcome-credit accounts have no monthly plan credits, so a percentage
              // against $0 would be nonsense. Magpie's balance-shaped window
              // says exactly what is left.
              name: "Month",
              balance: remaining,
              unit: "credits",
              display: `${remaining.toFixed(2)} credits remaining`,
            }
        const requestUsed = Number(d.model_window?.used ?? d.requests_5h ?? 0)
        const requestLimit = Number(d.model_window?.limit ?? d.requests_limit_5h ?? 0)
        const requestWindow = windowOf(
          d.model_window?.model ? `Requests / 5h · ${d.model_window.model}` : "Requests / 5h",
          requestUsed,
          requestLimit,
          "requests",
          {
            span: FIVE_HOURS / 1000,
            display: `${requestUsed.toLocaleString()} / ${requestLimit.toLocaleString()}`,
            ...(d.model_window?.model ? { models: [d.model_window.model] } : {}),
          },
        )
        return {
          plan: d.plan,
          user: d.email,
          windows: [
            ...(window5h ? [window5h] : []),
            ...(window7d ? [window7d] : []),
            monthWindow,
            ...(requestWindow ? [requestWindow] : []),
          ].filter(Boolean),
        }
      } catch (e) {
        return { error: e?.message || "OpenKodo usage unavailable", signIn: e?.status === 401 ? "expired" : "kept" }
      }
    },
  },
  }
}

export default OpenKodoAuthPlugin
