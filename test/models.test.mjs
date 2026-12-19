import assert from "node:assert/strict"
import test from "node:test"

import { OpenKodoAuthPlugin } from "../v1.mjs"
import { setup } from "../v2.mjs"

const KEY = "ok_live_test"
const BASE = "https://api.openkodo.ai/v1"
const PRIVATE = `${BASE}/models`
const PUBLIC = "https://api.openkodo.ai/api/public/models"
const MODEL = "deepseek-v4-pro-0813"
const EFFORTS = ["none", "low", "high", "max"]
const publicCatalog = {
  models: [{
    code: MODEL,
    name: "DeepSeek V4 Pro 0813",
    context_window: 1_000_000,
    max_output: 131_072,
    capabilities: ["text", "reasoning", "tools"],
    offpeak_input_price_micros_per_mtok: 660_000,
    offpeak_output_price_micros_per_mtok: 1_980_000,
    offpeak_cached_input_price_micros_per_mtok: 22_000,
    offpeak_cache_write_price_micros_per_mtok: 27_500,
  }, { code: "public-only", name: "Public only" }],
}
const privateCatalog = { data: [{ id: MODEL, reasoning: { efforts: EFFORTS } }] }

// Synthetic descriptors exercise both entry points without a paid API call.
// Model existence checks answer 200 unless their id is in missingModels.
function stubCatalogs(t, privateResult = privateCatalog, publicResult = publicCatalog, missingModels = []) {
  const calls = []
  const missing = new Set(missingModels)
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (url, init) => {
    const href = String(url)
    calls.push({ url: href, init })
    if (href.startsWith(`${BASE}/models/`)) {
      const id = decodeURIComponent(href.slice(`${BASE}/models/`.length))
      const status = missing.has(id) ? 404 : 200
      return {
        ok: status === 200,
        status,
        json: async () => ({}),
      }
    }
    assert.ok(href === PRIVATE || href === PUBLIC)
    const result = href === PRIVATE ? privateResult : publicResult
    if (result instanceof Error) throw result
    const status = typeof result === "number" ? result : 200
    return {
      ok: status === 200,
      status,
      json: async () => structuredClone(typeof result === "number" ? {} : result),
    }
  }
  return calls
}

function assertReasoning(model) {
  assert.equal(model.reasoning, true)
  assert.equal(model.capabilities.reasoning, true)
  assert.deepEqual(model.variants, Object.fromEntries(EFFORTS.map(effort => [effort, { reasoningEffort: effort }])))
}

test("1.x models uses account descriptors and retains public prices and limits", async (t) => {
  const calls = stubCatalogs(t)
  const signal = new AbortController().signal
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({}, { auth: { key: KEY }, signal })
  assertReasoning(models[MODEL])
  assert.deepEqual(Object.keys(models), [MODEL])
  assert.equal(models[MODEL].name, "DeepSeek V4 Pro 0813")
  assert.equal(models[MODEL].context, 1_000_000)
  assert.equal(models[MODEL].limit.context, 1_000_000)
  assert.equal(models[MODEL].limit.input, 1_000_000)
  assert.equal(models[MODEL].output, 131_072)
  assert.deepEqual(models[MODEL].cost, { input: 0.66, output: 1.98, cache: { read: 0.022, write: 0.0275 } })
  assert.equal(calls.find(call => call.url === PRIVATE).init.headers.Authorization, `Bearer ${KEY}`)
  assert.equal(calls.find(call => call.url === PUBLIC).init.headers.Authorization, undefined)
  assert.ok(calls.filter(call => call.url === PRIVATE || call.url === PUBLIC).every(call => call.init.signal === signal))
  assert.ok(calls.filter(call => call.url.startsWith(`${BASE}/models/`)).every(call => call.init.signal))
})

test("2.x setup passes its stored credential to the model hook", async (t) => {
  const calls = stubCatalogs(t)
  let published
  await setup({
    provider: { set: async (provider) => { published = provider } },
    auth: { get: async () => ({ key: KEY }), method: async () => {}, provider: () => {} },
  })
  assertReasoning(published.models[MODEL])
  assert.equal(calls.find(call => call.url === PRIVATE).init.headers.Authorization, `Bearer ${KEY}`)
})

for (const [name, response] of [
  ["unauthorized", 401],
  ["server failure", 500],
  ["network failure", new Error("offline")],
  ["invalid descriptor list", { data: {} }],
  ["empty descriptor list", { data: [] }],
]) {
  test(`models falls back to public catalog after ${name}`, async (t) => {
    stubCatalogs(t, response)
    const plugin = await OpenKodoAuthPlugin()
    const models = await plugin.provider.models({}, { auth: { key: KEY } })
    assert.equal(models[MODEL].capabilities.reasoning, true)
    assert.equal(models[MODEL].variants, undefined)
    assert.ok(models["public-only"])
    // The public catalog answered, so this is a degraded listing rather than
    // the offline fallback: no fellBack mark, and no account-only efforts.
    assert.equal(models[Symbol.for("magpie.fellBack")], undefined)
  })
}

