import assert from "node:assert/strict"
import test from "node:test"

import { OpenKodoAuthPlugin } from "../index.mjs"

const KEY = "ok_live_test"

// stubFetch replaces global fetch for one test and records what was requested.
function stubFetch(payload, status = 200) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    }
  }
  return calls
}

// stubRoutes answers each URL separately, which fetchModels needs: the
// authenticated descriptor carries reasoning efforts, the public catalog
// carries prices.
function stubRoutes(routes) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const href = String(url)
    calls.push({ url: href, init })
    const match = Object.entries(routes).find(([part]) => href.includes(part))
    const [status, payload] = match ? match[1] : [404, { error: "not found" }]
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    }
  }
  return calls
}

const plugin = async () => (await OpenKodoAuthPlugin())
const authed = async () => ({ key: KEY })

test("cloud auth: three spend windows plus the request guardrail", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_remaining_micros: 73_400_000,
    credits_included_micros: 100_000_000,
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 4_200_000,
    credits_per_week_micros: 50_000_000,
    cost_7d_micros: 18_900_000,
    oldest_5h: "2026-11-18T15:00:00Z",
    oldest_7d: "2026-11-14T09:30:00Z",
    period_end: "2026-12-18T00:00:00Z",
    requests_5h: 120,
    requests_limit_5h: 60_000,
    model_window: {},
  })

  const p = await plugin()
  const usage = await p.auth.usage(authed)

  assert.equal(usage.plan, "Go")
  assert.deepEqual(
    usage.windows.map((w) => w.name),
    ["5 hours", "7 days", "Month", "Requests / 5h"],
  )

  const [five, seven, month] = usage.windows
  assert.match(five.display, /^4\.20 \/ 25\.00 credits/)
  assert.match(five.display, /~594 left$/)
  assert.equal(five.limit, 25)
  assert.equal(five.amount, 4.2)
  assert.equal(five.used, 16.8)
  assert.equal(five.unit, "credits")
  assert.match(five.note, /about 594 requests remain/)
  // Magpie's span is seconds, not milliseconds.
  assert.equal(five.span, 5 * 60 * 60)
  // Rolling: the oldest 5h spend ages out five hours after it happened.
  assert.equal(five.resetsAt, "2026-11-18T20:00:00.000Z")

  assert.equal(seven.display, "18.90 / 50.00 credits")
  assert.equal(seven.amount, 18.9)
  assert.equal(seven.used, 37.8)
  assert.equal(seven.unit, "credits")
  assert.equal(seven.span, 7 * 24 * 60 * 60)
  assert.equal(seven.resetsAt, "2026-11-21T09:30:00.000Z")

  assert.equal(month.display, "73.40 credits left of 100.00")
  assert.equal(month.amount, 26.6)
  assert.equal(month.limit, 100)
  assert.equal(month.used, 26.6)
  assert.equal(month.unit, "credits")
  assert.equal(month.resetsAt, "2026-12-18T00:00:00.000Z")

  const requests = usage.windows.find((w) => w.name.startsWith("Requests"))
  assert.equal(requests.amount, 120)
  assert.equal(requests.limit, 60_000)
  assert.equal(requests.used, 0.2)
  assert.equal(requests.unit, "requests")
  assert.equal(requests.span, 5 * 60 * 60)
})

test("plan credits are shown as credits, not dollars, with a request estimate", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_remaining_micros: 87_500_000,
    credits_included_micros: 100_000_000,
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 12_500_000,
    credits_per_week_micros: 50_000_000,
    cost_7d_micros: 20_000_000,
    requests_5h: 100,
    requests_limit_5h: 10_000,
    model_window: { model: "example-model", used: 100, limit: 10_000 },
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  const five = usage.windows.find((w) => w.name === "5 hours")
  assert.equal(five.unit, "credits")
  assert.match(five.display, /^12\.50 \/ 25\.00 credits/)
  assert.match(five.display, /~100 left$/)
  assert.match(five.note, /about 100 requests remain/)
})

test("money is rounded to cents, never raw floating point", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_remaining_micros: 73_400_000,
    credits_included_micros: 100_000_000,
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 4_200_001,
    credits_per_week_micros: 0,
    cost_7d_micros: 0,
    requests_5h: 0,
    requests_limit_5h: 0,
    model_window: {},
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  for (const w of usage.windows) {
    assert.ok(!/\.\d{3,}/.test(w.display), `${w.name} leaked precision: ${w.display}`)
  }
})

