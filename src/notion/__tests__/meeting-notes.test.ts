/**
 * Fetch-layer tests for meeting-notes block pointer resolution.
 */

import { describe, it, expect, mock, beforeEach } from "bun:test";
import type { Client } from "@notionhq/client";
import type { MeetingNotesBlockResponse, NotionBlock } from "../client.ts";

const PAGE_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MEETING_BLOCK_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SUMMARY_POINTER_ID = "cccccccccccccccccccccccccccccccc";
const NOTES_POINTER_ID = "dddddddddddddddddddddddddddddddd";
const TRANSCRIPT_POINTER_ID = "11111111111111111111111111111111";
const SUMMARY_PARAGRAPH_ID = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const NOTES_PARAGRAPH_ID = "ffffffffffffffffffffffffffffffff";

interface ListArgs {
  block_id: string;
  start_cursor?: string;
}

interface PaginatedBlocks {
  results: unknown[];
  has_more: boolean;
  next_cursor: string | null;
}

const listResponses = new Map<string, PaginatedBlocks>();
const listCalls: ListArgs[] = [];

const listMock = mock(async (args: ListArgs): Promise<PaginatedBlocks> => {
  listCalls.push(args);
  const response = listResponses.get(args.block_id);
  if (!response) {
    throw new Error(`No mock response for block_id: ${args.block_id}`);
  }
  return response;
});

const fakeClient = {
  blocks: {
    children: {
      list: listMock,
    },
  },
} as unknown as Client;

const { fetchBlocks, resetIncludeTranscript, setIncludeTranscript } = await import("../client.ts");

/** Build a minimal paragraph block returned by pointer fetches. */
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

/** Build a meeting-notes block stub for either API type name. */
function meetingNotesBlock(
  type: "transcription" | "meeting_notes",
  payload: MeetingNotesBlockResponse["transcription"]
): MeetingNotesBlockResponse {
  return {
    object: "block",
    id: MEETING_BLOCK_ID,
    type,
    ...(type === "transcription" ? { transcription: payload } : { meeting_notes: payload }),
    has_children: false,
    created_time: "2024-01-01T00:00:00.000Z",
    last_edited_time: "2024-01-01T00:00:00.000Z",
    created_by: { id: "user-1", object: "user" },
    last_edited_by: { id: "user-1", object: "user" },
    archived: false,
    in_trash: false,
    parent: { type: "page_id", page_id: PAGE_ID },
  };
}

function seedPopulatedMeetingPage(
  type: "transcription" | "meeting_notes",
  withTranscript = false
): void {
  listResponses.set(PAGE_ID, {
    results: [
      meetingNotesBlock(type, {
        title: [
          {
            type: "text",
            plain_text: "Dev Sync",
            text: { content: "Dev Sync", link: null },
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
        children: {
          summary_block_id: SUMMARY_POINTER_ID,
          notes_block_id: NOTES_POINTER_ID,
          ...(withTranscript ? { transcript_block_id: TRANSCRIPT_POINTER_ID } : {}),
        },
      }),
    ],
    has_more: false,
    next_cursor: null,
  });

  listResponses.set(SUMMARY_POINTER_ID, {
    results: [paragraphBlock(SUMMARY_PARAGRAPH_ID, "Summary content")],
    has_more: false,
    next_cursor: null,
  });

  listResponses.set(NOTES_POINTER_ID, {
    results: [paragraphBlock(NOTES_PARAGRAPH_ID, "Notes content")],
    has_more: false,
    next_cursor: null,
  });

  if (withTranscript) {
    listResponses.set(TRANSCRIPT_POINTER_ID, {
      results: [paragraphBlock("transcript-1", "Transcript content")],
      has_more: false,
      next_cursor: null,
    });
  }
}

describe("fetchBlocks meeting-notes pointer resolution", () => {
  beforeEach(() => {
    listResponses.clear();
    listCalls.length = 0;
    listMock.mockClear();
    resetIncludeTranscript();
  });

  it("resolves summary and notes pointers for transcription blocks", async () => {
    seedPopulatedMeetingPage("transcription");

    const blocks = await fetchBlocks(fakeClient, PAGE_ID);
    const meetingBlock = blocks[0] as MeetingNotesBlockResponse;

    expect(meetingBlock.type).toBe("transcription");
    expect(meetingBlock.meetingContent?.status).toBe("notes_ready");
    expect(meetingBlock.meetingContent?.summary).toHaveLength(1);
    expect(meetingBlock.meetingContent?.summary?.[0]?.type).toBe("paragraph");
    expect(meetingBlock.meetingContent?.notes).toHaveLength(1);
    expect(listCalls.map((call) => call.block_id)).toEqual([
      PAGE_ID,
      SUMMARY_POINTER_ID,
      NOTES_POINTER_ID,
    ]);
  });

  it("resolves summary and notes pointers for meeting_notes blocks", async () => {
    seedPopulatedMeetingPage("meeting_notes");

    const blocks = await fetchBlocks(fakeClient, PAGE_ID);
    const meetingBlock = blocks[0] as MeetingNotesBlockResponse;

    expect(meetingBlock.type).toBe("meeting_notes");
    expect(meetingBlock.meetingContent?.status).toBe("notes_ready");
    expect(meetingBlock.meetingContent?.summary).toHaveLength(1);
    expect(meetingBlock.meetingContent?.notes).toHaveLength(1);
    expect(listCalls.map((call) => call.block_id)).toEqual([
      PAGE_ID,
      SUMMARY_POINTER_ID,
      NOTES_POINTER_ID,
    ]);
  });

  it("attaches status only when pointers are missing (in-progress)", async () => {
    listResponses.set(PAGE_ID, {
      results: [
        meetingNotesBlock("transcription", {
          title: [],
          status: "summary_in_progress",
          children: {},
        }),
      ],
      has_more: false,
      next_cursor: null,
    });

    const blocks = await fetchBlocks(fakeClient, PAGE_ID);
    const meetingBlock = blocks[0] as MeetingNotesBlockResponse;

    expect(meetingBlock.meetingContent?.status).toBe("summary_in_progress");
    expect(meetingBlock.meetingContent?.summary).toBeUndefined();
    expect(meetingBlock.meetingContent?.notes).toBeUndefined();
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]?.block_id).toBe(PAGE_ID);
  });

  it("does not fetch transcript pointer when includeTranscript is false", async () => {
    seedPopulatedMeetingPage("transcription", true);

    const blocks = await fetchBlocks(fakeClient, PAGE_ID);
    const meetingBlock = blocks[0] as MeetingNotesBlockResponse;

    expect(meetingBlock.meetingContent?.transcript).toBeUndefined();
    expect(listCalls.map((call) => call.block_id)).toEqual([
      PAGE_ID,
      SUMMARY_POINTER_ID,
      NOTES_POINTER_ID,
    ]);
  });

  it("fetches transcript pointer when includeTranscript is true", async () => {
    seedPopulatedMeetingPage("meeting_notes", true);
    setIncludeTranscript(true);

    const blocks = await fetchBlocks(fakeClient, PAGE_ID);
    const meetingBlock = blocks[0] as MeetingNotesBlockResponse;

    expect(meetingBlock.meetingContent?.transcript).toHaveLength(1);
    expect(listCalls.map((call) => call.block_id)).toEqual([
      PAGE_ID,
      SUMMARY_POINTER_ID,
      NOTES_POINTER_ID,
      TRANSCRIPT_POINTER_ID,
    ]);
  });
});