test("signed-out listing maps public reasoning tags without inventing efforts", async (t) => {
  const calls = stubCatalogs(t)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  assert.equal(models[MODEL].reasoning, true)
  assert.equal(models[MODEL].capabilities.reasoning, true)
  assert.equal(models[MODEL].variants, undefined)
  assert.deepEqual(
    calls.filter(call => call.url !== PUBLIC && !call.url.startsWith(`${BASE}/models/`)),
    [],
  )
})

test("authenticated metadata survives a public catalog failure", async (t) => {
  stubCatalogs(t, privateCatalog, 500)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({}, { auth: { access: KEY } })
  assertReasoning(models[MODEL])
})

test("public catalog vision capabilities produce image input and attachment", async (t) => {
  const catalog = {
    models: [
      { code: "vision-array", name: "Vision array", capabilities: ["text", "vision"] },
      { code: "image-array", name: "Image array", capabilities: ["image"] },
      { code: "vision-object", name: "Vision object", capabilities: { vision: true } },
      { code: "image-object", name: "Image object", capabilities: { image: true } },
      { code: "text-only", name: "Text only", capabilities: { vision: false, image: false } },
    ],
  }
  stubCatalogs(t, new Error("offline"), catalog)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  for (const id of ["vision-array", "image-array", "vision-object", "image-object"]) {
    assert.equal(models[id].attachment, true, id)
    assert.equal(models[id].capabilities.attachment, true, id)
    assert.ok(models[id].modalities.input.includes("image"), id)
    assert.deepEqual(models[id].modalities.input, ["text", "image"], id)
    assert.equal(models[id].capabilities.input.image, true, id)
  }
  assert.equal(models["text-only"].attachment, false)
  assert.deepEqual(models["text-only"].modalities.input, ["text"])
})

test("non-chat, inactive and coming-soon models are filtered and tool support follows declarations", async (t) => {
  const catalog = {
    models: [
      { code: "video-model", name: "Video", kind: "video" },
      { code: "image-model", name: "Image", kind: "image" },
      { code: "inactive-model", name: "Inactive", is_active: false },
      { code: "coming-model", name: "Coming", coming_soon: true },
      { code: "chat-tools", name: "Chat tools", kind: "chat", capabilities: ["tools"] },
      { code: "chat-function", name: "Chat function", kind: "chat", capabilities: ["function_calling"] },
      { code: "chat-text", name: "Chat text", kind: "chat", capabilities: ["text", "reasoning"] },
      { code: "chat-plain", name: "Chat plain", kind: "chat" },
      { code: "chat-no-tools-object", name: "No tools", kind: "chat", capabilities: { toolcall: false, reasoning: false } },
    ],
  }
  stubCatalogs(t, new Error("offline"), catalog)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  assert.deepEqual(Object.keys(models).sort(), ["chat-function", "chat-no-tools-object", "chat-plain", "chat-text", "chat-tools"])
  assert.equal(models["chat-tools"].tool_call, true)
  assert.equal(models["chat-tools"].capabilities.toolcall, true)
  assert.equal(models["chat-function"].tool_call, true)
  assert.equal(models["chat-text"].tool_call, false)
  assert.equal(models["chat-text"].capabilities.toolcall, false)
  assert.equal(models["chat-plain"].tool_call, true)
  assert.equal(models["chat-no-tools-object"].tool_call, false)
  assert.equal(models["chat-no-tools-object"].capabilities.toolcall, false)
})

test("models the per-model endpoint answers 404 for are dropped from the list", async (t) => {
  const catalog = {
    models: [
      { code: "alive-model", name: "Alive", kind: "chat" },
      { code: "ghost-model", name: "Ghost", kind: "chat" },
    ],
  }
  const calls = stubCatalogs(t, new Error("offline"), catalog, ["ghost-model"])
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  assert.deepEqual(Object.keys(models), ["alive-model"])
  assert.ok(calls.some(call => call.url === `${BASE}/models/ghost-model`))
})

test("a failing model existence check leaves the model in the list", async (t) => {
  const catalog = { models: [{ code: "alive-model", name: "Alive", kind: "chat" }] }
  stubCatalogs(t, new Error("offline"), catalog)
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href.startsWith(`${BASE}/models/`)) throw new Error("check endpoint offline")
    return {
      ok: href === PUBLIC,
      status: href === PUBLIC ? 200 : 500,
      json: async () => catalog,
    }
  }
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  assert.deepEqual(Object.keys(models), ["alive-model"])
})

test("cache write price prefers the off-peak value and falls back to the standard value", async (t) => {
  const catalog = {
    models: [
      { code: "write-offpeak", name: "Offpeak", offpeak_cache_write_price_micros_per_mtok: 40_000, cache_write_price_micros_per_mtok: 50_000 },
      { code: "write-standard", name: "Standard", cache_write_price_micros_per_mtok: 60_000 },
      { code: "write-none", name: "None" },
    ],
  }
  stubCatalogs(t, new Error("offline"), catalog)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  assert.equal(models["write-offpeak"].cost.cache.write, 0.04)
  assert.equal(models["write-standard"].cost.cache.write, 0.06)
  assert.equal(Object.hasOwn(models["write-none"].cost.cache, "write"), false)
})

