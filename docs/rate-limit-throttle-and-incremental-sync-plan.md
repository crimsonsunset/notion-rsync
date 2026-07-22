# Rate-Limit Throttle + Incremental Sync Plan

**Status:** 🔵 Planned
**Last updated:** Jul 21, 2026
**Fork:** `crimsonsunset/notion-rsync` (parent `nonfx/notion-sync`), branch `feat/rate-limit-throttle-and-incremental-sync` off `main`
**Scope:** Add a proactive interval-based rate limiter in front of every Notion API call, and cache each page's real `last_edited_time` in the sync index so re-syncs skip block-content fetches for pages that haven't changed. Closes the gap flagged (but explicitly deferred) in `docs/config-file-support-plan.md` Decision #7/Out-of-scope, and picks up `PLAN-STAGE-2.md`'s unimplemented "request queue with rate limiting" note.
**Related:** [jsg-tech-check `rivendell-notion-sync-wiring-plan.md`](https://github.com/crimsonsunset/jsg-tech-check/blob/master/docs/planning/rivendell-notion-sync-wiring-plan.md) (the consumer — hit this exact rate limit three times in one evening testing the date-filter feature) · `docs/config-file-support-plan.md` (prior plan that deferred this) · `TODO.md` Phase 2.3 (adjacent but distinct — checksum-based *local* change detection, not remote-timestamp caching) · `AGENTS.md` (repo stack + structure)

---

## TL;DR

`notion-rsync` today has 429 handling but no 429 *prevention*. The crawl's concurrency limiter (`runWithConcurrency`, cap of 2 in `tree.ts`) throttles how many requests are in flight at once, not how many happen per second — two concurrent slots firing small JSON reads back-to-back can easily average 10-20 req/sec against Notion's documented 3 req/sec sustained ceiling. Every sync run also re-crawls and re-fetches full block content for every page, every time, with zero incremental skip — confirmed live tonight: three consecutive test syncs against the same ~530-page tree tripped the rate limit three separate times in under two hours.

This plan adds two independent, complementary fixes: (1) a hand-rolled interval gate in `client.ts` that paces every outbound API call to a safe fraction of the 3 req/sec ceiling, so cold-cache first syncs stop getting 429'd reactively and instead self-throttle proactively; and (2) a cached `notionLastEdited` timestamp per page in the sync index, so `fetchAllBlocks` skips the expensive block-content fetch (and the writer skips rewriting the file) for any page whose Notion `last_edited_time` hasn't changed since the last run.

Neither fix touches the config-file/selector/date-filter work from the prior plan — this is purely inside the pull engine (`client.ts`, `tree.ts`, `sync/index.ts`, `sync/engine.ts`, `markdown/writer.ts`).

---

## Overview

**What this is:** A pacing layer and a caching layer, both inside the existing pull engine. The rate limiter makes every sync run — cold or warm — safe against Notion's per-connection ceiling. The incremental cache makes every *repeat* sync run fast by skipping content fetches (and file rewrites) for anything unchanged.

**What this is NOT:** Not a config-file feature — no new user-facing knob is added (Decision #2 below). Not a rewrite of the crawl or write pipeline; both are extended with a skip check, not restructured. Not the checksum-based local change detection tracked in `TODO.md` Phase 2.3 — that's a different mechanism (local file hash vs. Notion's own remote timestamp) solving a different problem (detecting local edits for push) and stays untouched.

**Why now:** Tonight's live testing of the config-file date-filter feature hit Notion's rate limit three separate times against the same workspace in under two hours, purely from re-running the same full crawl repeatedly. That's not test-harness abuse — it's what any user with a moderately large or content-heavy workspace hits on their very first sync, and on every sync after that, since nothing is cached. The prior plan (`config-file-support-plan.md`) explicitly deferred this ("Rate-limit/retry redesign — only exposing the existing `withRetry` knobs via config; no new backoff algorithm") — this plan is that deferred work.

**Dependency chain:**

```
client.ts: every Notion API call already funnels through withRetry()
  ↓
interval gate added inside withRetry, ahead of the first attempt (not just retries)
  ↓
cold-cache first sync self-throttles under 3 req/sec → no more reactive 429s
  ↓
sync/index.ts: PageState gains notionLastEdited (Notion's real last_edited_time, cached)
  ↓
engine.ts loads prior index before fetchAllBlocks, passes cached map through
  ↓
tree.ts: fetchAllBlocks skips fetchPageBlocks when node.lastEditedTime === cached value
  ↓
writer.ts: skips mkdir/writeFile for skipped nodes, still records path/title for the new index
  ↓
warm re-syncs only pay for pages that actually changed
```

---

## Decisions

| # | Decision | Rationale |
|---|---|---|
| 1 | Rate limiter covers **both pull and push** paths | Dig confirmed every API call — pull (`fetchPage`, `fetchChildren`, `fetchBlocks`, `fetchDatabase`, `fetchDatabasePages`) and push (`notion/writer.ts`'s write calls) — already funnels through the single `withRetry()` choke point in `client.ts`. Gating there costs nothing extra to cover push too, and push has no rate-limit protection today at all. |
| 2 | Rate limit is **hardcoded** (~2.7 req/sec), not a new config field | Notion's ceiling is fixed and external — a user-tunable knob would just let someone dial it up into more 429s, which is exactly the failure mode this plan removes. `concurrency` and `retry.attempts` stay as the existing coarse config knobs; this is a correctness floor underneath them, not a new user-facing surface. |
| 3 | Incremental skip applies **only to block-content fetch**, not to tree-crawl pruning | The tree walk (`buildPageTree`/`buildDatabaseTree` → `fetchChildren`) still runs every time to detect new, moved, or deleted pages — Notion doesn't guarantee a parent's own `last_edited_time` bumps when a child is added/removed, so skipping crawl for an "unchanged" parent risks silently missing structural changes underneath it. Block-content fetch (the expensive, deeply-recursive part per `fetchBlocksRecursive`) is the safe thing to skip: a page's own `last_edited_time` is Notion's authoritative signal that its *content* changed. |
| 4 | Cache Notion's real timestamp in a **new** `PageState.notionLastEdited` field, leaving existing `lastEdited` untouched | `lastEdited` is currently wall-clock sync time, written by `engine.ts`, `partial.ts`, and `push.ts` alike. Repurposing it risks changing behavior for any consumer expecting "when did I last sync this" (e.g. a future `status` command). Adding a sibling field keeps this change additive and low-risk. |
| 5 | Rate limiter is a **hand-rolled interval gate**, no new dependency | `package.json` currently has zero runtime dependencies (Notion client is the only real one). A safe-pace gate is a single-purpose ~30-line module (track last-request timestamp, `await sleep` if the next call would land inside the interval) — not worth a dependency like `p-queue` for this repo's size and philosophy. |
| 6 | Skipping block-content fetch also means **skipping the file rewrite** for that page | If `fetchAllBlocks` doesn't re-fetch a page's blocks, there's nothing new to render — forcing a rewrite would just reproduce byte-identical markdown at the cost of a new file mtime (the exact "not byte-idempotent" behavior flagged during date-filter testing). `writer.ts` gets a new branch: unchanged pages are left untouched on disk but still register a `WriteResult` so the index and stale-file cleanup treat them as present. |
| 7 | Gate lives **inside `withRetry`**, not at each call site | Every read and write call already routes through `withRetry` (confirmed via dig, including the easy-to-miss `findNestedDatabases` call in `tree.ts` that bypasses the named fetch helpers). One gate at that single choke point covers all current and future call sites uniformly, instead of remembering to add pacing to every new API call individually. |

---

## Scope

### In scope

- `src/notion/rate-limiter.ts`: a minimal interval gate (module-level, hand-rolled, no new dependency) exposing something like `await waitForSlot()`, tuned to ~2.7 req/sec (safety margin under Notion's documented 3 req/sec average)
- `withRetry` in `client.ts` calls the gate before each attempt (including the first, not just retries)
- `PageState.notionLastEdited` added to `sync/index.ts`'s schema (new, additive field)
- `fetchAllBlocks` in `tree.ts` accepts a lookup (page id → cached `notionLastEdited`) and skips `fetchPageBlocks` when `node.lastEditedTime` matches the cached value
- `writer.ts`'s `writePageRecursive` skips `mkdir`/`writeFile` for a node whose `blocks` stayed `null` because it was skip-cached (not because it's excluded/a database) — still registers a `WriteResult` with the existing path/title so it isn't treated as stale
- `engine.ts` wires it together: load the prior index before `fetchAllBlocks`, build the lookup map, pass it through, and populate `notionLastEdited` from `PageNode.lastEditedTime` (not wall-clock) when writing the new index
- Tests (Bun): rate-limiter pacing (fake timers, assert calls space out correctly), skip-vs-fetch decision in `fetchAllBlocks` (mocked unchanged vs. changed `lastEditedTime`), writer skip-write behavior, and an `engine.ts` integration test proving a second sync run with no upstream changes makes zero block-content API calls
- Docs: `README.md` note on rate limiting + incremental behavior (no new config to document, just behavior), `TODO.md` (add/close relevant item), `CHANGELOG.md` entry

### Out of scope

- **Configurable rate limit** — hardcoded per Decision #2; revisit only if a real user hits a workspace-specific need (e.g. a paid Notion plan with a documented higher ceiling — none exists today per the API docs)
- **Tree-crawl pruning for unchanged subtrees** — deferred per Decision #3; the crawl itself is comparatively cheap (one `pages.retrieve` + one `blocks.children.list` per node, no recursive descent into nested blocks) so the content-fetch skip alone should deliver the bulk of the savings
- **Checksum-based local change detection** (`TODO.md` Phase 2.3) — a different, orthogonal mechanism for detecting local file edits ahead of push; this plan only touches the pull side's remote-timestamp cache
- **Push-path incremental skip** — the rate limiter extends to push (Decision #1), but push already has its own local-vs-remote conflict model; skip-caching content fetches doesn't apply to writes
- **Watch mode / webhooks** — this tool's model is poll-based CLI sync; no change here

---

## Architecture

### Rate limiter

```typescript
// src/notion/rate-limiter.ts
const MIN_INTERVAL_MS = 370; // ~2.7 req/sec, safety margin under Notion's 3 req/sec ceiling
let lastRequestAt = 0;

export async function waitForSlot(): Promise<void> {
  const now = Date.now();
  const elapsed = now - lastRequestAt;
  if (elapsed < MIN_INTERVAL_MS) {
    await new Promise((resolve) => setTimeout(resolve, MIN_INTERVAL_MS - elapsed));
  }
  lastRequestAt = Date.now();
}
```

`withRetry` calls `await waitForSlot()` immediately before each attempt (including the very first, not just retries after a 429). Because every read (`fetchPage`, `fetchChildren`, `fetchBlocks`, `fetchDatabase`, `fetchDatabasePages`, the nested `findNestedDatabases` call in `tree.ts`) and every write (`notion/writer.ts`'s push path) already routes through `withRetry`, this single change paces the entire client uniformly with no per-call-site wiring.

### Incremental skip flow

```mermaid
flowchart TD
  prev["prior index.json\npageId -> notionLastEdited"]
  build["tree.ts buildPageTree/buildDatabaseTree\n(always runs — detects new/moved/deleted pages)"]
  fetch["fetchAllBlocks(tree, skipMap)"]
  decide{"node.lastEditedTime\n== cached notionLastEdited?"}
  skip["leave blocks = null\n(no API call)"]
  fetchBlocks["fetchPageBlocks\n(API call)"]
  write["writer.ts writePageRecursive"]
  writeDecide{"blocks === null\nAND not excluded/database?"}
  skipWrite["skip mkdir/writeFile\nstill register WriteResult"]
  doWrite["render + write markdown"]
  prev --> fetch
  build --> fetch --> decide
  decide -- yes --> skip --> write
  decide -- no --> fetchBlocks --> write
  write --> writeDecide
  writeDecide -- yes --> skipWrite
  writeDecide -- no --> doWrite
```

The crawl (`build`) still walks the entire tree every run (Decision #3) — only the block-content fetch and the corresponding file write are conditionally skipped.

### Index schema change

```typescript
// src/sync/index.ts
export interface PageState {
  path: string;
  title: string;
  lastEdited: string; // unchanged: wall-clock sync time
  notionLastEdited?: string; // new: Notion's real last_edited_time, for incremental skip
}
```

Optional (`?`) so existing index files without the field are read safely — the first sync after this ships simply has no cached value to compare against and fetches everything once, same as today, then starts caching from there.

---

## Files to Create

| File | Purpose |
|---|---|
| `src/notion/rate-limiter.ts` | Interval gate: `waitForSlot()` paces calls to ~2.7 req/sec |
| `src/notion/__tests__/rate-limiter.test.ts` | Pacing behavior test (fake timers) |
| `docs/rate-limit-throttle-and-incremental-sync-plan.md` | This plan |

## Files to Modify

| File | Change |
|---|---|
| `src/notion/client.ts` | `withRetry` calls `waitForSlot()` before each attempt, including the first |
| `src/sync/index.ts` | Add optional `PageState.notionLastEdited` field |
| `src/notion/tree.ts` | `fetchAllBlocks` accepts a `pageId -> notionLastEdited` lookup; skips `fetchPageBlocks` on a match |
| `src/markdown/writer.ts` | `writePageRecursive` skips `mkdir`/`writeFile` when `blocks === null` for a non-excluded, non-database node; still registers `WriteResult` |
| `src/sync/engine.ts` | Loads prior index before `fetchAllBlocks`, builds the lookup map, passes it through; populates `notionLastEdited` from `PageNode.lastEditedTime` on the new index write |
| `README.md` | Note on rate-limit pacing + incremental-skip behavior |
| `TODO.md` | Add/close relevant roadmap item |
| `CHANGELOG.md` | Entry for rate limiter + incremental sync |

---

## Phasing

### Phase 1: Rate limiter (~0.5 day)

- `src/notion/rate-limiter.ts`: interval gate module
- Wire into `withRetry` in `client.ts`, ahead of the first attempt
- Bun test with fake timers asserting calls are spaced at least `MIN_INTERVAL_MS` apart

**Outcome:** A sync against a large workspace no longer gets reactively 429'd — the client self-paces under 3 req/sec from the very first request, verifiable by timing consecutive API calls in a test and in a real run's log timestamps.

### Phase 2: Index schema + engine wiring (~0.5 day)

- Add `PageState.notionLastEdited` to `sync/index.ts` (optional field)
- `engine.ts`: read the prior index before calling `fetchAllBlocks`, build a `Map<pageId, notionLastEdited>`, populate the new field from `PageNode.lastEditedTime` when writing the updated index
- No skip logic yet — this phase just plumbs the cache through and starts populating it

**Outcome:** After one sync, `index.json` has `notionLastEdited` populated for every page. A second sync still fetches everything (no skip logic yet) but the cache is now available to build on.

### Phase 3: Incremental block-fetch + write skip (~1 day)

- `fetchAllBlocks` in `tree.ts` accepts the lookup map, skips `fetchPageBlocks` when `node.lastEditedTime` matches the cached value
- `writer.ts`'s `writePageRecursive` gets the new skip-write branch (recognize `blocks === null` on a non-excluded, non-database node as "unchanged," not "not yet fetched")
- Bun tests: mocked tree with a mix of changed/unchanged `lastEditedTime` values, asserting exactly the changed pages trigger `fetchPageBlocks` and `writeFile`
- `engine.ts` integration test: sync once, mutate nothing, sync again — assert zero `fetchBlocks`-equivalent calls on the second run

**Outcome:** Re-running a sync against an unchanged workspace makes zero block-content API calls and rewrites zero files — verifiable both in a test and by running the real Rivendell config twice in a row and diffing file mtimes (should be identical, closing the "not byte-idempotent" gap flagged during date-filter testing).

### Phase 4: Docs + upstream PR prep (~0.5 day)

- `README.md`: note the pacing + incremental behavior (no new config to document)
- `TODO.md`: add/close relevant item
- `CHANGELOG.md` entry
- Full test + lint (OXLint) + format (OXFmt) pass
- Open PR against `nonfx/notion-sync`

**Outcome:** A self-contained PR is open upstream fixing the exact rate-limit failure mode hit three times tonight, and the fork branch is installable on Rivendell for safer, faster re-syncs.

---

## Key Files Referenced

| File | What it informs |
|---|---|
| `src/notion/client.ts` | `withRetry` — the single choke point every API call already flows through (Decision #7) |
| `src/notion/tree.ts` | `PageNode.lastEditedTime` (already populated from Notion's real timestamp), `fetchAllBlocks`'s existing skip pattern (`isDatabase \|\| excluded`) to extend |
| `src/sync/engine.ts` | `sync()`'s current unconditional `buildTree` → `fetchAllBlocks` flow; where `lastEdited: new Date().toISOString()` is set today (wall-clock, left untouched per Decision #4) |
| `src/sync/index.ts` | `PageState`/`SyncIndex` schema to extend additively |
| `src/markdown/writer.ts` | `writePageRecursive`'s existing excluded-node branches — the pattern to mirror for the new skip-write branch |
| `docs/config-file-support-plan.md` | Prior plan that explicitly deferred this work (Out of scope: "Rate-limit/retry redesign") |
| `PLAN-STAGE-2.md` (L600-603) | Original unimplemented note: "Notion API: 3 requests/second... Implement request queue with rate limiting" |
| `TODO.md` (L102-104, L208) | Phase 2.3 (distinct local-checksum mechanism, not touched here) and the historical "Rate limiting is real" learning note this plan formally resolves |

---

## Related Documentation

- [jsg-tech-check `rivendell-notion-sync-wiring-plan.md`](https://github.com/crimsonsunset/jsg-tech-check/blob/master/docs/planning/rivendell-notion-sync-wiring-plan.md) — the consumer that hit this rate limit three times in one evening testing the date-filter feature
- `docs/config-file-support-plan.md` — prior plan; Decision #7/Out-of-scope explicitly deferred this work
- upstream [`nonfx/notion-sync`](https://github.com/nonfx/notion-sync) — [PR #4](https://github.com/nonfx/notion-sync/pull/4) (the config-file + date-filter PR) flags this as a planned follow-up in its own description
- `PLAN-STAGE-2.md` — original two-way-sync plan; already flagged "3 requests/second" and an unimplemented request queue

---

_Created: Jul 21, 2026_
