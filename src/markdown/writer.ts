/**
 * Write markdown files to disk
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { PageNode } from "../notion/tree.ts";
import { pageToMarkdown, slugify, uniqueFilename } from "./page.ts";
import { resolveNotionLinks, type LinkMap } from "./links.ts";
import { log } from "../utils/logger.ts";

export interface WriteResult {
  pageId: string;
  path: string;
  title: string;
}

export interface WriterOptions {
  /** Base output directory */
  outputDir: string;
  /** Dry run - don't actually write */
  dryRun?: boolean;
  /** When true, root children write directly under outputDir (no root title slug). */
  flattenRoot?: boolean;
}

interface PageLayout {
  childPathSegments: string[];
  pageDir: string;
  filePath: string;
}

/**
 * Resolve on-disk layout for a page node with children.
 */
function resolvePageWithChildrenLayout(
  page: PageNode,
  dirPath: string,
  pathSegments: string[],
  flattenRoot: boolean,
  isRootNode: boolean
): PageLayout {
  const dirName = slugify(page.title);
  const shouldFlattenRoot = flattenRoot && isRootNode;

  if (shouldFlattenRoot) {
    return {
      childPathSegments: pathSegments,
      pageDir: dirPath,
      filePath: join(dirPath, "index.md"),
    };
  }

  const pageDir = join(dirPath, dirName);
  return {
    childPathSegments: [...pathSegments, dirName],
    pageDir,
    filePath: join(pageDir, "index.md"),
  };
}

/**
 * Write a page tree to markdown files
 * Returns mapping of page IDs to file paths
 */
export async function writePageTree(
  tree: PageNode,
  options: WriterOptions
): Promise<Map<string, WriteResult>> {
  const results = new Map<string, WriteResult>();
  const usedFilenames = new Set<string>();

  // First pass: build link map (page ID -> relative path)
  const linkMap: LinkMap = new Map();
  const flattenRoot = options.flattenRoot ?? false;
  buildLinkMap(tree, options.outputDir, [], usedFilenames, linkMap, flattenRoot, true);

  // Reset for second pass
  usedFilenames.clear();

  // Second pass: write files with resolved links
  await writePageRecursive(
    tree,
    options.outputDir,
    [],
    usedFilenames,
    results,
    linkMap,
    options.dryRun,
    flattenRoot,
    true
  );

  return results;
}

/**
 * Build a map of page IDs to their file paths (first pass)
 */
function buildLinkMap(
  page: PageNode,
  baseDir: string,
  pathSegments: string[],
  usedFilenames: Set<string>,
  linkMap: LinkMap,
  flattenRoot: boolean,
  isRootNode: boolean
): void {
  // Excluded leaf nodes (fully pruned subtrees) are never written and have no path.
  if (page.excluded && page.children.length === 0) {
    return;
  }

  // Excluded node kept only for a buried included descendant: no file of its own,
  // but children still nest under its directory name (mirrors writePageRecursive).
  if (page.excluded) {
    const dirName = slugify(page.title);
    for (const child of page.children) {
      buildLinkMap(
        child,
        baseDir,
        [...pathSegments, dirName],
        usedFilenames,
        linkMap,
        flattenRoot,
        false
      );
    }
    return;
  }

  const dirPath = join(baseDir, ...pathSegments);
  const hasChildren = page.children.length > 0;

  let filePath: string;

  if (hasChildren) {
    const layout = resolvePageWithChildrenLayout(
      page,
      dirPath,
      pathSegments,
      flattenRoot,
      isRootNode
    );
    filePath = layout.filePath;

    for (const child of page.children) {
      buildLinkMap(
        child,
        baseDir,
        layout.childPathSegments,
        usedFilenames,
        linkMap,
        flattenRoot,
        false
      );
    }
  } else {
    const baseFilename = slugify(page.title) + ".md";
    const filename = uniqueFilename(baseFilename, usedFilenames);
    filePath = join(dirPath, filename);
  }

  usedFilenames.add(filePath);

  // Store relative path from baseDir
  const relativePath = filePath.replace(baseDir + "/", "");
  linkMap.set(page.id, relativePath);
  // Also store without dashes (Notion IDs sometimes come both ways)
  linkMap.set(page.id.replace(/-/g, ""), relativePath);
}

