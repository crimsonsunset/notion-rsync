/**
 * Notion API client wrapper
 */

import { Client, isFullPage, isFullBlock, isFullDatabase } from "@notionhq/client";
import type {
  PageObjectResponse,
  BlockObjectResponse,
  DatabaseObjectResponse,
  RichTextItemResponse,
} from "@notionhq/client/build/src/api-endpoints";
import { log } from "../utils/logger.ts";
import { waitForSlot } from "./rate-limiter.ts";

export type NotionPage = PageObjectResponse;
export type NotionBlock = BlockObjectResponse | UnsupportedBlock | MeetingNotesBlockResponse;
export type NotionDatabase = DatabaseObjectResponse;

/** Payload for Notion AI meeting-notes blocks (transcription / meeting_notes). */
export interface MeetingNotesPayload {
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

/** Fetched summary/notes content attached at fetch time. */
export interface MeetingContent {
  status: MeetingNotesPayload["status"];
  summary?: NotionBlock[];
  notes?: NotionBlock[];
  transcript?: NotionBlock[];
}

/** Local type for read-only meeting-notes blocks (not yet in SDK union). */
export interface MeetingNotesBlockResponse {
  object: "block";
  id: string;
  type: "transcription" | "meeting_notes";
  transcription?: MeetingNotesPayload;
  meeting_notes?: MeetingNotesPayload;
  has_children: false;
  meetingContent?: MeetingContent;
  created_time: string;
  last_edited_time: string;
  created_by: { id: string; object: "user" };
  last_edited_by: { id: string; object: "user" };
  archived: boolean;
  in_trash: boolean;
  parent: BlockObjectResponse["parent"];
}

/** Placeholder for blocks that can't be fetched via API */
export interface UnsupportedBlock {
  object: "block";
  id: string;
  type: "api_unsupported";
  api_unsupported: {
    message: string;
    block_id: string;
  };
  has_children: false;
}

/** Create a placeholder block for API-unsupported content */
function createUnsupportedBlock(blockId: string, message: string): UnsupportedBlock {
  return {
    object: "block",
    id: blockId,
    type: "api_unsupported",
    api_unsupported: {
      message,
      block_id: blockId,
    },
    has_children: false,
  };
}

/** Default retry budget when config does not override */
export const DEFAULT_RETRY_ATTEMPTS = 5;

let retryAttempts = DEFAULT_RETRY_ATTEMPTS;
let includeTranscript = false;

/**
 * Set the max retry count for rate-limited Notion API calls (config-driven runs).
 */
export function setRetryAttempts(attempts: number): void {
  retryAttempts = attempts;
}

/**
 * Reset retry budget to the built-in default (single-root sync).
 */
export function resetRetryAttempts(): void {
  retryAttempts = DEFAULT_RETRY_ATTEMPTS;
}

/**
 * Set whether meeting-notes transcript pointer content is fetched (config-driven runs).
 */
export function setIncludeTranscript(value: boolean): void {
  includeTranscript = value;
}

/**
 * Reset transcript fetch to the built-in default (off).
 */
export function resetIncludeTranscript(): void {
  includeTranscript = false;
}

export interface NotionClientOptions {
  token: string;
}

/**
 * Creates a configured Notion client
 */
export function createNotionClient(options: NotionClientOptions): Client {
  return new Client({
    auth: options.token,
  });
}

/**
 * Retry wrapper with exponential backoff for rate limits
 * Respects Retry-After header from Notion API
 */
export async function withRetry<T>(fn: () => Promise<T>, maxRetries = retryAttempts): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await waitForSlot();
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;

      // Check if it's a rate limit error
      const isRateLimited =
        (err instanceof Error &&
          (err.message.includes("rate limited") || err.message.includes("429"))) ||
        (typeof err === "object" &&
          err !== null &&
          "status" in err &&
          (err as { status: number }).status === 429);

