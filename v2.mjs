// v2 host entry point (OpenCode 2.x / magpie).
//
// Those hosts load the package exports["."] and require its default to be
// { id, setup(ctx) }. The 1.x plugin in ./index.mjs is a function returning
// { config, provider, auth }, which 1.x understands but 2.x does not. This file
// adapts one to the other using only the real OpenCode 2.x host contract:
//
//   - ctx.integration.connection.active(id) / .resolve(connection)
//         read the credential the user stored for this integration.
//   - ctx.integration.transform(draft => draft.method.update(...))
//         registers the API-key sign-in method with the host.
//   - ctx.provider.transform(editor => ...)  (or ctx.catalog.transform)
//         edits the provider catalog before models resolve.
//   - ctx.aisdk.sdk((event) => ...)
//         routes requests through the stored credential at request time.
//
// The 1.x-only surfaces (plugin.config(cfg), ctx.auth.get/method/provider,
// ctx.provider.set) do not exist on a 2.x host. plugin.config() is never
// invoked here: in 1.x it merges the offline FALLBACK catalog under whatever
// models are already present, which would silently resurrect stale offline
// models over the live catalog on 2.x. Live models come from
// provider.models() alone; on a host that predates the 2.x context (the
// legacy test mock) the previously published models are kept instead of
// being mixed with FALLBACK.
//
// Only what 2.x can actually act on is forwarded. Chat hooks that need a
// session, plus magpie usage card, are 1.x-only and stay there.

import * as v1 from "./index.mjs"

const ID = "openkodo"
const NAME = "OpenKodo"
const BASE = "https://api.openkodo.dev/v1"
const WEBSITE = "https://openkodo.dev"
const PACKAGE = "@ai-sdk/openai-compatible"
const ICON = "https://openkodo.dev/openkodo-logo.svg"

const readKey = (auth) => String(auth?.key ?? auth?.access ?? "").trim()

const isRecord = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))

const modelEntries = (models) => {
  if (Array.isArray(models)) return models.filter(isRecord).map((m) => [String(m.id ?? m.code ?? ""), m])
  if (models instanceof Map) return [...models.entries()].filter(([, m]) => isRecord(m))
  if (isRecord(models)) return Object.entries(models).filter(([, m]) => isRecord(m))
  return []
}

// Normalise a 1.x model record ({ name, limit, cost, variants, ... }) into
// the 2.x ModelInfo shape. Fields already in 2.x form pass through.
const toModelInfo = (raw, fallbackID) => {
  const id = String(raw?.id ?? raw?.code ?? fallbackID ?? "").trim()
  if (!id) return null
  const limit = isRecord(raw.limit) ? raw.limit : {}
  const context = limit.context ?? raw.context ?? raw.context_window ?? raw.context_length ?? 1000000
  const output = limit.output ?? raw.output ?? raw.max_output ?? 131072
  const contextNum = Number(context) || 1000000
  const outputNum = Number(output) || 131072
  const attempts = Object.keys(raw.variants ?? {})
  const reasoning = raw.reasoning ?? raw.capabilities?.reasoning ?? (attempts.length > 0 ? true : undefined)
  const cost = isRecord(raw.cost) ? raw.cost : undefined
  const keptCost = cost ? { input: cost.input ?? 0, output: cost.output ?? 0, ...(isRecord(cost.cache) ? { cache: cost.cache } : {}) } : null
  const model = {
    id,
    providerID: raw.providerID ?? ID,
    name: raw.name ?? id,
    ...(raw.family ? { family: raw.family } : {}),
    api: isRecord(raw.api) ? raw.api : {
      id,
      type: "aisdk",
      package: PACKAGE,
      url: typeof raw.url === "string" ? raw.url : BASE,
    },
    limit: { context: contextNum, input: Number(limit.input ?? contextNum) || contextNum, output: outputNum },
    ...(keptCost ? { cost: keptCost } : {}),
    ...(reasoning !== undefined ? { reasoning: Boolean(reasoning) } : {}),
    ...(attempts.length ? { variants: raw.variants } : {}),
    ...(raw.capabilities ? { capabilities: raw.capabilities } : {}),
    ...(raw.modalities ? { modalities: raw.modalities } : {}),
    ...(raw.tool_call !== undefined ? { tool_call: raw.tool_call } : {}),
    ...(raw.attachment !== undefined ? { attachment: raw.attachment } : {}),
    ...(raw.release_date ? { release_date: raw.release_date } : {}),
    ...(raw.last_updated ? { last_updated: raw.last_updated } : {}),
  }
  return model
}

const toModelList = (models) => modelEntries(models).map(([id, m]) => toModelInfo(m, id)).filter(Boolean)
const toModelRecord = (models) => Object.fromEntries(toModelList(models).map((m) => [m.id, m]))

// The 2.x provider record. api is decided here, before publication.
const buildProviderInfo = (baseURL) => ({
  id: ID,
  integrationID: ID,
  name: NAME,
  website: WEBSITE,
  icon: ICON,
  api: { type: "aisdk", package: PACKAGE, url: baseURL || BASE },
  request: { headers: {}, body: {}, settings: {} },
})

// Legacy provider record for hosts exposing only the old test-mock surface.
const buildLegacyRecord = (models, baseURL) => ({
  id: ID,
  name: NAME,
  icon: ICON,
  website: WEBSITE,
  npm: PACKAGE,
  api: baseURL || BASE,
  models,
  auth: { type: "api" },
})

