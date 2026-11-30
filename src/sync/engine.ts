/**
 * Sync engine - orchestrates the sync process
 */

import { access, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../utils/logger.ts";
import type { EffectiveSelectors } from "../config/load.ts";
import { createNotionClient } from "../notion/client.ts";
import {
  buildTree,
  fetchAllBlocks,
  countPages,
  flattenTree,
  type CachedPageState,
} from "../notion/tree.ts";
import { writePageTree } from "../markdown/writer.ts";
import {
  INDEX_DIR,
  createEmptyIndex,
  loadIndex,
  writeIndex,
  type SyncIndex,
  type PageState,
} from "./index.ts";

export interface SyncOptions {
  outputDir: string;
  notionToken: string;
  dryRun: boolean;
  /** Auto-create index when missing (config-driven multi-source sync). */
  rootPageId?: string;
  /** Per-source include/exclude selectors for build-time pruning. */
  selectors?: EffectiveSelectors;
  maxDepth?: number;
  /** When true, root children land directly under outputDir (no root title slug). */
  flattenRoot?: boolean;
}

/**
 * Ensure a per-source sync index exists, creating one when absent.
 */
export async function ensureSyncIndex(outputDir: string, rootPageId: string): Promise<SyncIndex> {
  const existing = await loadIndex(outputDir);
  if (existing) {
    if (existing.rootPageId !== rootPageId) {
      throw new Error(
        `Index rootPageId mismatch in ${outputDir}: index has ${existing.rootPageId}, config expects ${rootPageId}`
      );
    }
    return existing;
  }

  await mkdir(outputDir, { recursive: true });
  await mkdir(join(outputDir, INDEX_DIR), { recursive: true });

  const index = createEmptyIndex(rootPageId);
  await writeIndex(outputDir, index);
  log.info(`Created sync index for root page ${rootPageId} in ${outputDir}`);

  return index;
}

/**
 * Load or create the sync index for a pull run.
 */
async function resolveSyncIndex(outputDir: string, rootPageId?: string): Promise<SyncIndex | null> {
  const index = await loadIndex(outputDir);
  if (index) {
    if (rootPageId !== undefined && index.rootPageId !== rootPageId) {
      throw new Error(
        `Index rootPageId mismatch in ${outputDir}: index has ${index.rootPageId}, config expects ${rootPageId}`
      );
    }
    return index;
  }

  if (rootPageId === undefined) {
    return null;
  }

  return ensureSyncIndex(outputDir, rootPageId);
}

/**
 * Pull Notion pages under a single root into one output directory.
 */
export async function sync(options: SyncOptions): Promise<void> {
  log.info(`Starting sync to ${options.outputDir}`);

  if (options.dryRun) {
    log.info("Dry run mode - no changes will be made");
  }

  // 1. Load sync index
  const index = await resolveSyncIndex(options.outputDir, options.rootPageId);
  if (!index) {
    log.error("No sync configuration found. Run 'notion-rsync init <page-id>' first.");
    return;
  }

  log.info(`Syncing from root page: ${index.rootPageId}`);

  // 2. Create Notion client
  const client = createNotionClient({ token: options.notionToken });

  // 3. Build page tree
  log.info("Building page tree...");
  const treeOptions = options.selectors !== undefined ? { selectors: options.selectors } : {};
  const tree = await buildTree(client, index.rootPageId, options.maxDepth ?? 10, treeOptions);
  const pageCount = countPages(tree);
  log.info(`Found ${pageCount} pages`);

  // 4. Build incremental-skip cache from prior index entries that are still valid
  const flattenRoot = options.flattenRoot === true;
  const includeTranscript = options.selectors?.includeTranscript ?? false;
  const cache = await buildIncrementalCache(
    options.outputDir,
    index,
    flattenRoot,
    includeTranscript
  );
  log.debug(`Loaded ${cache.size} reusable incremental cache entries from prior index`);

  // 5. Fetch all blocks
  log.info("Fetching page content...");
  const treeWithBlocks = await fetchAllBlocks(client, tree, cache);

  // 6. Convert to markdown and write files
  log.info("Writing markdown files...");
  const results = await writePageTree(treeWithBlocks, {
    outputDir: options.outputDir,
    dryRun: options.dryRun,
    ...(flattenRoot ? { flattenRoot: true } : {}),
  });

  log.info(`Processed ${results.size} pages`);

  if (options.dryRun) {
    log.info("Dry run complete - no files written");
    return;
  }

  // 7. Update index with new page states
  const nodesById = new Map(flattenTree(treeWithBlocks).map((node) => [node.id, node]));
  const pages: Record<string, PageState> = {};
  for (const [pageId, result] of results) {
    const node = nodesById.get(pageId);
    pages[pageId] = {
      path: result.path,
      title: result.title,
      lastEdited: new Date().toISOString(),
      notionLastEdited: node?.lastEditedTime,
      ...(includeTranscript ? { includeTranscript: true } : {}),
    };
  }

  const updatedIndex: SyncIndex = {
    ...index,
    lastSync: new Date().toISOString(),
    flattenRoot,
    pages,
  };
  await writeIndex(options.outputDir, updatedIndex);

  // 8. Remove stale files (pages deleted in Notion, or moved to a new path)
  const stalePageIds = findStalePages(index.pages, pages);
  if (stalePageIds.length > 0) {
    log.info(`Removing ${stalePageIds.length} stale files...`);
    await removeStaleFiles(options.outputDir, index.pages, stalePageIds, options.dryRun);
  }

  log.info("Sync complete!");
}

/**
 * Build the incremental-skip cache from the prior sync index. An entry is only
 * reusable when its file is still on disk, it was rendered with the current
 * includeTranscript setting, and the output layout (flattenRoot) is unchanged.
 * Anything else is refetched and rewritten.
 */
async function buildIncrementalCache(
  outputDir: string,
  index: SyncIndex,
  flattenRoot: boolean,
  includeTranscript: boolean
): Promise<Map<string, CachedPageState>> {
  const cache = new Map<string, CachedPageState>();
  if ((index.flattenRoot ?? false) !== flattenRoot) {
    return cache;
  }

  for (const [pageId, state] of Object.entries(index.pages)) {
    if (state.notionLastEdited === undefined) continue;
    if ((state.includeTranscript ?? false) !== includeTranscript) continue;
    if (!(await fileExists(join(outputDir, state.path)))) continue;
    cache.set(pageId, { lastEdited: state.notionLastEdited, title: state.title });
  }
  return cache;
}

/**
 * Return true when a file exists at `filePath`.
 */
async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find page IDs whose old file is no longer wanted: the page is gone from the
 * new results, or it now lives at a different path that no other page claims.
 */
function findStalePages(
  oldPages: Record<string, PageState>,
  newPages: Record<string, PageState>
): string[] {
  const newPaths = new Set(Object.values(newPages).map((state) => state.path));
  return Object.entries(oldPages)
    .filter(([pageId, state]) => {
      const current = newPages[pageId];
      if (!current) return true;
      return current.path !== state.path && !newPaths.has(state.path);
    })
    .map(([pageId]) => pageId);
}

/**
 * Remove files for pages that no longer exist in Notion
 */
async function removeStaleFiles(
  outputDir: string,
  oldPages: Record<string, PageState>,
  stalePageIds: string[],
  dryRun?: boolean
): Promise<void> {
  for (const pageId of stalePageIds) {
    const pageState = oldPages[pageId];
    if (!pageState) continue;

    const filePath = join(outputDir, pageState.path);

    if (dryRun) {
      log.info(`[dry-run] Would remove: ${filePath}`);
    } else {
      try {
        await unlink(filePath);
        log.info(`Removed: ${filePath}`);
      } catch (err) {
        // File might already be gone
        log.debug(`Failed to remove ${filePath}: ${err}`);
      }
    }
  }
}
