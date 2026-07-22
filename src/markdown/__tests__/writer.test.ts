/**
 * Tests for markdown writer incremental skip-write behavior.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtemp, rm, access, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PageNode } from "../../notion/tree.ts";
import * as fsPromises from "node:fs/promises";

const { writePageTree } = await import("../writer.ts");

describe("writePageTree incremental skip", () => {
  let outputDir: string;

  beforeEach(async () => {
    outputDir = await mkdtemp(join(tmpdir(), "notion-rsync-writer-"));
  });

  afterEach(async () => {
    await rm(outputDir, { recursive: true, force: true });
  });

  it("registers WriteResult without mkdir/writeFile for skip-cached nodes", async () => {
    const pageId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const existingPath = join(outputDir, "unchanged-page.md");

    await mkdir(outputDir, { recursive: true });
    await writeFile(existingPath, "existing content", "utf-8");

    const mkdirSpy = spyOn(fsPromises, "mkdir").mockImplementation(async () => undefined);
    const writeFileSpy = spyOn(fsPromises, "writeFile").mockImplementation(async () => undefined);

    const tree: PageNode = {
      id: pageId,
      title: "Unchanged Page",
      lastEditedTime: "2026-01-01T00:00:00.000Z",
      children: [],
      blocks: null,
    };

    const results = await writePageTree(tree, { outputDir, dryRun: false });

    expect(results.get(pageId)).toEqual({
      pageId,
      path: "unchanged-page.md",
      title: "Unchanged Page",
    });
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
    await access(existingPath);

    mkdirSpy.mockRestore();
    writeFileSpy.mockRestore();
  });
});

describe("writePageTree flattenRoot", () => {
  let outputDir: string;

  beforeEach(async () => {
    outputDir = await mkdtemp(join(tmpdir(), "notion-rsync-writer-flatten-"));
  });

  afterEach(async () => {
    await rm(outputDir, { recursive: true, force: true });
  });

  it("writes root children directly under outputDir when flattenRoot is true", async () => {
    const rootId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const childId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const tree: PageNode = {
      id: rootId,
      title: "Job Notes",
      lastEditedTime: "2026-01-01T00:00:00.000Z",
      children: [
        {
          id: childId,
          title: "Mesh",
          lastEditedTime: "2026-01-02T00:00:00.000Z",
          children: [
            {
              id: "cccccccccccccccccccccccccccccccc",
              title: "Meeting",
              lastEditedTime: "2026-01-03T00:00:00.000Z",
              children: [],
              blocks: [],
            },
          ],
          blocks: [],
        },
      ],
      blocks: [],
    };

    const results = await writePageTree(tree, { outputDir, flattenRoot: true });

    expect(results.get(rootId)?.path).toBe("index.md");
    expect(results.get(childId)?.path).toBe("mesh/index.md");
    await access(join(outputDir, "index.md"));
    await access(join(outputDir, "mesh/index.md"));
  });
});