      if (isRateLimited) {
        if (attempt === maxRetries) {
          throw err; // Don't wait on the last attempt
        }

        // Try to get Retry-After from the error (Notion client includes headers)
        let delay = 1000 * Math.pow(2, attempt); // Default exponential backoff

        if (typeof err === "object" && err !== null && "headers" in err) {
          const headers = (err as { headers: Headers }).headers;
          const retryAfter = headers?.get?.("retry-after");
          if (retryAfter) {
            delay = parseInt(retryAfter, 10) * 1000; // Convert seconds to ms
            log.warn(
              `Rate limited, Retry-After: ${retryAfter}s (attempt ${attempt + 1}/${maxRetries + 1})`
            );
          } else {
            log.warn(
              `Rate limited, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${maxRetries + 1})`
            );
          }
        } else {
          log.warn(
            `Rate limited, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${maxRetries + 1})`
          );
        }

        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      // For other errors, don't retry
      throw err;
    }
  }

  throw lastError;
}

/** Minimal shape of a Notion paginated list response. */
interface PaginatedResult<Item> {
  results: Item[];
  next_cursor: string | null;
  has_more: boolean;
}

/**
 * Paginate a Notion list endpoint with per-page rate-limit gating + retry.
 *
 * Replaces `withRetry(() => collectPaginatedAPI(fn, args))`: the SDK collector
 * gated and retried only the first page, so its internal cursor requests
 * bypassed the limiter and a page with many children could still burst past the
 * 3 req/sec ceiling. Here every cursor page goes through `withRetry`, so each
 * one passes through `waitForSlot` and is retried independently.
 */
export async function collectPaginatedGated<Args extends { start_cursor?: string }, Item>(
  listFn: (args: Args) => Promise<PaginatedResult<Item>>,
  firstPageArgs: Args
): Promise<Item[]> {
  const results: Item[] = [];
  let startCursor: string | undefined;

  do {
    const pageArgs = (
      startCursor ? { ...firstPageArgs, start_cursor: startCursor } : firstPageArgs
    ) as Args;
    const page = await withRetry(() => listFn(pageArgs));
    results.push(...page.results);
    startCursor = page.has_more && page.next_cursor ? page.next_cursor : undefined;
  } while (startCursor);

  return results;
}

/**
 * Fetch a page by ID
 */
export async function fetchPage(client: Client, pageId: string): Promise<NotionPage> {
  log.debug(`Fetching page: ${pageId}`);

  const response = await withRetry(() => client.pages.retrieve({ page_id: pageId }));

  if (!isFullPage(response)) {
    throw new Error(`Page ${pageId} is not accessible or is a partial response`);
  }

  return response;
}

export interface ChildItems {
  pages: NotionPage[];
  databaseIds: string[];
}

/**
 * Fetch all child pages and child databases of a page/block
 */
export async function fetchChildren(client: Client, blockId: string): Promise<ChildItems> {
  log.debug(`Fetching children of: ${blockId}`);

  const blocks = await collectPaginatedGated(client.blocks.children.list, {
    block_id: blockId,
  });

  const pages: NotionPage[] = [];
  const databaseIds: string[] = [];

  for (const block of blocks) {
    if (!isFullBlock(block)) continue;

    if (block.type === "child_page") {
      const page = await fetchPage(client, block.id);
      pages.push(page);
    } else if (block.type === "child_database") {
      databaseIds.push(block.id);
    }
  }

  return { pages, databaseIds };
}

/**
 * Whether a block is a Notion AI meeting-notes container (either API type name).
 */
function isMeetingNotesBlock(block: NotionBlock): block is MeetingNotesBlockResponse {
  return block.type === "transcription" || block.type === "meeting_notes";
}

/**
 * Read the meeting-notes payload regardless of pre/post 2026-03-11 type key.
 */
function getMeetingNotesPayload(block: MeetingNotesBlockResponse): MeetingNotesPayload | undefined {
  return block.transcription ?? block.meeting_notes;
}

/**
 * Fetch summary and notes pointer content for a meeting-notes block.
 */
