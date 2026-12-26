import assert from "node:assert/strict"
import test, { afterEach } from "node:test"

import { OpenKodoAuthPlugin } from "../index.mjs"

const KEY = "ok_live_test"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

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

test("windows are shares of the plan with fixed-block reset times", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_remaining_micros: 73_400_000,
    credits_included_micros: 100_000_000,
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 4_200_000,
    credits_per_week_micros: 50_000_000,
    cost_7d_micros: 18_900_000,
    plan_used_pct: 26.6,
    window_5h_used_pct: 16.8,
    window_7d_used_pct: 37.8,
    oldest_5h: "2026-11-18T15:00:00Z",
    oldest_7d: "2026-11-14T09:30:00Z",
    resets_5h_at: "2026-11-18T20:00:00Z",
    resets_7d_at: "2026-11-21T09:30:00Z",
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
    ["5 hours", "7 days", "Plan", "Requests / 5h"],
  )

  const [five, seven, plan] = usage.windows
  assert.equal(usage.signIn, "renewed")
  // Pure percentage windows carry no amount/limit/unit/display: Magpie
  // renders and localizes them from `used` alone.
  for (const w of [five, seven, plan]) {
    assert.equal(w.amount, undefined, `${w.name} carries amount`)
    assert.equal(w.limit, undefined, `${w.name} carries limit`)
    assert.equal(w.unit, undefined, `${w.name} carries unit`)
    assert.equal(w.display, undefined, `${w.name} carries display`)
  }
  assert.equal(five.used, 16.8)
  // Magpie's span is seconds, not milliseconds.
  assert.equal(five.span, 5 * 60 * 60)
  assert.equal(five.resetsAt, "2026-11-18T20:00:00.000Z")

  assert.equal(seven.used, 37.8)
  assert.equal(seven.span, 7 * 24 * 60 * 60)
  assert.equal(seven.resetsAt, "2026-11-21T09:30:00.000Z")

  assert.equal(plan.used, 26.6)
  assert.equal(plan.span, 30 * 24 * 3600)
  assert.equal(plan.resetsAt, "2026-12-18T00:00:00.000Z")

  const requests = usage.windows.find((w) => w.name.startsWith("Requests"))
  // The guardrail's used count travels as display alone: amount/limit would
  // make Magpie show limit - amount in Left mode, so 120 used of 60,000 would
  // read as 59,880 / 60,000 beside "99.8% left".
  assert.equal(requests.amount, undefined)
  assert.equal(requests.limit, undefined)
  assert.equal(requests.unit, undefined)
  assert.equal(requests.used, 0.2)
  assert.equal(requests.aside, true)
  assert.equal(requests.display, "120 / 60,000")
})

test("no window shows credits, dollars or a per-request estimate", async () => {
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
  for (const w of usage.windows) {
    assert.equal(w.note, undefined, `${w.name} carries a note`)
    if (w.name.startsWith("Requests")) {
      assert.ok(!/credit|\$/i.test(w.display), `${w.name} shows money: ${w.display}`)
    } else {
      assert.equal(w.display, undefined, `${w.name} carries display`)
    }
  }
  // Older servers without the *_pct fields: computed from the micros.
  assert.equal(usage.windows.find((w) => w.name === "5 hours").used, 50)
  assert.equal(usage.windows.find((w) => w.name === "Plan").used, 12.5)
})

test("percentages are truncated, never rounded", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_remaining_micros: 99_950_000,
    credits_included_micros: 100_000_000,
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 1,
    credits_per_week_micros: 50_000_000,
    cost_7d_micros: 0,
    plan_used_pct: 0.05,
    window_5h_used_pct: 99.96,
    window_7d_used_pct: 0.5,
    requests_5h: 0,
    requests_limit_5h: 0,
    model_window: {},
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  const by = Object.fromEntries(usage.windows.map((w) => [w.name, w.used]))
  assert.equal(by["Plan"], 0.05)
  assert.equal(by["5 hours"], 99.96)
  assert.equal(by["7 days"], 0.5)
})

test("an account without a plan does not show a share of nothing", async () => {
  stubFetch({
    email: "new@example.com",
    plan: "No plan",
    credits_remaining_micros: 0,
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
  assert.equal(usage.windows.find((w) => w.name === "Plan"), undefined)
  assert.equal(usage.windows.some((w) => w.name === "5 hours"), false)
  assert.deepEqual(usage.windows.map((w) => w.name), ["Requests / 5h"])
  // Nothing used yet: no count to show, just the share (so Magpie never makes
  // an aside window with a "0 / 60" display into a text-only row).
  assert.equal(usage.windows[0].display, undefined)
  assert.equal(usage.windows[0].used, 0)
})

test("the request guardrail's used count is display-only so Left mode cannot flip it", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    requests_5h: 359,
    requests_limit_5h: 70_000,
    model_window: { model: "deepseek-v4.1-flash-1214", used: 359, limit: 8_695 },
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  const requests = usage.windows.find((w) => w.name.startsWith("Requests"))
  assert.equal(requests.used, 4.12)
  assert.equal(requests.display, "359 / 8,695")
  assert.equal(requests.aside, true)
  // amount/limit would make Magpie's Left mode render limit - amount
  // (8,336 / 8,695) beside "剩余 95.9%".
  assert.equal(requests.amount, undefined)
  assert.equal(requests.limit, undefined)
  assert.equal(requests.unit, undefined)
})

test("an old server's block start still gives the block end", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_remaining_micros: 100_000_000,
    credits_included_micros: 100_000_000,
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 0,
    credits_per_week_micros: 50_000_000,
    cost_7d_micros: 0,
    oldest_5h: "2026-11-18T15:00:00Z",
    oldest_7d: null,
    requests_5h: 0,
    requests_limit_5h: 60_000,
    model_window: {},
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  assert.equal(usage.windows.find((w) => w.name === "5 hours").resetsAt, "2026-11-18T20:00:00.000Z")
  assert.equal(usage.windows.find((w) => w.name === "7 days").resetsAt, undefined)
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
  assert.equal(p.auth.icon, "https://openkodo.ai/openkodo-logo.svg")
  assert.equal(p.auth.provider, "openkodo")
})

