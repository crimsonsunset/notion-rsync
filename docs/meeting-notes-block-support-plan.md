# Meeting Notes (Transcription) Block Support Plan

**Status:** 🔲 Not started
**Last updated:** Jul 22, 2026
**Fork:** `crimsonsunset/notion-rsync` (parent `nonfx/notion-sync`), branch `feat/meeting-notes-block-support` off `master`
**Scope:** Render Notion AI meeting-notes blocks (`transcription` pre-`2026-03-11`, `meeting_notes` from `2026-03-11` on) as real markdown content — summary + notes first, transcript behind a config flag — instead of the current `<!-- Unknown block type: transcription -->` empty placeholder.
**Related:** [jsg-tech-check `rivendell-notion-sync-wiring-plan.md`](https://github.com/crimsonsunset/jsg-tech-check/blob/master/docs/planning/rivendell-notion-sync-wiring-plan.md) (the consumer — Job Notes meeting pages are hollow without this) · `docs/config-file-support-plan.md` (selector/date-filter conventions this plan follows) · `docs/rate-limit-throttle-and-incremental-sync-plan.md` (the pacing/incremental machinery this plan's extra fetches route through) · [Notion Block reference](https://developers.notion.com/reference/block) · [Working with page content](https://developers.notion.com/guides/data-apis/working-with-page-content)

---

## TL;DR

A live date-filter test against Job Notes came back with 9 pages written, all headers with no body — every one hit `<!-- Unknown block type: transcription -->`. Notion MCP's `fetch` on the same pages shows a full AI-generated summary. The gap: `transcription`/`meeting_notes` blocks are read-only metadata containers — `title`, `status`, and three pointer IDs (`summary_block_id`, `notes_block_id`, `transcript_block_id`) — not `has_children` content. `blockToMarkdown`'s renderer never learned this shape, so it falls into the generic `default` case and discards everything.

This plan teaches the fetch layer to follow those three pointers via the same `blocks.children.list` call every other block already uses, and teaches the render layer a new case that emits `## Summary` / `## Notes` sections. Transcript is fetched too but gated behind a config flag (default off) — full transcripts are long, and Job Notes' actual KB value is almost entirely in the summary/action-items, not verbatim dialogue.

Testing is scoped to exactly one page: `https://app.notion.com/p/crimsonsunset/3a424584254b80bab244d07541609caa` (a real `Dev Sync` meeting note in the Meeting Notes Inbox, confirmed via Notion MCP to have populated summary content, empty notes, and a real transcript) — not the full Job Notes tree, to keep iteration fast and rate-limit exposure near zero while the renderer is being built.

---

## Overview

**What this is:** A new block-type handler for Notion's AI meeting-notes feature, following the same "detect at fetch time, render as a dedicated case" pattern the fork already uses for `api_unsupported` and `unsupported`. Adds one config flag (`includeTranscript`, default `false`) to control the expensive part.

**What this is NOT:** Not a rewrite of the block pipeline — `fetchBlocks`/`fetchBlocksRecursive` in `client.ts` and the `blockToMarkdown` switch in `blocks.ts` are extended, not restructured. Not the [`retrieveMarkdown`](https://developers.notion.com/reference/retrieve-page-markdown) API path (Option 2 from the brainstorm) — that's a parallel ingestion engine with its own formatting conventions and no push-side symmetry; rejected in favor of staying inside the existing block-tree pipeline. Not a fix for index-page `notion://` link bloat — that's a known, separate gap (out-of-sync children still list as raw links) and stays as current preserve-unknown-links behavior per explicit decision.

**Why now:** Job Notes is the near-term Rivendell big-bang source, and its whole value as a KB source is meeting content. Nine synced pages with zero body content is a silent failure mode that would ship straight to LightRAG as noise unless caught now.

**Dependency chain:**

```
transcription/meeting_notes block appears in blocks.children.list response (already fetched, already visible in logs)
  ↓
client.ts: detect the type, follow children.summary_block_id / notes_block_id / (transcript_block_id if enabled)
  ↓
each pointer fetched via existing collectPaginatedGated → withRetry → waitForSlot (same rate-limit gate as everything else)
  ↓
attach fetched content as structured data on the block (not just raw NotionBlock[] children)
  ↓
blocks.ts: new case renders title + status + ## Summary + ## Notes + (## Transcript if fetched)
  ↓
verify against the single test page — real summary text appears in the written .md file
  ↓
config flag (includeTranscript) wired through schema/load, defaulting to off
  ↓
upstream PR against nonfx/notion-sync (transcription support isn't tracked in their TODO.md today — net-new contribution)
```

---

## Decisions

| # | Decision | Rationale |
|---|---|---|
| 1 | Fetch summary + notes always; transcript only when `includeTranscript: true` (default `false`) | Confirmed via propose-opts-brainstorm: summary/notes cover nearly all KB query value at ~40% of the extra API cost. Transcript can be large (a 30-minute meeting can run hundreds of blocks) and isn't needed for most RAG queries. Keeping it opt-in avoids blowing up cold-sync time on Job Notes' full history before the value is proven. |
| 2 | Detect both `transcription` (pre-`2026-03-11`) and `meeting_notes` (`2026-03-11`+) type strings and payload keys | The fork sets no `Notion-Version` header (confirmed via dig — `client.ts` has no version pin), so the SDK default applies and the exact type name returned depends on the account's effective API version. Handling only one name silently breaks depending on when Notion flips the default. |
| 3 | Enrich at fetch time in `client.ts`, not lazily in the renderer | `blockToMarkdown` in `blocks.ts` has no `Client` reference and is a pure function over already-fetched data — matches the existing architecture where `fetchBlocks`/`fetchBlocksRecursive` do all recursive/child fetching before rendering ever runs. Giving the renderer network access would be a new, inconsistent pattern. |
| 4 | Attach fetched section content as a new typed field (e.g. `meetingContent: { summary, notes, transcript }`) on the block, not reused as `.children` | `.children` on a `NotionBlock` means "nested blocks under this block" throughout the fork (`has_children` recursion). The three pointer IDs aren't children of the transcription block in that sense — they're sibling content blocks referenced by ID. Reusing `.children` for a different relationship would make `fetchBlocksRecursive`'s generic `has_children` recursion logic ambiguous for this one block type. |
| 5 | Manually type the response shape instead of waiting for an SDK bump | `@notionhq/client` v2.2.15 (current pin) has no `transcription`/`meeting_notes` member in its `BlockObjectResponse` union — confirmed via dig. [notion-sdk-js PR #668](https://github.com/makenotion/notion-sdk-js/pull/668) adds this but isn't released yet. A local interface (mirroring the fork's existing `UnsupportedBlock` pattern in `client.ts`) unblocks this plan without a dependency bump; swap to SDK types later as a mechanical follow-up. |
| 6 | Push-side stays untouched — meeting-notes output is never round-tripped | Meeting-notes blocks are API read-only (confirmed in Notion docs — "You cannot create or update them using the API"). The rendered `## Summary`/`## Notes`/`## Transcript` markdown must be skipped on push the same way `notion-unsupported` divs already are (`parser.ts`), so editing a synced meeting note locally and pushing back doesn't error against a read-only block type. |
| 7 | In-progress transcriptions (`status !== "notes_ready"`) render available sections plus a status line, never throw | `status` values include `transcription_in_progress`, `summary_in_progress`, etc. — pointer IDs can be `undefined` while processing. The renderer must treat missing pointers as "not ready yet," not as an error, since a synced page might legitimately catch a meeting mid-processing. |
| 8 | Test exclusively against one page during development | User-designated test page (`3a424584254b80bab244d07541609caa`, "Dev Sync: Bug Triage, Backend Decoupling & Monday Deadline") has confirmed non-empty summary, empty notes, and a real transcript per Notion MCP — a realistic mixed-fill test case without needing a full Job Notes crawl (530+ pages, rate-limit exposure) while the renderer is unproven. |

---

## Scope

### In scope

- `client.ts`: local type for the meeting-notes block response (`title`, `status`, `children: { summary_block_id?, notes_block_id?, transcript_block_id? }`, `calendar_event?`, `recording?`), covering both `transcription` and `meeting_notes` type/key names (Decision #2)
- `client.ts`: detection in `fetchBlocks`/`fetchBlocksRecursive` — when a block's type matches, fetch each present pointer ID via `collectPaginatedGated(client.blocks.children.list, { block_id })` (same call every other block content fetch uses) and attach as `meetingContent` on the block
- Config flag `includeTranscript` (global + optional per-source override, mirroring `dateFilter`'s shape) in `src/config/schema.ts` / `src/config/load.ts`; default `false`
- `blocks.ts`: new `case "transcription": case "meeting_notes":` rendering title as a heading, a status line when not `notes_ready`, `## Summary` (rendered via existing `blocksToMarkdown` over the fetched summary blocks), `## Notes` (same, skipped entirely if empty), `## Transcript` only when `meetingContent.transcript` is present
- `parser.ts` (push path): skip the new rendered sections the same way `notion-unsupported` is already skipped, so push never attempts to write back read-only meeting content
- Tests (Bun): fetch-layer pointer resolution (mocked `blocks.children.list`), renderer output for all three fill states (empty/partial/full), `includeTranscript` on/off behavior, in-progress `status` handling, push-side skip
- Manual verification against the single designated test page with `-v` logging, comparing rendered `.md` output to the Notion MCP `fetch` result for the same page
- Docs: `README.md` note on meeting-notes support + the new config flag, `TODO.md` entry (net-new — not currently tracked upstream), `CHANGELOG.md` entry

### Out of scope

- **`retrieveMarkdown` API path** (brainstorm Option 2) — rejected; would be a second ingestion engine parallel to the block pipeline with no push symmetry
- **Index-page `notion://` link bloat for out-of-scope children** — explicit decision to keep current preserve-unknown-links behavior; tracked as a known gap, not this plan's problem
- **SDK type upgrade** — Decision #5; manual types now, mechanical swap to official SDK types once `@notionhq/client` ships PR #668, tracked as a follow-up not blocking this plan
- **Full Job Notes / Meeting Transcriptions database (270+ pages) rollout** — this plan proves the renderer against one page; wiring it into the Rivendell big-bang config is `rivendell-notion-sync-wiring-plan.md`'s concern once this ships
- **Calendar/recording metadata rendering** (`calendar_event`, `recording` fields) — fetched and available on the type but not rendered to markdown in v1; revisit if a real KB query needs meeting attendee/time data

---

## Architecture

### Meeting-notes block shape (per [Notion Block reference](https://developers.notion.com/reference/block))

```typescript
// client.ts — new local type (Decision #5)
interface MeetingNotesBlockResponse {
  object: "block";
  id: string;
  type: "transcription" | "meeting_notes"; // Decision #2
  transcription?: MeetingNotesPayload; // pre-2026-03-11 key
  meeting_notes?: MeetingNotesPayload; // 2026-03-11+ key
  has_children: false;
}

interface MeetingNotesPayload {
  title: RichTextItemResponse[];
  status:
    | "transcription_not_started"
    | "transcription_paused"
    | "transcription_in_progress"
    | "transcription_failed"
    | "summary_in_progress"
    | "notes_ready";
  children: {
    summary_block_id?: string;
    notes_block_id?: string;
    transcript_block_id?: string;
  };
  calendar_event?: { start_time: string; end_time: string; attendees?: string[] };
  recording?: { start_time: string; end_time: string };
}
```

### Fetch-time enrichment flow

```mermaid
flowchart TD
  list["blocks.children.list result\n(existing fetchBlocks/fetchBlocksRecursive)"]
  detect{"block.type ==\ntranscription or meeting_notes?"}
  passthrough["fullBlocks.push(block)\n(unchanged path for every other type)"]
  payload["read transcription/meeting_notes payload\n(whichever key is present)"]
  summary["summary_block_id present?\n→ collectPaginatedGated(children.list)"]
  notes["notes_block_id present?\n→ collectPaginatedGated(children.list)"]
  transcript{"includeTranscript config\n AND transcript_block_id present?"}
  transcriptFetch["→ collectPaginatedGated(children.list)"]
  attach["attach as block.meetingContent =\n{ status, summary?, notes?, transcript? }"]
  render["blocks.ts new case:\ntitle + status line + ## Summary + ## Notes + ## Transcript?"]

  list --> detect
  detect -- no --> passthrough
  detect -- yes --> payload --> summary --> notes --> transcript
  transcript -- yes --> transcriptFetch --> attach
  transcript -- no --> attach
  attach --> render
```

Every pointer fetch is a normal `collectPaginatedGated(client.blocks.children.list, { block_id })` call — the same helper every other block-content fetch already uses, so it inherits rate-limit pacing (`waitForSlot`) and per-page retry with zero new plumbing (Decision #3, and directly reuses the machinery from `docs/rate-limit-throttle-and-incremental-sync-plan.md`).

### Config shape addition

```jsonc
{
  "includeTranscript": false, // global default (new)
  "sources": [
    {
      "id": "2c724584254b8143b130c8b2f8033552",
      "name": "Job Notes",
      "includeTranscript": true // per-source override (new, optional)
    }
  ]
}
```

Mirrors `dateFilter`'s existing global-default + per-source-override shape (`config-file-support-plan.md` Decision #3's intersection pattern doesn't apply here since this is a boolean, not a range — per-source simply overrides global when present).

---

## Files to Create

| File | Purpose |
|---|---|
| `src/notion/__tests__/meeting-notes.test.ts` | Fetch-layer pointer resolution + `includeTranscript` gating tests |
| `src/markdown/__tests__/meeting-notes-render.test.ts` | Renderer output tests for empty/partial/full fill states |

## Files to Modify

| File | Change |
|---|---|
| `src/notion/client.ts` | `MeetingNotesBlockResponse`/`MeetingNotesPayload` types; detection + pointer-fetch enrichment in `fetchBlocks`/`fetchBlocksRecursive` |
| `src/markdown/blocks.ts` | New `case "transcription": case "meeting_notes":` in `blockToMarkdown` |
| `src/markdown/parser.ts` | Skip rendered meeting-notes sections on push (mirrors existing `notion-unsupported` skip) |
| `src/config/schema.ts` | `includeTranscript?: boolean` on `ConfigFile` and `SourceConfig` |
| `src/config/load.ts` | Resolve effective `includeTranscript` (per-source override, else global default) |
| `README.md` | Meeting-notes support section + `includeTranscript` flag docs |
| `TODO.md` | New entry for meeting-notes/transcription block support |
| `CHANGELOG.md` | Entry for this feature |

---

## Phasing

### Phase 1: Types + fetch-layer pointer resolution (~0.5 day)

- Add `MeetingNotesBlockResponse`/`MeetingNotesPayload` types to `client.ts`
- Detect the block type in `fetchBlocks` and `fetchBlocksRecursive`; resolve `summary_block_id`/`notes_block_id` via `collectPaginatedGated`; attach as `meetingContent`
- Unit tests with mocked `blocks.children.list` covering: both type names, missing pointers (in-progress status), populated pointers
- Manual check: run against the single test page (`3a424584254b80bab244d07541609caa`) with `-v` logging; confirm log lines show the extra pointer fetches happening and no 429s

**Outcome:** The fetch layer pulls real summary/notes content off the wire for the test page; nothing renders differently yet (still falls through to the `default` case), but the data is there to inspect in a debugger or temp log line.

### Phase 2: Renderer (~0.5 day)

- New `case "transcription": case "meeting_notes":` in `blocks.ts` — title, status line (only when not `notes_ready`), `## Summary` via `blocksToMarkdown` over fetched summary blocks, `## Notes` (same, omitted if empty)
- Unit tests for all three fill states plus the in-progress-status line
- Manual check: re-run against the test page, read the actual `.md` output, confirm the summary text matches what Notion MCP's `fetch` showed for the same page

**Outcome:** The test page's synced markdown file contains real, readable summary content instead of an empty comment — directly comparable line-for-line against the MCP fetch result used to diagnose this gap.

### Phase 3: Transcript flag + config wiring (~0.5 day)

- `includeTranscript` in `schema.ts`/`load.ts` (global + per-source override), default `false`
- Transcript pointer fetch gated behind the resolved flag; `## Transcript` section rendered only when fetched
- Push-side skip in `parser.ts` for all three new sections
- Tests: flag on/off behavior, push round-trip skip

**Outcome:** Toggling `includeTranscript: true` in a test config against the same single page produces a `## Transcript` section; toggling it off (default) reproduces Phase 2's output unchanged. Pushing a locally-edited copy of the synced file doesn't error on the read-only block sections.

### Phase 4: Docs + upstream PR prep (~0.5 day)

- `README.md`, `TODO.md`, `CHANGELOG.md` updates
- Full test + lint (OXLint) + format (OXFmt) pass
- Open PR against `nonfx/notion-sync` (net-new feature, not on their roadmap today — call this out in the PR description)

**Outcome:** A self-contained PR fixing the exact hollow-meeting-page failure hit during Job Notes date-filter testing, installable on Rivendell ahead of the Job Notes big-bang sync.

---

## Key Files Referenced

| File | What it informs |
|---|---|
| `src/notion/client.ts` | `fetchBlocks`/`fetchBlocksRecursive` — the exact fetch loop to extend; `UnsupportedBlock`/`createUnsupportedBlock` — the pattern to mirror for the new type |
| `src/markdown/blocks.ts` | `blockToMarkdown` switch — where the `default` case currently swallows this block type; existing `api_unsupported`/`unsupported` cases as the rendering pattern to follow |
| `src/markdown/parser.ts` | Push-side skip logic for `notion-unsupported` — the pattern the new sections must mirror |
| `docs/config-file-support-plan.md` | `dateFilter`'s global-default + per-source-override shape — the pattern `includeTranscript` follows |
| `docs/rate-limit-throttle-and-incremental-sync-plan.md` | `collectPaginatedGated`/`withRetry`/`waitForSlot` — the exact machinery every new pointer fetch routes through with zero new plumbing |
| [Notion Block reference](https://developers.notion.com/reference/block) | Authoritative meeting-notes/transcription payload shape, status enum, type rename at `2026-03-11` |
| [Working with page content](https://developers.notion.com/guides/data-apis/working-with-page-content) | Confirms meeting-notes blocks are metadata containers requiring separate pointer fetches |
| [notion-sdk-js PR #668](https://github.com/makenotion/notion-sdk-js/pull/668) | Upcoming official SDK types — informs Decision #5's manual-type-now, swap-later approach |
| Test page: [`Dev Sync: Bug Triage...`](https://app.notion.com/p/crimsonsunset/3a424584254b80bab244d07541609caa) | Confirmed via Notion MCP to have populated summary, empty notes, real transcript — the single page all phases verify against |

---

## Related Documentation

- [jsg-tech-check `rivendell-notion-sync-wiring-plan.md`](https://github.com/crimsonsunset/jsg-tech-check/blob/master/docs/planning/rivendell-notion-sync-wiring-plan.md) — Job Notes is the consumer waiting on this before its content is KB-useful
- `docs/config-file-support-plan.md` — selector/config conventions this plan's `includeTranscript` flag follows
- `docs/rate-limit-throttle-and-incremental-sync-plan.md` — rate-limit + incremental-sync machinery this plan's extra fetches route through unchanged
- upstream [`nonfx/notion-sync`](https://github.com/nonfx/notion-sync) — target for the eventual PR; meeting-notes support is not currently tracked in their `TODO.md`

---

_Created: Jul 22, 2026_
