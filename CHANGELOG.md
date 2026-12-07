# Changelog

All notable changes to this package. Versioned independently of OpenKodo.

## 0.3.5

- Show every window as **% used**: 5 hours, 7 days and the plan. No credit
  or dollar figures, and no per-request estimate. A plan is not a balance
  for any mix of models; each model's limit is the whole plan on that model.
- Windows are fixed blocks counted from the plan period start. Reset times
  come from `resets_5h_at` / `resets_7d_at`; older servers fall back to the
  block start plus the window length.
- Percentages are truncated, never rounded (0.05% stays 0.05%; 99.96% reads
  99.9%).
- The monthly window is now called **Plan**. An account without a plan shows
  "No plan" instead of a percentage of nothing.
- The offline fallback cards list only the open models and MiniMax M4; every
  other model comes from the live catalogue.

## 0.3.4

- Advertise the full effort range the API now returns: `low` through
  `xhigh`/`max` for the GPT 6.x models, and `low` through `max` for
  MiniMax M4. The offline fallback cards carry the same levels, so a model
  no longer looks capped at `high` when the catalogue is unreachable.

## 0.3.3

- Refresh the offline fallback catalogue to the models served today
  (`deepseek-v4.1-flash-1017`, `deepseek-v4.1-flash-economy`,
  `deepseek-v4-pro-0813`, GLM-5.3 family, Hunyuan 4 family, GPT 6.x,
  MiniMax M4), each with its real context window and thinking levels.
- A host that cannot reach either catalog now shows those cards instead of
  older ids, so no model appears with a 200k prompt cap or an empty effort
  picker.

## 0.3.2

- Fix the model card showing 200k/250k context for every model. `limit.input`
  now mirrors the live catalog's real context window instead of being capped
  at 200k for early compaction.

## 0.3.1

- Render the 5-hour, 7-day and monthly windows as **plan credits**, not USD.
- Add an estimated "requests left" to the 5-hour window based on the account's
  recent average credit per request, so large agent requests are legible.
- Set `limit.input` to 200k on long-context models so agent hosts compact
  before a single prompt consumes a large share of the 5-hour credit cap.
- Document plan credits vs dollars and the early-compaction behavior.

## 0.3.0

- Show the reasoning levels each model declares in `GET /v1/models`
  (`low`/`medium`/`high`/`max`, and `none` where the model offers an off
  switch) instead of dropping `reasoning.efforts`.
- Merge the authenticated descriptor with the public catalog so names, limits
  and prices stay available.
- Move model limits into the `limit: { context, output }` shape Magpie reads,
  while keeping the older top-level fields for OpenCode 1.x.
- Fix usage windows: `used` is now a percentage, `amount` is the used value,
  `limit` is the cap, `unit` identifies the window's unit, and `span` is seconds.
- Rename the public repository to **OpenKodo Magpie Plugin**; the Magpie row
  still displays **OpenKodo**.

## 0.2.3

- First public release on npm as `openkodo`.
- Title the plugin **OpenKodo** through `magpie.name`, which is what magpie
  reads for a package's own row (the npm name must stay lowercase).

## 0.2.2

- Declare the provider icon on `auth`, which is where magpie reads it. 0.2.1
  set it on the config record, so the card kept the generic provider box.

## 0.2.1

- Show 5-hour, 7-day, and monthly windows together, each with its reset time.
- Add the OpenKodo provider icon.
- Format money in cents so floating-point noise never reaches the card.

## 0.1.1

- Show the per-model five-hour request window the account is closest to
  filling, instead of the plan-wide anti-abuse counter.

# Changelog

## 0.1.0

- Initial OpenKodo provider for OpenCode and magpie.
- API-key sign-in, live model catalog, credit balance, and 5-hour request window.