async function writePageRecursive(
  page: PageNode,
  baseDir: string,
  pathSegments: string[],
  usedFilenames: Set<string>,
  results: Map<string, WriteResult>,
  linkMap: LinkMap,
  dryRun?: boolean,
  flattenRoot = false,
  isRootNode = false
): Promise<void> {
  // Fully pruned excluded subtree: nothing to write, nothing to recurse into.
  if (page.excluded && page.children.length === 0) {
    return;
  }

  // Excluded node kept only to reach a buried included descendant (Decision #6
  // include-override): skip its own content/index.md, but still write children
  // at the same nesting depth its directory would have occupied.
  if (page.excluded) {
    const dirName = slugify(page.title);
    for (const child of page.children) {
      await writePageRecursive(
        child,
        baseDir,
        [...pathSegments, dirName],
        usedFilenames,
        results,
        linkMap,
        dryRun,
        flattenRoot,
        false
      );
    }
    return;
  }

  // Incremental skip: blocks not re-fetched because last_edited_time unchanged.
  // Leave the existing file on disk but still register a WriteResult for the index.
  if (page.blocks === null && !page.isDatabase) {
    const relativePath = linkMap.get(page.id) ?? linkMap.get(page.id.replace(/-/g, "")) ?? null;
    if (!relativePath) {
      return;
    }

    log.debug(`[incremental] skip write: ${page.title} (${relativePath})`);

    const filePath = join(baseDir, relativePath);
    usedFilenames.add(filePath);

    results.set(page.id, {
      pageId: page.id,
      path: relativePath,
      title: page.title,
    });

    if (page.children.length > 0) {
      const layout = resolvePageWithChildrenLayout(
        page,
        join(baseDir, ...pathSegments),
        pathSegments,
        flattenRoot,
        isRootNode
      );
      for (const child of page.children) {
        await writePageRecursive(
          child,
          baseDir,
          layout.childPathSegments,
          usedFilenames,
          results,
          linkMap,
          dryRun,
          flattenRoot,
          false
        );
      }
    }
    return;
  }

  // Determine directory and filename
  const dirPath = join(baseDir, ...pathSegments);
  const hasChildren = page.children.length > 0;

  let filename: string;
  let filePath: string;

  if (hasChildren) {
    const layout = resolvePageWithChildrenLayout(
      page,
      dirPath,
      pathSegments,
      flattenRoot,
      isRootNode
    );
    filename = "index.md";
    filePath = layout.filePath;

    if (!dryRun) {
      await mkdir(layout.pageDir, { recursive: true });
    }

    for (const child of page.children) {
      await writePageRecursive(
        child,
        baseDir,
        layout.childPathSegments,
        usedFilenames,
        results,
        linkMap,
        dryRun,
        flattenRoot,
        false
      );
    }
  } else {
    // Leaf pages are just .md files
    const baseFilename = slugify(page.title) + ".md";
    filename = uniqueFilename(baseFilename, usedFilenames);
    filePath = join(dirPath, filename);

    // Ensure directory exists
    if (!dryRun) {
      await mkdir(dirPath, { recursive: true });
    }
  }

  usedFilenames.add(filePath);

  // Convert to markdown
  const md = pageToMarkdown(page);

  // Resolve notion:// links to local paths
  const relativePath = filePath.replace(baseDir + "/", "");
  const resolvedContent = resolveNotionLinks(md.content, relativePath, linkMap);

  if (dryRun) {
    log.info(`[dry-run] Would write: ${filePath}`);
  } else {
    await writeFile(filePath, resolvedContent, "utf-8");
    log.info(`Wrote: ${filePath}`);
  }

  // Track result
  results.set(page.id, {
    pageId: page.id,
    path: relativePath,
    title: page.title,
  });
}

/**
 * Write a single page (for incremental updates)
 */
export async function writeSinglePage(
  page: PageNode,
  filePath: string,
  dryRun?: boolean
): Promise<void> {
  const md = pageToMarkdown(page);

  if (dryRun) {
    log.info(`[dry-run] Would write: ${filePath}`);
    return;
  }

  // Ensure directory exists
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, md.content, "utf-8");
  log.info(`Wrote: ${filePath}`);
}