async function enrichMeetingNotesBlock(
  client: Client,
  block: MeetingNotesBlockResponse
): Promise<void> {
  const payload = getMeetingNotesPayload(block);
  if (!payload) {
    return;
  }

  const meetingContent: MeetingContent = {
    status: payload.status,
  };

  const { summary_block_id, notes_block_id } = payload.children ?? {};

  if (summary_block_id) {
    meetingContent.summary = await fetchBlocksRecursive(
      client,
      summary_block_id,
      "meeting_notes_summary"
    );
  }

  if (notes_block_id) {
    meetingContent.notes = await fetchBlocksRecursive(
      client,
      notes_block_id,
      "meeting_notes_notes"
    );
  }

  const { transcript_block_id } = payload.children ?? {};
  if (includeTranscript && transcript_block_id) {
    meetingContent.transcript = await fetchBlocksRecursive(
      client,
      transcript_block_id,
      "meeting_notes_transcript"
    );
  }

  block.meetingContent = meetingContent;
}

/**
 * Fetch all blocks of a page (the actual content)
 */
export async function fetchBlocks(client: Client, blockId: string): Promise<NotionBlock[]> {
  log.debug(`Fetching blocks of: ${blockId}`);

  let blocks;
  try {
    blocks = await collectPaginatedGated(client.blocks.children.list, {
      block_id: blockId,
    });
  } catch (err) {
    // Handle unsupported block types (e.g., ai_block)
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("is not supported")) {
      log.warn(`Unsupported block in ${blockId}: ${message}`);
      // Return a placeholder block so it renders in markdown
      return [createUnsupportedBlock(blockId, message)];
    }
    throw err;
  }

  const fullBlocks: NotionBlock[] = [];

  for (const block of blocks) {
    if (!isFullBlock(block)) continue;
    const notionBlock = block as NotionBlock;
    fullBlocks.push(notionBlock);

    if (isMeetingNotesBlock(notionBlock)) {
      await enrichMeetingNotesBlock(client, notionBlock);
      continue;
    }

    // Recursively fetch children if the block has them
    if (block.has_children) {
      const blockType = "type" in block ? block.type : "unknown";
      const children = await fetchBlocksRecursive(client, block.id, blockType);
      (notionBlock as NotionBlock & { children?: NotionBlock[] }).children = children;
    }
  }

  return fullBlocks;
}

/**
 * Recursively fetch nested blocks
 */
async function fetchBlocksRecursive(
  client: Client,
  blockId: string,
  parentType?: string
): Promise<NotionBlock[]> {
  let blocks;
  try {
    blocks = await collectPaginatedGated(client.blocks.children.list, {
      block_id: blockId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("is not supported")) {
      log.warn(
        `Unsupported nested block in ${blockId} (parent: ${parentType || "unknown"}): ${message}`
      );
      return [createUnsupportedBlock(blockId, message)];
    }
    throw err;
  }

  const fullBlocks: NotionBlock[] = [];

  for (const block of blocks) {
    if (!isFullBlock(block)) continue;
    const notionBlock = block as NotionBlock;
    fullBlocks.push(notionBlock);

    if (isMeetingNotesBlock(notionBlock)) {
      await enrichMeetingNotesBlock(client, notionBlock);
      continue;
    }

    if (block.has_children) {
      const blockType = "type" in block ? block.type : "unknown";
      const children = await fetchBlocksRecursive(client, block.id, blockType);
      (notionBlock as NotionBlock & { children?: NotionBlock[] }).children = children;
    }
  }

  return fullBlocks;
}

/**
 * Extract page title from page properties
 */
export function getPageTitle(page: NotionPage): string {
  const titleProp = Object.values(page.properties).find((prop) => prop.type === "title");

  if (titleProp && titleProp.type === "title") {
    return titleProp.title.map((t) => t.plain_text).join("") || "Untitled";
  }

  return "Untitled";
}

/**
 * Whether a Notion API error refers to a linked database view (not retrievable via databases.retrieve).
 */
export function isLinkedDatabaseError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("linked database");
}

/**
 * Fetch a database by ID
 */