const keyFromConnection = async (ctx) => {
  try {
    const connection = await ctx?.integration?.connection?.active?.(ID)
    if (!connection) return ""
    const credential = await ctx.integration.connection.resolve(connection)
    return readKey(credential)
  } catch {
    return ""
  }
}

const keyFromLegacyAuth = async (ctx) => {
  try {
    return readKey(await ctx?.auth?.get?.())
  } catch {
    return ""
  }
}

const storedKey = async (ctx) => (await keyFromConnection(ctx)) || (await keyFromLegacyAuth(ctx))

const liveModels = async (plugin, provider, auth) => {
  try {
    const models = await plugin?.provider?.models?.(provider, { auth: auth ? { key: auth } : undefined })
    const list = toModelList(models)
    return list.length ? list : []
  } catch {
    return []
  }
}

const loaderBaseURL = async (plugin, auth) => {
  try {
    const loader = plugin?.auth?.loader
    if (typeof loader !== "function") return ""
    const result = await loader(async () => (auth ? { key: auth } : {}))
    return typeof result?.baseURL === "string" ? result.baseURL : ""
  } catch {
    return ""
  }
}

const registerKeyMethod = async (plugin, ctx) => {
  const method = plugin?.auth?.methods?.[0]
  const label = method?.label ?? "OpenKodo API key"
  const authorize = typeof method?.authorize === "function"
    ? async (inputs) => {
        const key = String(inputs?.apiKey ?? inputs?.key ?? "").trim()
        if (!key.startsWith("ok_live_")) return { type: "failed", error: "Enter an OpenKodo API key" }
        const result = await method.authorize({ ...inputs, apiKey: key })
        if (result?.type !== "success") return result
        return { type: "success", key, metadata: { ...(result.metadata ?? {}), provider: ID } }
      }
    : undefined
  const applyMethod = (draft) => {
    draft?.method?.update?.({
      integrationID: ID,
      method: { type: "key", label },
      ...(authorize ? { authorize } : {}),
    })
  }
  if (typeof ctx?.integration?.transform === "function") {
    try {
      await ctx.integration.transform(applyMethod)
      return
    } catch (e) {
      console.error(ID + ": integration method failed: " + (e?.message ?? e))
    }
  }
  if (typeof ctx?.auth?.method === "function") {
    try {
      await ctx.auth.method({ id: ID + "-key", provider: ID, label, type: "api", authorize })
    } catch (e) {
      console.error(ID + ": auth method failed: " + (e?.message ?? e))
    }
  }
}

const wireCredentials = async (ctx, getKey) => {
  if (typeof ctx?.aisdk?.sdk === "function") {
    try {
      await ctx.aisdk.sdk(async (event) => {
        if (event?.package !== PACKAGE && event?.model?.providerID !== ID) return
        const key = await getKey()
        event.options ??= {}
        event.options.baseURL = BASE
        if (key) event.options.apiKey = key
      })
    } catch (e) {
      console.error(ID + ": aisdk hook failed: " + (e?.message ?? e))
    }
  }
}

export async function setup(ctx) {
  ctx ??= {}
  const plugin = await (v1.OpenKodoAuthPlugin ?? v1.default)()
  const provider = plugin?.provider ?? {}
  const key = await storedKey(ctx)
  if (key) {
    try {
      await plugin?.auth?.loader?.(async () => ({ key }))
    } catch {}
  }
  const loaderURL = await loaderBaseURL(plugin, key)
  const baseURL = loaderURL || BASE
  const live = await liveModels(plugin, provider, key)
  const hasRealHost = typeof ctx?.provider?.transform === "function" ||
    typeof ctx?.catalog?.transform === "function" ||
    typeof ctx?.integration?.transform === "function" ||
    typeof ctx?.integration?.connection?.active === "function" ||
    typeof ctx?.aisdk?.sdk === "function"
  if (hasRealHost) {
    const transform = ctx?.provider?.transform ?? ctx?.catalog?.transform
    if (typeof transform === "function") {
      try {
        await transform((editor) => {
          const existing = typeof editor?.get === "function" ? editor.get(ID) : undefined
          const previous = existing ? toModelList(existing.models) : []
          const models = live.length ? live : previous
          const info = buildProviderInfo(baseURL)
          if (typeof editor?.add === "function") {
            editor.add({ info, models })
          } else if (typeof editor?.update === "function") {
            if (existing) {
              editor.update(ID, (record) => { Object.assign(record, info) })
              if (live.length && typeof editor.models?.set === "function") editor.models.set(ID, live)
            } else if (typeof editor.add === "function") {
              editor.add({ info, models })
            }
          }
        })
      } catch (e) {
        console.error(ID + ": provider setup failed: " + (e?.message ?? e))
      }
    }
    await registerKeyMethod(plugin, ctx)
    await wireCredentials(ctx, async () => (await storedKey(ctx)) || key)
    return
  }
  try {
    const previous = toModelList(provider?.models)
    const list = live.length ? live : previous
    const record = buildLegacyRecord(Object.fromEntries(list.map((m) => [m.id, m])), baseURL)
    if (typeof ctx?.provider?.set === "function") await ctx.provider.set(record)
    await registerKeyMethod(plugin, ctx)
    await wireCredentials(ctx, async () => (await storedKey(ctx)) || key)
  } catch (e) {
    console.error(ID + ": provider setup failed: " + (e?.message ?? e))
  }
}

export default { id: ID, setup }
