import assert from "node:assert/strict"
import test from "node:test"

import { OpenKodoAuthPlugin } from "../v1.mjs"
import { setup } from "../v2.mjs"

const KEY = "ok_live_test"
const PRIVATE = "https://api.openkodo.dev/v1/models"
const PUBLIC = "https://api.openkodo.dev/api/public/models"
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
  }, { code: "public-only", name: "Public only" }],
}
const privateCatalog = { data: [{ id: MODEL, reasoning: { efforts: EFFORTS } }] }

// Synthetic descriptors exercise both entry points without a paid API call.
function stubCatalogs(t, privateResult = privateCatalog, publicResult = publicCatalog) {
  const calls = []
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    assert.ok(url === PRIVATE || url === PUBLIC)
    const result = url === PRIVATE ? privateResult : publicResult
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
  assert.deepEqual(models[MODEL].cost, { input: 0.66, output: 1.98, cache: { read: 0.022 } })
  assert.equal(calls.find(call => call.url === PRIVATE).init.headers.Authorization, `Bearer ${KEY}`)
  assert.equal(calls.find(call => call.url === PUBLIC).init.headers.Authorization, undefined)
  assert.ok(calls.every(call => call.init.signal === signal))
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
  })
}

test("signed-out listing maps public reasoning tags without inventing efforts", async (t) => {
  const calls = stubCatalogs(t)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({})
  assert.equal(models[MODEL].reasoning, true)
  assert.equal(models[MODEL].capabilities.reasoning, true)
  assert.equal(models[MODEL].variants, undefined)
  assert.deepEqual(calls.map(call => call.url), [PUBLIC])
})

test("authenticated metadata survives a public catalog failure", async (t) => {
  stubCatalogs(t, privateCatalog, 500)
  const plugin = await OpenKodoAuthPlugin()
  const models = await plugin.provider.models({}, { auth: { access: KEY } })
  assertReasoning(models[MODEL])
})

test("both catalog failures preserve the provider's previous model list", async (t) => {
  stubCatalogs(t, 500, 500)
  const previous = { [MODEL]: { name: "Previously loaded", variants: { high: { reasoningEffort: "high" } } } }
  const plugin = await OpenKodoAuthPlugin()
  assert.equal(await plugin.provider.models({ models: previous }, { auth: { key: KEY } }), previous)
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