test("models merge the authenticated efforts with the public prices", async () => {
  stubRoutes({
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
    "/api/plugin/usage": [200, { plan: "Go", email: "go@example.com" }],
  })

  const p = await plugin()
  const models = await p.provider.models({}, { auth: { key: KEY } })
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
  assert.deepEqual(out, { baseURL: "https://api.openkodo.ai/v1", apiKey: KEY })
  assert.deepEqual(await p.auth.loader(async () => ({})), {})
})
test("percentage-only payloads still create every window", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    window_5h_used_pct: 0,
    window_7d_used_pct: 12.34,
    plan_used_pct: 45.678,
    resets_5h_at: "2026-11-18T20:00:00Z",
    resets_7d_at: "2026-11-21T09:30:00Z",
    period_end: "2026-12-18T00:00:00Z",
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  assert.equal(usage.signIn, "renewed")
  assert.deepEqual(usage.windows.map((w) => w.name), ["5 hours", "7 days", "Plan"])
  const by = Object.fromEntries(usage.windows.map((w) => [w.name, w]))
  assert.equal(by["5 hours"].used, 0)
  assert.equal(by["7 days"].used, 12.34)
  assert.equal(by["Plan"].used, 45.67)
  assert.equal(by["Plan"].span, 30 * 24 * 3600)
  for (const w of usage.windows) {
    assert.equal(w.amount, undefined, `${w.name} carries amount`)
    assert.equal(w.limit, undefined, `${w.name} carries limit`)
    assert.equal(w.unit, undefined, `${w.name} carries unit`)
    assert.equal(w.display, undefined, `${w.name} carries display`)
  }
})

test("invalid, zero and second-precision timestamps never break the card", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    window_5h_used_pct: 10,
    window_7d_used_pct: 20,
    plan_used_pct: 30,
    resets_5h_at: "not-a-date",
    resets_7d_at: "0001-01-01T00:00:00Z",
    period_end: "0001-01-01T00:00:00Z",
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  assert.equal(usage.signIn, "renewed")
  assert.deepEqual(usage.windows.map((w) => w.name), ["5 hours", "7 days", "Plan"])
  for (const w of usage.windows) {
    assert.equal(w.resetsAt, undefined, `${w.name} carries resetsAt`)
  }

  stubFetch({
    email: "go@example.com",
    plan: "Go",
    window_5h_used_pct: 10,
    window_7d_used_pct: 20,
    plan_used_pct: 30,
    resets_5h_at: 1763524800,
    resets_7d_at: "1763524800",
    period_end: "2026-12-18T00:00:00Z",
  })
  const usageSeconds = await p.auth.usage(authed)
  const by = Object.fromEntries(usageSeconds.windows.map((w) => [w.name, w]))
  assert.equal(by["5 hours"].resetsAt, "2025-11-19T04:00:00.000Z")
  assert.equal(by["7 days"].resetsAt, "2025-11-19T04:00:00.000Z")
  assert.equal(by["Plan"].resetsAt, "2026-12-18T00:00:00.000Z")
})

test("legacy block starts in seconds still derive the block end", async () => {
  stubFetch({
    email: "go@example.com",
    plan: "Go",
    credits_per_5h_micros: 25_000_000,
    cost_5h_micros: 0,
    credits_per_week_micros: 50_000_000,
    cost_7d_micros: 0,
    oldest_5h: 1763424000,
    oldest_7d: "1763424000",
  })
  const p = await plugin()
  const usage = await p.auth.usage(authed)
  const by = Object.fromEntries(usage.windows.map((w) => [w.name, w]))
  assert.equal(by["5 hours"].resetsAt, "2025-11-18T05:00:00.000Z")
  assert.equal(by["7 days"].resetsAt, "2025-11-25T00:00:00.000Z")
})

test("usage forwards the caller AbortSignal", async () => {
  const controller = new AbortController()
  const calls = stubFetch({ plan: "Go", email: "go@example.com" })
  const p = await plugin()
  const usage = await p.auth.usage(authed, {}, { signal: controller.signal })
  assert.equal(usage.signIn, "renewed")
  assert.ok(calls[0].init.signal, "usage fetch carries no signal")
  assert.notEqual(calls[0].init.signal, controller.signal)
})

test("authorize forwards the caller AbortSignal", async () => {
  const controller = new AbortController()
  const calls = stubFetch({ plan: "Pro", email: "pro@example.com" })
  const p = await plugin()
  const result = await p.auth.methods[0].authorize({ apiKey: KEY }, { signal: controller.signal })
  assert.equal(result.type, "success")
  assert.ok(calls[0].init.signal, "authorize fetch carries no signal")
  assert.notEqual(calls[0].init.signal, controller.signal)
})

test("sign-in accepts a valid account with no plan", async () => {
  for (const plan of ["", null]) {
    stubFetch({ plan, email: "new@example.com" })
    const p = await plugin()
    const result = await p.auth.methods[0].authorize({ apiKey: KEY })
    assert.equal(result.type, "success")
    assert.equal(result.metadata.plan, plan)
    assert.equal(result.metadata.email, "new@example.com")
  }
})

