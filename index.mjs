// OpenKodo as an OpenCode / magpie provider.
//
// An account is an OpenKodo API key (`ok_live_...`). The plugin validates it
// against /api/plugin/usage, declares the live model catalog, and exposes the
// plan, 5-hour and 7-day windows (as % used) to magpie's account card.

const ID = "openkodo"
const BASE = "https://api.openkodo.ai/v1"
const ICON = "https://openkodo.ai/openkodo-logo.svg"
const WEBSITE = "https://openkodo.ai"
const PUBLIC_MODELS = "https://api.openkodo.ai/api/public/models"
const USAGE = "https://api.openkodo.ai/api/plugin/usage"

// OpenKodo's 5-hour and 7-day windows are fixed blocks counted from the
// start of the account's plan period. Each comes back to 100% at the end of
// its block; the API reports that time as resets_5h_at / resets_7d_at.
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
  "MiniMax-M4": { name: "MiniMax M4", context: 1_000_000, output: 131_072, input: 0.8, outputPrice: 3.1, cache: 0.05, efforts: ["low", "medium", "high", "max"], vision: true },
}

// Magpie turns each variant into an OpenCode reasoning level. "none" is a
// real level for the DeepSeek models, so it stays in the list: selecting it
// is the off switch.
const variantsOf = (efforts) =>
  Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))

const hasCapability = (m, name) => {
  const caps = m?.capabilities
  if (Array.isArray(caps)) return caps.map(String).includes(name)
  if (caps && typeof caps === "object") return caps[name] === true
  return false
}

const toolCallOf = (m) => {
  const caps = m?.capabilities
  if (Array.isArray(caps)) {
    const list = caps.map(String)
    if (list.some((c) => c === "tools" || c === "tool_call" || c === "toolcall" || c === "function_calling" || c === "function-calling")) return true
    // A declared capability list without any tool entry means no tool support;
    // a missing list keeps the historical default below.
    if (list.length) return false
  }
  if (caps && typeof caps === "object") {
    if (caps.toolcall === false || caps.tool_call === false || caps.tools === false) return false
    if (caps.toolcall === true || caps.tool_call === true || caps.tools === true) return true
  }
  if (m?.tool_call === false || m?.toolcall === false || m?.supports_tools === false) return false
  if (m?.tool_call === true || m?.toolcall === true || m?.supports_tools === true) return true
  return true
}

const protocolsOf = (m) => {
  const also = []
  if (hasCapability(m, "anthropic")) also.push("@ai-sdk/anthropic")
  if (hasCapability(m, "responses")) also.push("@ai-sdk/openai")
  return also
}

const modalitiesOf = (m) => {
  const declared = m?.architecture?.input_modalities
  const input = (Array.isArray(declared) && declared.length ? declared.map(String) : []).filter(Boolean)
  // Public catalog models declare vision through capabilities instead of
  // architecture.input_modalities; both spellings mean image input.
  if ((hasCapability(m, "vision") || hasCapability(m, "image")) && !input.includes("image")) input.push("image")
  // A vision/image declaration adds image input to a chat model's text input;
  // it never replaces it.
  if (input.includes("image") && !input.includes("text")) input.unshift("text")
  return input.length ? input : ["text"]
}

const isUsableModel = (m) => {
  const kind = typeof m?.kind === "string" ? m.kind.trim() : ""
  if (kind && kind !== "chat") return false
  if (m?.is_active === false) return false
  if (m?.coming_soon === true) return false
  return true
}

// Descriptor fields win over the public catalog, except null/undefined/blank
// values, which must never erase a valid catalog value.
const mergeModel = (catalogModel, descriptor) => {
  const out = { ...(catalogModel ?? {}) }
  for (const [key, value] of Object.entries(descriptor ?? {})) {
    if (value === null || value === undefined) continue
    if (typeof value === "string" && !value.trim()) continue
    out[key] = value
  }
  return out
}