test("anthropic and responses capabilities declare Magpie also protocols", async (t) => {
  const catalog = {
    models: [
      { code: "multi-array", name: "Multi", capabilities: ["text", "anthropic", "responses"] },
      { code: "multi-object", name: "Multi object", capabilities: { anthropic: true, responses: true } },
      { code: "plain", name: "Plain", capabilities: ["text"] },
    ],
  }
  stubCatalogs(t, new Error("offline"), catalog)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  assert.deepEqual(models["multi-array"].also, ["@ai-sdk/anthropic", "@ai-sdk/openai"])
  assert.deepEqual(models["multi-object"].also, ["@ai-sdk/anthropic", "@ai-sdk/openai"])
  assert.equal(models.plain.also, undefined)
})

test("account descriptors do not overwrite public catalog values with null or empty strings", async (t) => {
  stubCatalogs(t, {
    data: [{
      id: MODEL,
      name: "",
      context_length: null,
      max_completion_tokens: null,
      architecture: { input_modalities: null },
      offpeak_input_price_micros_per_mtok: null,
      offpeak_cached_input_price_micros_per_mtok: "",
    }],
  })
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({}, { auth: { key: KEY } })
  assert.equal(models[MODEL].name, "DeepSeek V4 Pro 0813")
  assert.equal(models[MODEL].limit.context, 1_000_000)
  assert.equal(models[MODEL].limit.output, 131_072)
  assert.equal(models[MODEL].cost.input, 0.66)
  assert.equal(models[MODEL].cost.cache.read, 0.022)
  assert.equal(models[MODEL].capabilities.reasoning, true)
})

test("provider.models uses only the auth argument and never a previously authorized key", async (t) => {
  const calls = stubCatalogs(t)
  const plugin = await OpenKodoAuthPlugin()
  // authorize() validates against the usage endpoint before returning success.
  const catalogFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => String(url).includes("/api/plugin/usage")
    ? { ok: true, status: 200, json: async () => ({ plan: "Pro" }) }
    : catalogFetch(url, init)
  const signedIn = await plugin.auth.methods[0].authorize({ apiKey: KEY })
  globalThis.fetch = catalogFetch
  assert.equal(signedIn.type, "success")
  calls.length = 0
  const models = await plugin.provider.models({})
  assert.deepEqual(
    calls.filter(call => !call.url.startsWith(`${BASE}/models/`)).map(call => call.url),
    [PUBLIC],
  )
  assert.equal(models[MODEL].variants, undefined)
})

test("both catalog failures preserve the provider's previous model list", async (t) => {
  stubCatalogs(t, 500, 500)
  const previous = { [MODEL]: { name: "Previously loaded", variants: { high: { reasoningEffort: "high" } } } }
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({ models: previous }, { auth: { key: KEY } })
  assert.equal(models, previous)
  assert.equal(models[Symbol.for("magpie.fellBack")], undefined)
})

test("both catalog failures return marked offline fallback models", async (t) => {
  stubCatalogs(t, 500, 500)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(models[Symbol.for("magpie.fellBack")], true)
  assert.ok(models["deepseek-v4.1-flash-1017"])
  assert.equal(models["deepseek-v4.1-flash-1017"].capabilities.toolcall, true)
  assert.equal(models["deepseek-v4.1-flash-1017"].capabilities.attachment, true)
})

test("model descriptors support code IDs, alternate efforts, and models without efforts", async (t) => {
  stubCatalogs(t, {
    models: [
      { code: MODEL, reasoning_efforts: ["low", "medium", "high", "high", null, ""] },
      { id: "fixed-thinking", capabilities: ["reasoning"] },
      { id: "plain-model" },
      null,
    ],
  })
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({}, { auth: { key: KEY } })
  assert.deepEqual(Object.keys(models[MODEL].variants), ["low", "medium", "high"])
  assert.equal(models["fixed-thinking"].reasoning, true)
  assert.equal(models["fixed-thinking"].variants, undefined)
  assert.equal(models["plain-model"].reasoning, false)
  assert.equal(models["plain-model"].variants, undefined)
})

test("concurrent account listings keep credentials and efforts isolated", async (t) => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (url, init) => ({
    ok: true,
    json: async () => url === PUBLIC ? publicCatalog : {
      data: [{ id: MODEL, reasoning: { efforts: [init.headers.Authorization.endsWith("first") ? "low" : "high"] } }],
    },
  })
  const plugin = await OpenKodoAuthPlugin()
  const [first, second] = await Promise.all([
    plugin.provider.models({}, { auth: { key: "ok_live_first" } }),
    plugin.provider.models({}, { auth: { key: "ok_live_second" } }),
  ])
  assert.deepEqual(Object.keys(first[MODEL].variants), ["low"])
  assert.deepEqual(Object.keys(second[MODEL].variants), ["high"])
})
