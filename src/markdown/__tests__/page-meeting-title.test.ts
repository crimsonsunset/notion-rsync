/**
 * Page title resolution for meeting-notes pages.
 */

import { describe, it, expect } from "bun:test";
import type { PageNode } from "../../notion/tree.ts";
import type { MeetingNotesBlockResponse } from "../../notion/client.ts";
import { pageToMarkdown } from "../page.ts";
import { resolvePageTitle } from "../blocks.ts";

const PAGE_ID = "3a424584254b80bab244d07541609caa";

/** Build a minimal meeting-notes block with a human-readable title. */
function meetingNotesBlock(meetingTitle: string): MeetingNotesBlockResponse {
  return {
    object: "block",
    id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    type: "transcription",
    transcription: {
      title: [
        {
          type: "text",
          plain_text: meetingTitle,
          text: { content: meetingTitle, link: null },
          annotations: {
            bold: false,
            italic: false,
            strikethrough: false,
            underline: false,
            code: false,
            color: "default",
          },
          href: null,
        },
      ],
      status: "notes_ready",
      children: {},
    },
    has_children: false,
    meetingContent: { status: "notes_ready", summary: [] },
  };
}

describe("resolvePageTitle", () => {
  it("prefers meeting-notes block title over page property title", () => {
    const blocks = [meetingNotesBlock("Dev Sync: Bug Triage")];

    expect(resolvePageTitle("2026-07-21T12:01:00.000-06:00", blocks)).toBe("Dev Sync: Bug Triage");
  });
});

describe("pageToMarkdown meeting title", () => {
  it("uses meeting title in frontmatter and omits duplicate block heading", () => {
    const page: PageNode = {
      id: PAGE_ID,
      title: "2026-07-21T12:01:00.000-06:00",
      lastEditedTime: "2026-07-21T18:31:00.000Z",
      children: [],
      blocks: [meetingNotesBlock("Dev Sync: Bug Triage")],
    };

    const md = pageToMarkdown(page);

    expect(md.title).toBe("Dev Sync: Bug Triage");
    expect(md.filename).toBe("dev-sync-bug-triage.md");
    expect(md.content).toContain('title: "Dev Sync: Bug Triage"');
    expect(md.content).toContain("# Dev Sync: Bug Triage\n");
    expect(md.content.match(/# Dev Sync: Bug Triage/g)?.length).toBe(1);
  });
});
