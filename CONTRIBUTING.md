# Contributing

Thanks for helping maintain the OpenKodo Magpie plugin. This repository is
public: everything you commit ships to npm and is visible to every user.

## Ground rules

- Keep pull requests small and focused. One fix or feature per PR.
- Every change needs a test. `npm test` must pass, and new behaviour needs a
  test that would fail without it.
- Run `npm run check:public` before opening a PR. It keeps the published
  package free of credentials, customer data, internal hostnames and other
  identifiers that do not belong in a public package.
- Never commit API keys, tokens, customer emails, order ids, private
  endpoints or internal infrastructure details. Use placeholders in docs and
  tests.
- Do not change the published package `name` or the `magpie.name` users see.

## Workflow

1. Fork the repository (or create a branch if you have write access).
2. Make the change, add tests, and run:
   ```bash
   npm run check:public
   npm test
   npm run pack:check
   ```
3. Open a pull request against `main`. Describe the user-visible problem, the
   fix, and how you verified it.
4. A maintainer reviews. Releases are cut by tagging `vX.Y.Z`; CI publishes to
   npm and creates the GitHub release.

## Review and releases

- `main` should stay releasable at all times.
- Only maintainers merge and tag releases.
- Prompt fixes may be released as a patch; behaviour changes that affect the
  provider contract need a minor bump and a CHANGELOG entry.

## Reporting issues

Include the plugin version, the host (Magpie, OpenCode, or another
OpenCode-compatible client), and the exact error text. Redact anything private
before posting.
