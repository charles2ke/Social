import { describe, expect, it } from "vitest";
import { parseImport } from "../src/bulk-import.js";

describe("bulk import effective text", () => {
  const header = "text,platforms,scheduled_for,media_urls,text_linkedin";
  const scheduledFor = "2099-01-01T10:00:00Z";

  it("accepts an override-only post for the selected platform", () => {
    const result = parseImport(`${header}\n,linkedin,${scheduledFor},,LinkedIn text`);
    expect(result.errors).toEqual([]);
    expect(result.posts).toMatchObject([{ text: "", platforms: ["linkedin"], platformOverrides: { linkedin: { text: "LinkedIn text" } } }]);
  });

  it("rejects a selected platform with neither effective text nor media", () => {
    const result = parseImport(`${header}\n,linkedin|facebook,${scheduledFor},,LinkedIn text`);
    expect(result.posts).toEqual([]);
    expect(result.errors).toEqual([{ row: 2, column: "text", message: "facebook: Text or media is required" }]);
  });

  it("permits a selected platform with media and no effective text", () => {
    const result = parseImport(`${header}\n,linkedin,${scheduledFor},https://cdn.example/a.png,`);
    expect(result.errors).toEqual([]);
    expect(result.posts).toHaveLength(1);
  });
});
