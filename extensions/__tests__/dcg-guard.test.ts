import { describe, expect, it } from "bun:test";
import { isDcgSegmentFailure } from "../dcg-guard.ts";

describe("isDcgSegmentFailure — tells a parse failure from a real deny", () => {
  it("matches both PowerShell misread phrasings dcg emits", () => {
    expect(
      isDcgSegmentFailure(
        "A visible PowerShell alias script has syntax that dcg cannot safely segment"
      )
    ).toBe(true);
    expect(
      isDcgSegmentFailure(
        "A visible PowerShell executable block has syntax that dcg cannot safely segment"
      )
    ).toBe(true);
  });

  it("does not match a real destructive-command deny", () => {
    expect(
      isDcgSegmentFailure(
        "rm -rf on root or home paths is EXTREMELY DANGEROUS. This command will NOT be executed."
      )
    ).toBe(false);
    expect(isDcgSegmentFailure("Merging PRs requires human approval")).toBe(false);
    expect(isDcgSegmentFailure("Blocked by dcg (destructive command).")).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(isDcgSegmentFailure("dcg CANNOT SAFELY SEGMENT this line")).toBe(true);
  });
});
