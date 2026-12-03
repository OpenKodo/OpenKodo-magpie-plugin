# Publishing

This repository is public and has collaborators. Treat every commit as
customer-visible.

## Release gate

Run these before every tag/publish:

```bash
npm run check:public
npm test
npm run pack:check
```

`check:public` fails on credentials, backend or infrastructure details,
customer data, commercial pricing terms, and any term in the private denylist.

## Private denylist

Create `.public-denylist` in the repository root (gitignored), one term per
line, for supplier names, internal order prefixes, and model names that must
not be compared publicly. CI reads the same list from the `PUBLIC_DENYLIST`
Actions secret. Never commit the list.

If the list is not configured, the gate still checks credentials, backend
details, customer data and generic pricing terms; it only skips the
vendor-specific pass.

## Do not include

- Supplier or upstream names, cost cards, multipliers, margins, invoices, or
  currency-conversion internals.
- Internal endpoints, database or host names, IP addresses, or admin paths.
- Customer emails, account IDs, order IDs, or API keys.
- Model-by-model commercial comparisons.

If a finding is public by design, add a narrow allow rule in
`scripts/check-public.mjs`, not a broad file exclusion.
