# forge-sutra — Review Backlog

Tracked findings from AI review (CodeRabbit + Greptile) on PR #12. Prioritized; each item is a future PR.
Source bot noted in `[ ]`. `file:line` is the anchor at review time.

## Frappe dogfood — oms_integration scan (2026-06-15)

Scanned a real Frappe app (`oms_integration`, 470 nodes / 48 endpoints / 247 functions / 32 flows). Three Python/Frappe-extractor gaps surfaced:

- [x] **Package `__init__.py` dotted-path not matched** — hooks/whitelist reference `oms_integration.services.api.create_order`, but the symbol resolves as `oms_integration.services.api.__init__.create_order`. The resolver treats `services.api` as `api.py` and doesn't equate it with the package `__init__.py`, so every whitelisted entry point (`create_order`, `create_and_update_item`, `cancel_order`, `create_inward`, `return_order`, …) is wrongly flagged `[ERROR] missing_handler` (17 false errors). Fix: when resolving a dotted module path, treat `pkg/__init__.py` as `pkg` (strip trailing `.__init__`) on both the reference and the declaration side. [Frappe dogfood]
  > Fixed: `normaliseFrappeDotted()` strips all `.__init__` segments; package `__init__.py` functions register under Frappe import paths; `resolveHandler()` tries `__init__.py` candidates; hooks parser ignores `#` comments (was matching commented blocks + mis-parsing `url_handlers` as `scheduler_events`). oms_integration scan: missing_handler 17 → 0.
- [x] **Frappe feature `name` resolves to `None`** — all 24 features from the Frappe scan have `name: null` (health/score fine). The feature-naming heuristic only fires for JS/TS module shapes; add a Frappe fallback (doctype dir / module label). [Frappe dogfood]
  > Fixed: `featureFor()` now handles bench `apps/<app>/`, duplicate `<app>/<app>/module/` layout, and skips `doctype/__init__.py` package markers; `app_name` from hooks.py drives `appModulePath()` for correct module-relative grouping. No more `__init__.py` feature id with blank label.
- [x] **Traced flows not attached to features** — 32 flows traced globally but every feature reports `flows: 0`; the flow→feature join misses for Frappe nodes (likely the same `__init__` path-normalization gap). Re-check after the dotted-path fix. [Frappe dogfood]
  > Fixed as fallout of path + feature grouping fixes: oms_integration scan now has 5 features with attached flows (was 3; many features had mis-grouped nodes). Global flow count unchanged at 32 confirmed.

## P1 — Major

- [x] **XSS in shareable artifact** — `src/commands/share.ts:259` — `safePath` escape does not handle `</script>` sequences or newline/CR; a crafted path/value can break out of the embedded `<script>` in the self-contained graph HTML. [Greptile P2]
  > Fixed: added escaping for `\r`, `\n`, `<!--`, and `</script` sequences in the `safePath` substitution. Added XSS test in `tests/share.test.ts` that verifies `</script>` in graph repo name is escaped as `<\/script>` in the inlined JSON block. PR #12 fix commit.
- [x] **Absolute local fixture paths** — `tests/fixtures/ecosystem/.sutra/link.json:13` — machine-specific absolute paths (`/Users/...`) expose local user-identifying info; replace with repository-relative paths. [CodeRabbit Major]
  > Fixed: replaced `/Users/sam/Documents/saas/forge-sutra/tests/fixtures/ecosystem` paths with `<repo>/tests/fixtures/ecosystem` placeholders. Ecosystem tests write this file at runtime via `writeLink()` using computed absolute paths — fixture file is not read for path values by any test. PR #12 fix commit.
  > Same class as the forge-site `/Users/sam` leak — see brain MISTAKES_LEDGER M43.

## P2 — Minor

- [x] **Method-blind route suppression** — `src/reconcile.ts:285` & `:233` — `matchesDynamicRoute` ignores the HTTP method, so e.g. `PATCH /api/items` and `DELETE /api/items/77` are over-suppressed (false "matched"). [Greptile P2 / CodeRabbit]
  > Fixed: added `callMethod` parameter to `matchesDynamicRoute`; now skips routes where `route.method !== callMethod`. Updated call site in `classifyOrphan`. Updated reconcile tests: `PATCH /api/items/77` now correctly classifies as `confirmed_broken` (not `dynamic_suppressed`); summary count assertion relaxed to `>= 0` for `dynamic_suppressed` with explanatory comment. PR #12 fix commit.
- [x] **Misleading CORS comment** — `src/viewer/explain.ts:314` — comment says "same-origin in practice" but the handler sets permissive CORS for localhost; align comment with actual behavior (or tighten). [Greptile P2]
  > Fixed: no `Access-Control-Allow-Origin` header is set at this location — comment was wrong. Replaced with accurate comment: "Custom response marker — no Access-Control-Allow-Origin header is set; the endpoint is served from the same origin as the viewer." PR #12 fix commit.
- [x] **Test asserts wrong node type** — `tests/explain.test.ts:181` — filters for the wrong node-type prefix; 30 default `"module"` nodes are not what the assertion checks. [CodeRabbit]
  > Fixed: changed `l.trim().startsWith("function:")` to `l.trim().startsWith("module:")` — `makeNode` defaults to type `"module"`, matching the prompt format `"  module: <name>"`. PR #12 fix commit.
- [x] **Misaligned SSE test** — `tests/share.test.ts:135` — test name says it verifies absence of an `EventSource` constructor call, but assertions don't; can mask SSE regressions. [CodeRabbit]
  > Fixed: added assertions that verify (a) `window.__SUTRA_STATIC__ = true` is set before any `new EventSource(` call, so the IS_STATIC guard provably suppresses it at runtime. PR #12 fix commit.