const modelRecord = ({ name, context, output, input, outputPrice, cache, cacheWrite, efforts, inputModalities, reasoning, toolCall, also }) => {
  const levels = efforts ?? []
  const thinks = reasoning ?? levels.length > 0
  const ctx = context || 1_000_000
  const modalities = inputModalities.length ? inputModalities : ["text"]
  const attachment = modalities.includes("image")
  const toolcall = toolCall ?? true
  return {
    name,
    context: ctx,
    output: output || 131_072,
    limit: { context: ctx, input: ctx, output: output || 131_072 },
    cost: {
      input,
      output: outputPrice,
      cache: { read: cache, ...(cacheWrite === undefined || cacheWrite === null ? {} : { write: cacheWrite }) },
    },
    // Config readers use the top-level flags. Model hooks use capabilities.
    reasoning: thinks,
    tool_call: toolcall,
    attachment,
    capabilities: {
      reasoning: thinks,
      toolcall,
      attachment,
      input: Object.fromEntries(["text", "image", "audio", "video", "pdf"].map((k) => [k, modalities.includes(k)])),
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    modalities: { input: modalities, output: ["text"] },
    // OpenCode reads `reasoning`/`variants`; magpie's internalOf folds them
    // into capabilities.reasoning. Both hosts then see the same levels.
    ...(levels.length ? { variants: variantsOf(levels) } : {}),
    ...(also?.length ? { also } : {}),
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

async function fetchUsage(key, signal) {
  const timeout = AbortSignal.timeout(15_000)
  const combined = signal
    ? (typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : signal)
    : timeout
  const res = await fetch(USAGE, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: combined,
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

const MODEL_CHECK_TTL = 5 * 60_000
const MODEL_CHECK_TIMEOUT = 10_000
const MODEL_CHECK_WORKERS = 6

const abortReason = (signal) =>
  signal?.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError" })

async function mapLimit(items, limit, run) {
  const out = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      out[index] = await run(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

// The catalog can list models the API answers 404 for. Keep only models the
// per-model endpoint knows; leave a model in when the check itself fails so
// an outage of this endpoint never empties the picker. Checks are scoped to
// the credential and cached briefly, and run with bounded concurrency.
async function modelExists(id, key, signal, cache) {
  if (signal?.aborted) throw abortReason(signal)
  const cacheKey = `${key ?? ""}\0${id}`
  const now = Date.now()
  const hit = cache.get(cacheKey)
  if (hit && hit.expiresAt > now) return hit.exists
  const timeout = AbortSignal.timeout(MODEL_CHECK_TIMEOUT)
  const combined = signal
    ? (typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : signal)
    : timeout
  try {
    const headers = { Accept: "application/json" }
    if (key) headers.Authorization = `Bearer ${key}`
    const res = await fetch(`${BASE}/models/${encodeURIComponent(id)}`, {
      headers,
      signal: combined,
    })
    if (res.body && typeof res.body.cancel === "function") await res.body.cancel().catch(() => {})
    const exists = res.status !== 404
    if (cache.size > 256) {
      for (const [entry, value] of cache) if (value.expiresAt <= now) cache.delete(entry)
    }
    cache.set(cacheKey, { exists, expiresAt: Date.now() + MODEL_CHECK_TTL })
    return exists
  } catch (e) {
    if (signal?.aborted) throw e
    if (combined?.aborted && !timeout.aborted) throw e
    return true
  }
}

async function fetchModels(key, signal, cache = new Map()) {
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
    const m = mergeModel(byID.get(id), descriptor)
    if (!isUsableModel(m)) continue
    const declared = m.reasoning?.efforts ?? m.reasoning_efforts
    const efforts = Array.isArray(declared) ? [...new Set(declared.filter(e => typeof e === "string" && e.trim()))] : []
    const reasoning = efforts.length > 0 || m.reasoning === true || m.reasoning?.supported === true
      || hasCapability(m, "reasoning")
    // `limit` is the shape OpenCode/Magpie read. Keep context/output at the
    // top level too: older OpenCode hosts read those.
    const context = m.context_length ?? m.limit?.context ?? m.context_window ?? 1_000_000
    const output = m.max_completion_tokens ?? m.max_output_tokens ?? m.limit?.output ?? m.max_output ?? 131_072
    const inputModalities = modalitiesOf(m)
    const cacheWriteMicros = m.offpeak_cache_write_price_micros_per_mtok ?? m.cache_write_price_micros_per_mtok
    out[id] = modelRecord({
      name: m.name || id,
      context,
      output,
      // Show the standard (off-peak) list rate for most of the day, not the
      // peak rate.
      input: Number(m.offpeak_input_price_micros_per_mtok || m.input_price_micros_per_mtok || 0) / 1_000_000,
      outputPrice: Number(m.offpeak_output_price_micros_per_mtok || m.output_price_micros_per_mtok || 0) / 1_000_000,
      cache: Number(m.offpeak_cached_input_price_micros_per_mtok || m.cached_input_price_micros_per_mtok || 0) / 1_000_000,
      ...(cacheWriteMicros === undefined || cacheWriteMicros === null || cacheWriteMicros === ""
        ? {}
        : { cacheWrite: Number(cacheWriteMicros) / 1_000_000 }),
      efforts,
      inputModalities,
      reasoning,
      toolCall: toolCallOf(m),
      also: protocolsOf(m),
    })
  }

  const ids = Object.keys(out)
  if (ids.length) {
    const checks = await mapLimit(ids, MODEL_CHECK_WORKERS, async (id) => [
      id,
      await modelExists(id, key, signal, cache),
    ])
    const alive = {}
    for (const [id, ok] of checks) if (ok) alive[id] = out[id]
    if (Object.keys(alive).length) return alive
  }
  return Object.keys(out).length ? out : fallbackModels()
}

export const OpenKodoAuthPlugin = async () => {
  const modelCache = new Map()
  return {
  config: async (cfg) => {
    cfg.provider ??= {}
    const p = (cfg.provider[ID] ??= {})
    p.name ??= "OpenKodo"
    p.icon ??= ICON
    p.website ??= WEBSITE
    p.npm ??= "@ai-sdk/openai-compatible"
    p.api ??= BASE
    p.models = { ...fallbackModels(), ...(p.models ?? {}) }
  },

  provider: {
    id: ID,
    async models(provider, { auth, signal } = {}) {
      try {
        // Strictly the credential handed to this call: a shared closure key
        // would let one account's listing ride on another account's sign-in.
        return await fetchModels(keyOf(auth), signal, modelCache)
      } catch (e) {
        if (signal?.aborted) throw e
        if (provider?.models && Object.keys(provider.models).length) return provider.models
        const fallback = fallbackModels()
        fallback[Symbol.for("magpie.fellBack")] = true
        return fallback
      }
    },
  },

  auth: {
    provider: ID,
    // magpie reads the provider mark from auth.icon, not from config.provider.
    // Declaring it here is what turns the generic provider box into our logo.
    icon: ICON,
    website: WEBSITE,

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
        async authorize(inputs, opts) {
          const key = String(inputs?.apiKey ?? "").trim()
          if (!key.startsWith("ok_live_")) return { type: "failed", error: "Enter an OpenKodo API key" }
          try {
            const usage = await fetchUsage(key, opts?.signal)
            if (!usage || typeof usage !== "object") throw new Error("OpenKodo usage response was not valid")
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
      return { baseURL: BASE, apiKey: key }
    },

    async usage(getAuth, _provider, opts) {
      const auth = await getAuth()
      const key = keyOf(auth)
      if (!key) return { error: "not signed in", signIn: "expired" }
      try {
        const d = await fetchUsage(key, opts?.signal)
        // A plan is not a dollar balance for any mix of models: each model's
        // monthly limit is the whole plan spent on that model. So every window
        // is shown as a share used, never as credits or dollars.
        const timeMs = (t) => {
          if (t === null || t === undefined || t === "") return undefined
          let ms
          if (typeof t === "number" || /^\d+$/.test(String(t).trim())) {
            const n = Number(t)
            if (!Number.isFinite(n) || n <= 0) return undefined
            ms = n < 1e12 ? n * 1e3 : n
          } else {
            ms = new Date(t).getTime()
          }
          if (!Number.isFinite(ms)) return undefined
          const date = new Date(ms)
          return Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1 ? undefined : ms
        }
        const truncPct = (v) => {
          const x = Math.max(0, Math.min(100, Number(v) || 0))
          return Math.floor(x * 100 + 1e-9) / 100
        }
        const pctOf = (field, used, limit) => {
          if (d[field] !== undefined && d[field] !== null) return truncPct(d[field])
          const u = Number(used || 0)
          const l = Number(limit || 0)
          return l > 0 ? truncPct((100 * u) / l) : 0
        }
        const iso = (t) => {
          const ms = timeMs(t)
          return ms === undefined ? undefined : new Date(ms).toISOString()
        }
        // Older servers sent only the block start (oldest_*); the block ends
        // one window later.
        const blockEnd = (resets, start, span) => {
          const resetMs = timeMs(resets)
          if (resetMs !== undefined) return { resetsAt: new Date(resetMs).toISOString(), span: Math.round(span / 1e3) }
          const startMs = timeMs(start)
          if (startMs !== undefined) return { resetsAt: new Date(startMs + span).toISOString(), span: Math.round(span / 1e3) }
          return { span: Math.round(span / 1e3) }
        }

        const periodEnd = iso(d.period_end)
        const hasPct = (field) => d[field] !== null && d[field] !== undefined && Number.isFinite(Number(d[field]))
        const has5h = hasPct("window_5h_used_pct") || Number(d.credits_per_5h_micros || 0) > 0
        const has7d = hasPct("window_7d_used_pct") || Number(d.credits_per_week_micros || 0) > 0
        const hasPlan = hasPct("plan_used_pct") || Number(d.credits_included_micros || 0) > 0

        // Magpie's UsageWindow contract: `used` is a 0–100 percentage and
        // `span` is in seconds. Amount and limit are the same percentage.
        const shareWindow = (name, used, extra = {}) => ({
          name,
          used,
          ...extra,
        })
        const reset5h = blockEnd(d.resets_5h_at, d.oldest_5h, FIVE_HOURS)
        const reset7d = blockEnd(d.resets_7d_at, d.oldest_7d, SEVEN_DAYS)
        const window5h = has5h
          ? shareWindow("5 hours", pctOf("window_5h_used_pct", d.cost_5h_micros, d.credits_per_5h_micros), {
              ...reset5h,
            })
          : null
        const window7d = has7d
          ? shareWindow("7 days", pctOf("window_7d_used_pct", d.cost_7d_micros, d.credits_per_week_micros), {
              ...reset7d,
            })
          : null
        const remainingMicros = Number(d.credits_remaining_micros || 0)
        const includedMicros = Number(d.credits_included_micros || 0)
        const spanMonth = 30 * 24 * 3600
        const monthWindow = hasPlan
          ? shareWindow("Plan", pctOf("plan_used_pct", includedMicros - remainingMicros, includedMicros), {
              span: spanMonth,
              ...(periodEnd ? { resetsAt: periodEnd } : {}),
            })
          : null
        const requestUsed = Number(d.model_window?.used ?? d.requests_5h ?? 0)
        const requestLimit = Number(d.model_window?.limit ?? d.requests_limit_5h ?? 0)
        // The request guardrail is a count, not money. Magpie flips a
        // window's amount to its left count in Left mode (limit - amount),
        // which makes the figure read as used/total beside a remaining
        // percentage. Send the used count as display alone (no amount, limit
        // or unit) so it stays used/total in both modes, as OpenKodo's
        // console and CLI show it; `used` still drives the percentage and
        // the meter.
        const requestWindow = requestLimit > 0
          ? {
              name: d.model_window?.model ? `Requests / 5h · ${d.model_window.model}` : "Requests / 5h",
              used: truncPct((100 * requestUsed) / requestLimit),
              aside: true,
              span: FIVE_HOURS / 1000,
              ...(requestUsed > 0
                ? { display: `${requestUsed.toLocaleString("en-US")} / ${requestLimit.toLocaleString("en-US")}` }
                : {}),
              ...(d.model_window?.model ? { models: [d.model_window.model] } : {}),
            }
          : null
        return {
          plan: d.plan,
          user: d.email,
          signIn: "renewed",
          windows: [
            ...(window5h ? [window5h] : []),
            ...(window7d ? [window7d] : []),
            ...(monthWindow ? [monthWindow] : []),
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