export async function fetchDatabase(client: Client, databaseId: string): Promise<NotionDatabase> {
  log.debug(`Fetching database: ${databaseId}`);

  const response = await withRetry(() => client.databases.retrieve({ database_id: databaseId }));

  if (!isFullDatabase(response)) {
    throw new Error(`Database ${databaseId} is not accessible or is a partial response`);
  }

  return response;
}

/**
 * Fetch all pages (entries) in a database
 */
export async function fetchDatabasePages(
  client: Client,
  databaseId: string
): Promise<NotionPage[]> {
  log.debug(`Fetching database pages: ${databaseId}`);

  const results = await collectPaginatedGated(client.databases.query, {
    database_id: databaseId,
  });

  const pages: NotionPage[] = [];
  for (const result of results) {
    if (isFullPage(result)) {
      pages.push(result);
    }
  }

  return pages;
}

/**
 * Get database title
 */
export function getDatabaseTitle(database: NotionDatabase): string {
  if (database.title.length > 0) {
    return database.title.map((t) => t.plain_text).join("") || "Untitled Database";
  }
  return "Untitled Database";
}

/** Simplified property value for frontmatter */
export type PropertyValue = string | number | boolean | string[] | null;

/**
 * Extract page properties as simple key-value pairs for frontmatter
 */
export function getPageProperties(page: NotionPage): Record<string, PropertyValue> {
  const result: Record<string, PropertyValue> = {};

  for (const [key, prop] of Object.entries(page.properties)) {
    // Skip title (already handled separately)
    if (prop.type === "title") continue;

    const value = extractPropertyValue(prop);
    if (value !== null) {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Extract a single property value
 */
function extractPropertyValue(prop: NotionPage["properties"][string]): PropertyValue {
  switch (prop.type) {
    case "rich_text":
      return prop.rich_text.map((t) => t.plain_text).join("") || null;

    case "number":
      return prop.number;

    case "select":
      return prop.select?.name ?? null;

    case "multi_select":
      return prop.multi_select.map((s) => s.name);

    case "status":
      return prop.status?.name ?? null;

    case "date":
      if (!prop.date) return null;
      if (prop.date.end) {
        return `${prop.date.start} → ${prop.date.end}`;
      }
      return prop.date.start;

    case "checkbox":
      return prop.checkbox;

    case "url":
      return prop.url;

    case "email":
      return prop.email;

    case "phone_number":
      return prop.phone_number;

    case "formula":
      if (prop.formula.type === "string") return prop.formula.string;
      if (prop.formula.type === "number") return prop.formula.number;
      if (prop.formula.type === "boolean") return prop.formula.boolean;
      if (prop.formula.type === "date") return prop.formula.date?.start ?? null;
      return null;

    case "relation":
      // Just return count for now (IDs aren't useful in markdown)
      return prop.relation.length > 0 ? `${prop.relation.length} items` : null;

    case "rollup":
      if (prop.rollup.type === "number") return prop.rollup.number;
      if (prop.rollup.type === "date") return prop.rollup.date?.start ?? null;
      if (prop.rollup.type === "array") return `${prop.rollup.array.length} items`;
      return null;

    case "people":
      return prop.people.length > 0
        ? prop.people.map((p) => ("name" in p ? p.name : "Unknown")).join(", ")
        : null;

    case "files":
      return prop.files.length > 0
        ? (prop.files
            .map((f) => {
              if (f.type === "external") return f.external.url;
              if (f.type === "file") return f.file.url;
              return null;
            })
            .filter(Boolean) as string[])
        : null;

    case "created_time":
      return prop.created_time;

    case "created_by":
      return "name" in prop.created_by ? prop.created_by.name : null;

    case "last_edited_time":
      return prop.last_edited_time;

    case "last_edited_by":
      return "name" in prop.last_edited_by ? prop.last_edited_by.name : null;

    case "unique_id":
      return prop.unique_id.prefix
        ? `${prop.unique_id.prefix}-${prop.unique_id.number}`
        : prop.unique_id.number;

    default:
      return null;
  }
}
