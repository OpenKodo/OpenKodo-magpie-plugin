#!/usr/bin/env node
// Local release gate for a public repository.
//
// The repository is public and has collaborators. Before a release, fail if
// the public surface contains credentials, backend details, customer data, or
// commercial pricing terms.
//
// Vendor names, internal order prefixes, and model names that should not be
// compared publicly live in .public-denylist (gitignored) or in the
// PUBLIC_DENYLIST environment variable. The list is deliberately not committed:
// this script must stay safe to publish.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))

const PUBLIC_FILES = [
  "index.mjs",
  "v1.mjs",
  "v2.mjs",
  "README.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "PUBLISHING.md",
  "package.json",
  "package-lock.json",
]

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(mjs|js|md|json|yml|yaml)$/.test(name) || name === "CODEOWNERS")
      out.push(path)
  }
  return out
}

const files = [
  ...PUBLIC_FILES.map((name) => join(ROOT, name)),
  ...walk(join(ROOT, "test")),
  ...(existsSync(join(ROOT, ".github")) ? walk(join(ROOT, ".github")) : []),
]

const checks = [
  {
    label: "credential-looking value",
    re: /(?:\bok_live_[A-Za-z0-9_-]{20,}\b|\bsk-[A-Za-z0-9]{20,}\b|\bre_[A-Za-z0-9_]{20,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g,
  },
  {
    label: "commercial pricing detail",
    re: /\b(?:multiplier|credit rate|upstream|supplier|wholesale|margin|CCR|invoice|RMB|CNY|cost card)\b/gi,
    // PUBLISHING.md lists these terms only to forbid committing them.
    allowFile: (file) => relative(ROOT, file) === "PUBLISHING.md",
    allowLine: (line) => /cost cards,|multipliers, margins|supplier names|cost-card/.test(line),
  },
  {
    label: "backend / infrastructure detail",
    re: /\b(?:gateway|database|postgres|psql|docker|redis|ssh|api\/admin|admin\/|secrets\.|settings\.)\b/gi,
    // PUBLISHING.md lists these terms only to forbid committing them.
    // GitHub Actions references like secrets.NAME are public workflow syntax,
    // not a committed settings file.
    allowFile: (file) =>
      relative(ROOT, file) === "PUBLISHING.md" ||
      relative(ROOT, file).startsWith(".github/"),
    allowLine: (line, match) =>
      /database or host names|admin paths/.test(line) ||
      (match === "secrets." && /secrets\.\$?(?:\{|\w)/.test(line)),
  },
  {
    label: "IP address",
    re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  },
  {
    label: "real email address",
    re: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    allow: (match) => /@(?:example\.com|openkodo\.dev)$/i.test(match),
  },
]

function loadPrivateTerms() {
  const raw = []
  if (process.env.PUBLIC_DENYLIST) raw.push(process.env.PUBLIC_DENYLIST)
  try {
    raw.push(readFileSync(join(ROOT, ".public-denylist"), "utf8"))
  } catch {}
  return [...new Set(
    raw
      .flatMap((value) => String(value).split(/[\n,]/))
      .map((value) => value.trim())
      .filter(Boolean),
  )]
}

const privateTerms = loadPrivateTerms()
if (privateTerms.length) {
  const escaped = privateTerms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  checks.push({
    label: "private denylist term",
    // Case-sensitive by default: a vendor name such as "Zero" must not flag
    // the ordinary English word "zero". Lowercase variants can be added to
    // the private list explicitly.
    re: new RegExp(`\\b(?:${escaped.join("|")})\\b`, "g"),
  })
} else {
  console.warn("warning: no PUBLIC_DENYLIST or .public-denylist; vendor-specific check skipped")
}

const allowLine = (line) =>
  // Public API fields the plugin must read. They are part of the plugin
  // contract, not internal cost data.
  /cost_5h_micros|cost_7d_micros|credits_per_5h_micros|credits_per_week_micros/.test(line)

// Model ids and names the public catalogue and the website already show. The
// private list keeps shorthand for them ("1017", "Eco") that must not leak
// into prose; naming the full id is the public contract, so only these exact
// strings are taken out of the line before the private-term pass.
const PUBLIC_MODEL_IDS =
  /\bdeepseek-v4\.1-flash-(?:1017|economy)\b|DeepSeek V4\.1 Flash (?:1017|Economy|Eco)\b/g

let findings = 0
for (const file of files) {
  const text = readFileSync(file, "utf8")
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(PUBLIC_MODEL_IDS, "")
    if (allowLine(line)) continue
    for (const check of checks) {
      if (check.allowFile?.(file) && check.allowLine?.(line)) continue
      check.re.lastIndex = 0
      let match
      while ((match = check.re.exec(line)) !== null) {
        if (check.allowFile?.(file) && check.allowLine?.(line, match[0])) continue
        break
      }
      if (!match) continue
      if (check.allow?.(match[0])) continue
      console.error(`${relative(ROOT, file)}:${i + 1}: ${check.label}: ${match[0]}`)
      findings++
    }
  }
}

if (findings > 0) {
  console.error(`\nPublic surface check failed: ${findings} finding(s).`)
  console.error("Remove the item or add a narrowly-scoped allow rule only if it is public by design.")
  process.exit(1)
}

console.log(`Public surface check passed (${files.length} files).`)
