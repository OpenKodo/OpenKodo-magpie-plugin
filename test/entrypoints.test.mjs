import assert from "node:assert/strict"
import test from "node:test"

import * as core from "../index.mjs"
import * as v1Module from "../v1.mjs"
import * as v2Module from "../v2.mjs"

const v1Plugin = v1Module.default
const v2 = v2Module.default
const { setup } = v2Module

const ICON = "https://openkodo.dev/openkodo-logo.svg"
const BASE = "https://api.openkodo.dev/v1"
const WEBSITE = "https://openkodo.dev"

const readPkg = async () => {
  const { readFile } = await import("node:fs/promises")
  return JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
}

const stubLiveCatalog = (t) => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      models: [
        {
          code: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          context_window: 1000000,
          max_output: 65536,
        },
      ],
    }),
  })
}

// A fake OpenCode 2.x host: real integration/provider/aisdk surfaces, and
// throwing sentinels on every 1.x-only surface v2 must never touch.
const fake2xHost = (storedKey, captured) => ({
  integration: {
    connection: {
      active: async (id) => { captured.activeID = id; return storedKey ? { type: "credential", id: "conn-1", label: "key" } : undefined },
      resolve: async () => ({ type: "key", key: storedKey ?? "" }),
    },
    transform: async (callback) => {
      callback({
        method: {
          update: (input) => { captured.method = input },
          list: () => [],
          remove: () => {},
        },
        list: () => [],
        get: () => undefined,
        update: () => {},
        remove: () => {},
      })
    },
  },
  provider: {
    transform: async (callback) => {
      const store = captured.store
      callback({
        add: (input) => { captured.added = input; store.set(input.info.id, { provider: input.info, models: input.models }) },
        update: (id, fn) => { const rec = store.get(id); if (rec) fn(rec.provider) },
        get: (id) => store.get(id),
        list: () => [...store.values()],
        remove: (id) => store.delete(id),
        models: { set: (pid, models) => { const rec = store.get(pid); if (rec) rec.models = models }, update: () => {}, remove: () => {} },
      })
    },
  },
  aisdk: {
    sdk: async (callback) => { captured.sdkCallback = callback },
  },
  auth: undefined,
})

test("1.x entry exports the plugin factory", () => {
  assert.equal(typeof v1Module.OpenKodoAuthPlugin, "function")
  assert.equal(typeof v1Plugin, "function")
  assert.equal(v1Plugin, core.OpenKodoAuthPlugin)
})

test("2.x entry declares the default { id, setup } shape", () => {
  assert.equal(v2.id, "openkodo")
  assert.equal(typeof v2.setup, "function")
  assert.equal(v2.setup, setup)
})

test("package.json exports the 1.x server entry and keeps magpie identity", async () => {
  const pkg = await readPkg()
  assert.equal(pkg.name, "openkodo")
  assert.equal(pkg.magpie.name, "OpenKodo")
  assert.equal(pkg.exports["."], "./v2.mjs")
  assert.equal(pkg.exports["./plugin"], "./v1.mjs")
  assert.equal(pkg.exports["./server"], "./v1.mjs")
  assert.equal(pkg.magpie.icon, ICON)
})

test("icon and website metadata agree across package, 1.x and 2.x", async (t) => {
  const plugin = await core.OpenKodoAuthPlugin()
  assert.equal(plugin.auth.icon, ICON)
  assert.equal(plugin.auth.website, WEBSITE)
  const cfg = { provider: {} }
  await plugin.config(cfg)
  assert.equal(cfg.provider.openkodo.icon, ICON)
  assert.equal(cfg.provider.openkodo.website, WEBSITE)
  const pkg = await readPkg()
  assert.equal(pkg.magpie.icon, plugin.auth.icon)
})

test("2.x setup publishes through provider.transform and integration, never the 1.x surfaces", async (t) => {
  stubLiveCatalog(t)
  const captured = { store: new Map() }
  await setup(fake2xHost("ok_live_test", captured))
  assert.equal(captured.activeID, "openkodo")
  const added = captured.added
  assert.ok(added, "provider.transform editor.add was not called")
  assert.equal(added.info.id, "openkodo")
  assert.equal(added.info.name, "OpenKodo")
  assert.equal(added.info.icon, ICON)
  assert.equal(added.info.website, WEBSITE)
  assert.equal(added.info.api.type, "aisdk")
  assert.equal(added.info.api.package, "@ai-sdk/openai-compatible")
  assert.equal(added.info.api.url, BASE)
  assert.ok(Array.isArray(added.models))
  assert.ok(added.models.length >= 1)
  assert.equal(added.models[0].id, "deepseek-v4.1-flash")
  assert.equal(added.models[0].providerID, "openkodo")
  assert.equal(captured.method.integrationID, "openkodo")
  assert.equal(captured.method.method.type, "key")
  assert.equal(captured.method.method.label, "OpenKodo API key")
  assert.equal(typeof captured.method.authorize, "function")
  assert.equal(typeof captured.sdkCallback, "function")
  const event = { package: "@ai-sdk/openai-compatible", model: { providerID: "openkodo" }, options: {} }
  await captured.sdkCallback(event)
  assert.equal(event.options.baseURL, BASE)
  assert.equal(event.options.apiKey, "ok_live_test")
})

test("2.x setup does not merge the offline FALLBACK over live models", async (t) => {
  stubLiveCatalog(t)
  const captured = { store: new Map() }
  await setup(fake2xHost("ok_live_test", captured))
  const ids = captured.added.models.map((m) => m.id)
  assert.deepEqual(ids, ["deepseek-v4.1-flash"])
  assert.ok(!ids.includes("glm-5.3"), "offline FALLBACK model leaked into the live catalog")
  assert.ok(!ids.includes("deepseek-v4.1-flash-1017"), "offline FALLBACK model leaked into the live catalog")
})

test("2.x setup honours the aisdk hook only for this provider", async (t) => {
  stubLiveCatalog(t)
  const captured = { store: new Map() }
  await setup(fake2xHost("ok_live_test", captured))
  const foreign = { package: "@ai-sdk/anthropic", model: { providerID: "anthropic" }, options: {} }
  await captured.sdkCallback(foreign)
  assert.deepEqual(foreign.options, {})
  const otherOpenAICompat = {
    package: "@ai-sdk/openai-compatible",
    model: { providerID: "deepseek" },
    options: { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-other" },
  }
  await captured.sdkCallback(otherOpenAICompat)
  assert.deepEqual(otherOpenAICompat.options, { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-other" })
})

test("legacy minimal host still publishes without mixing FALLBACK over live models", async (t) => {
  stubLiveCatalog(t)
  let published
  let method
  await setup({
    provider: { set: async (p) => (published = p) },
    auth: {
      method: async (m) => (method = m),
      get: async () => ({ key: "ok_live_test" }),
      provider: () => {},
    },
  })
  assert.equal(published.id, "openkodo")
  assert.equal(published.icon, ICON)
  assert.equal(published.website, WEBSITE)
  assert.equal(published.api, BASE)
  assert.ok(published.models["deepseek-v4.1-flash"])
  assert.equal(published.models["glm-5.3"], undefined, "offline FALLBACK model leaked on the legacy path")
  assert.equal(method.provider, "openkodo")
  assert.equal(method.type, "api")
})

// magpie titles a plugin row from package.json magpie.name, not from the
// npm name (which must be lowercase). Without this field the Plugins list
// reads "openkodo".
test("package.json names the plugin OpenKodo for magpie", async () => {
  const pkg = await readPkg()
  assert.equal(pkg.name, "openkodo")
  assert.equal(pkg.magpie.name, "OpenKodo")
})