test("welcome-credit accounts do not claim a zero-dollar pool", async () => {
  stubFetch({
    email: "new@example.com",
    plan: "No plan",
    credits_remaining_micros: 9_950_000,
    credits_included_micros: 0,
    credits_per_5h_micros: 0,
    cost_5h_micros: 0,
    credits_per_week_micros: 0,
    cost_7d_micros: 0,
    requests_5h: 0,
    requests_limit_5h: 60,
    model_window: {},
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  const month = usage.windows.find((w) => w.name === "Month")
  assert.equal(month.display, "9.95 credits remaining")
  assert.equal(month.balance, 9.95)
  assert.equal(month.unit, "credits")
  assert.equal(month.used, undefined)
  assert.equal(month.limit, undefined)
  assert.equal(usage.windows.some((w) => w.name === "5 hours"), false)
})

test("a window with no spend has nothing to expire", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_remaining_micros: 100_000_000,
    credits_included_micros: 100_000_000,
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 0,
    credits_per_week_micros: 50_000_000,
    cost_7d_micros: 0,
    oldest_5h: null,
    oldest_7d: null,
    requests_5h: 0,
    requests_limit_5h: 60_000,
    model_window: {},
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  for (const w of usage.windows.filter((w) => w.name === "5 hours" || w.name === "7 days")) {
    assert.equal(w.resetsAt, undefined, `${w.name} invented a reset time`)
  }
})

test("an expired key is reported as needing sign-in again", async () => {
  stubFetch({ error: { message: "Invalid API key." } }, 401)
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  assert.equal(usage.error, "Invalid API key.")
  assert.equal(usage.signIn, "expired")
})

test("a signed-out account asks for an API key", async () => {
  const p = await plugin()
  const usage = await p.auth.usage(async () => ({}))
  assert.equal(usage.signIn, "expired")
})

test("sign-in rejects anything that is not an OpenKodo key", async () => {
  const p = await plugin()
  const result = await p.auth.methods[0].authorize({ apiKey: "sk-wrong" })
  assert.equal(result.type, "failed")
})

test("sign-in accepts a key OpenKodo validates", async () => {
  const calls = stubFetch({ plan: "Pro", email: "pro@example.com" })
  const p = await plugin()
  const result = await p.auth.methods[0].authorize({ apiKey: KEY })
  assert.equal(result.type, "success")
  assert.deepEqual(result.metadata, { plan: "Pro", email: "pro@example.com" })
  // The key travels as a bearer token, never in the URL.
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`)
  assert.ok(!calls[0].url.includes(KEY))
})

test("the provider advertises its icon where the host reads it", async () => {
  const p = await plugin()
  assert.equal(p.auth.icon, "https://openkodo.dev/favicon.svg")
  assert.equal(p.auth.provider, "openkodo")
})

test("models merge the authenticated efforts with the public prices", async () => {
  const calls = stubRoutes({
    "/v1/models": [200, {
      object: "list",
      data: [
        {
          id: "example-model",
          name: "Example Model",
          context_length: 1_000_000,
          max_completion_tokens: 65_536,
          reasoning: { supported: true, efforts: ["none", "low", "high", "max"] },
          architecture: { input_modalities: ["text", "image"] },
        },
      ],
    }],
    "/api/public/models": [200, {
      models: [
        {
          code: "example-model",
          name: "Example Model",
          context_window: 1_000_000,
          max_output: 65_536,
          offpeak_input_price_micros_per_mtok: 150_000,
          offpeak_output_price_micros_per_mtok: 600_000,
          offpeak_cached_input_price_micros_per_mtok: 3_000,
        },
      ],
    }],
  })

  const p = await plugin()
  // Sign-in is what gives provider.models() the key it needs for /v1/models.
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ plan: "Go" }) })
  await p.auth.methods[0].authorize({ apiKey: KEY })
  globalThis.fetch = async (url, init) => {
    const href = String(url)
    calls.push({ url: href, init })
    const routes = {
      "/v1/models": [200, {
        data: [
          {
            id: "example-model",
            name: "Example Model",
            context_length: 1_000_000,
            max_completion_tokens: 65_536,
            reasoning: { supported: true, efforts: ["none", "low", "high", "max"] },
            architecture: { input_modalities: ["text", "image"] },
          },
        ],
      }],
      "/api/public/models": [200, {
        models: [
          {
            code: "example-model",
            offpeak_input_price_micros_per_mtok: 150_000,
            offpeak_output_price_micros_per_mtok: 600_000,
            offpeak_cached_input_price_micros_per_mtok: 3_000,
          },
        ],
      }],
    }
    const match = Object.entries(routes).find(([part]) => href.includes(part))
    const [status, payload] = match ? match[1] : [404, {}]
    return { ok: status >= 200 && status < 300, status, json: async () => payload }
  }

  const models = await p.provider.models({})
  const model = models["example-model"]
  assert.deepEqual(model.cost, {
    input: 0.15,
    output: 0.6,
    cache: { read: 0.003 },
  })
  assert.deepEqual(model.limit, { context: 1_000_000, input: 1_000_000, output: 65_536 })
  assert.equal(model.reasoning, true)
  assert.deepEqual(model.variants, {
    none: { reasoningEffort: "none" },
    low: { reasoningEffort: "low" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  })
  assert.deepEqual(model.modalities, { input: ["text", "image"], output: ["text"] })
  assert.equal(model.attachment, true)
})

test("the live model list falls back when the API is down", async () => {
  stubFetch({ error: "down" }, 500)
  const p = await plugin()
  const models = await p.provider.models({ models: {} })
  assert.ok(Object.keys(models).length > 0)
  // The offline cards carry today's models, the real window and the levels,
  // so a failed catalog fetch never degrades into 200k cards with no efforts.
  const ds = models["deepseek-v4.1-flash-1017"]
  assert.ok(ds)
  assert.equal(ds.limit.context, 1_000_000)
  assert.equal(ds.limit.input, 1_000_000)
  assert.deepEqual(Object.keys(ds.variants), ["none", "low", "high", "max"])
  assert.equal(models["hy4"].limit.input, 1_000_000)
})

test("the loader hands the host the base URL and key", async () => {
  const p = await plugin()
  const out = await p.auth.loader(authed)
  assert.deepEqual(out, { baseURL: "https://api.openkodo.dev/v1", apiKey: KEY })
  assert.deepEqual(await p.auth.loader(async () => ({})), {})
})
