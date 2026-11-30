/**
 * Renderer tests for meeting-notes / transcription blocks.
 */

import { describe, it, expect } from "bun:test";
import {
  blockToMarkdown,
  MEETING_NOTES_END,
  MEETING_NOTES_START,
  type NotionBlock,
} from "../blocks.ts";
import type { MeetingContent, MeetingNotesBlockResponse } from "../../notion/client.ts";

const PAGE_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MEETING_BLOCK_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/** Wrap expected section markdown in the generated meeting-notes markers. */
function wrapped(body: string): string {
  return `${MEETING_NOTES_START}\n\n${body}\n${MEETING_NOTES_END}\n`;
}

/** Build a minimal paragraph block for section content. */
function paragraphBlock(id: string, text: string): NotionBlock {
  return {
    object: "block",
    id,
    type: "paragraph",
    paragraph: {
      rich_text: [
        {
          type: "text",
          text: { content: text, link: null },
          annotations: {
            bold: false,
            italic: false,
            strikethrough: false,
            underline: false,
            code: false,
            color: "default",
          },
          plain_text: text,
          href: null,
        },
      ],
      color: "default",
    },
    has_children: false,
    created_time: "2024-01-01T00:00:00.000Z",
    last_edited_time: "2024-01-01T00:00:00.000Z",
    created_by: { id: "user-1", object: "user" },
    last_edited_by: { id: "user-1", object: "user" },
    archived: false,
    in_trash: false,
    parent: { type: "page_id", page_id: PAGE_ID },
  } as NotionBlock;
}

/** Build a meeting-notes block with optional fetched section content. */
function meetingNotesBlock(
  type: "transcription" | "meeting_notes",
  meetingContent: MeetingContent,
  title = "Dev Sync"
): MeetingNotesBlockResponse {
  const payload = {
    title: [
      {
        type: "text" as const,
        plain_text: title,
        text: { content: title, link: null },
        annotations: {
          bold: false,
          italic: false,
          strikethrough: false,
          underline: false,
          code: false,
          color: "default" as const,
        },
        href: null,
      },
    ],
    status: meetingContent.status,
    children: {},
  };

  return {
    object: "block",
    id: MEETING_BLOCK_ID,
    type,
    ...(type === "transcription" ? { transcription: payload } : { meeting_notes: payload }),
    has_children: false,
    meetingContent,
    created_time: "2024-01-01T00:00:00.000Z",
    last_edited_time: "2024-01-01T00:00:00.000Z",
    created_by: { id: "user-1", object: "user" },
    last_edited_by: { id: "user-1", object: "user" },
    archived: false,
    in_trash: false,
    parent: { type: "page_id", page_id: PAGE_ID },
  };
}

describe("blockToMarkdown meeting-notes rendering", () => {
  it("renders full fill state with summary and notes", () => {
    const block = meetingNotesBlock("transcription", {
      status: "notes_ready",
      summary: [paragraphBlock("summary-1", "Summary content")],
      notes: [paragraphBlock("notes-1", "Notes content")],
    });

    const result = blockToMarkdown(block as NotionBlock);

    expect(result).toBe(
      wrapped("# Dev Sync\n\n## Summary\n\nSummary content\n\n## Notes\n\nNotes content\n")
    );
    expect(result).not.toContain("Status:");
  });

  it("renders partial fill state with summary only", () => {
    const block = meetingNotesBlock("meeting_notes", {
      status: "notes_ready",
      summary: [paragraphBlock("summary-1", "Summary content")],
      notes: [],
    });

    const result = blockToMarkdown(block as NotionBlock);

    expect(result).toBe(wrapped("# Dev Sync\n\n## Summary\n\nSummary content\n"));
    expect(result).not.toContain("## Notes");
  });

  it("renders empty fill state with title only", () => {
    const block = meetingNotesBlock("transcription", {
      status: "notes_ready",
    });

    const result = blockToMarkdown(block as NotionBlock);

    expect(result).toBe(wrapped("# Dev Sync\n"));
    expect(result).not.toContain("## Summary");
    expect(result).not.toContain("## Notes");
  });

  it("renders in-progress status line when not notes_ready", () => {
    const block = meetingNotesBlock("transcription", {
      status: "summary_in_progress",
      summary: [paragraphBlock("summary-1", "Partial summary")],
    });

    const result = blockToMarkdown(block as NotionBlock);

    expect(result).toContain("*Status: summary_in_progress*\n");
    expect(result).toContain("## Summary\n\nPartial summary\n");
  });

  it("renders transcript section when transcript content is present", () => {
    const block = meetingNotesBlock("transcription", {
      status: "notes_ready",
      summary: [paragraphBlock("summary-1", "Summary content")],
      transcript: [paragraphBlock("transcript-1", "Transcript content")],
    });

    const result = blockToMarkdown(block as NotionBlock);

    expect(result).toContain("## Transcript\n\nTranscript content\n");
  });

  it("omits transcript section when transcript content is absent", () => {
    const block = meetingNotesBlock("transcription", {
      status: "notes_ready",
      summary: [paragraphBlock("summary-1", "Summary content")],
    });

    const result = blockToMarkdown(block as NotionBlock);

    expect(result).not.toContain("## Transcript");
  });

  it("omits block title when it matches context pageTitle", () => {
    const block = meetingNotesBlock("transcription", {
      status: "notes_ready",
      summary: [paragraphBlock("summary-1", "Summary content")],
    });

    const result = blockToMarkdown(block as NotionBlock, 0, {
      databases: new Map(),
      pageTitle: "Dev Sync",
    });

    expect(result).not.toContain("# Dev Sync");
    expect(result).toContain("## Summary\n\nSummary content\n");
  });
});
