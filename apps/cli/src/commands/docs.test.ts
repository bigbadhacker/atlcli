/**
 * Regression tests for docs command behavior.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("docs pull command", () => {
  describe("--comments flag with skipped pages", () => {
    /**
     * Regression test: comments must be fetched even when a page is skipped
     * due to local modifications.
     *
     * Previously, the `continue` in the local-modifications check would skip
     * the entire page including the comments step, so `docs pull --comments`
     * would silently save no files for any already-synced page with local edits.
     *
     * The fix adds a comments fetch block before the `continue` so that
     * comments are saved regardless of page content skip status.
     */
    test("comments are fetched for pages skipped due to local modifications", () => {
      const docsPath = join(import.meta.dir, "docs.ts");
      const source = readFileSync(docsPath, "utf-8");

      // Find the local-modifications skip block
      const skipBlock = source.match(
        /localHash !== existingState\.baseHash[\s\S]*?continue;[\s\S]*?^\s*\}/m
      );
      expect(skipBlock).not.toBeNull();

      const block = skipBlock![0];

      // The comments fetch must appear inside the skip block, before continue
      const commentsFetchPos = block.indexOf("getAllComments");
      const continuePos = block.lastIndexOf("continue;");

      expect(commentsFetchPos).toBeGreaterThan(-1);
      expect(commentsFetchPos).toBeLessThan(continuePos);
    });

    test("comments fetch in skip block is guarded by pullComments flag", () => {
      const docsPath = join(import.meta.dir, "docs.ts");
      const source = readFileSync(docsPath, "utf-8");

      const skipBlock = source.match(
        /localHash !== existingState\.baseHash[\s\S]*?continue;[\s\S]*?^\s*\}/m
      );
      expect(skipBlock).not.toBeNull();

      const block = skipBlock![0];

      // The getAllComments call must be inside a pullComments guard
      expect(block).toMatch(/if \(pullComments\)[\s\S]*getAllComments/);
    });
  });
});
