import { describe, expect, test } from "bun:test";
import { parseStyleRanges } from "@wired/client";
import {
  formatWiredMarkdown,
  holdBackUnclosed,
  sanitizeWiredText,
  sliceFormatted,
  splitFormatted,
  truncatePlainText,
} from "../src/style-adapter.ts";

describe("style adapter", () => {
  test("formats markdown and computes UTF-8 byte offsets with emoji", () => {
    const formatted = formatWiredMarkdown("hello **hi 👋** and *em*");
    expect(formatted.text).toBe("hello hi 👋 and em");
    expect(formatted.style).toBe("bold:6,7 italic:18,2");
    const parsed = parseStyleRanges(formatted.text, formatted.style);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ kind: "bold", start: 6, length: 7 });
    expect(parsed[1]).toMatchObject({ kind: "italic", start: 18, length: 2 });
  });

  test("formats code, links, blocks, and sanitizes protocol controls", () => {
    const formatted = formatWiredMarkdown("`x` [site](https://example.org)\n> quoted\n- item\n```\ncode\x1c\n```");
    expect(formatted.text).toContain("x site");
    expect(formatted.text).toContain("quoted");
    expect(formatted.text).toContain("item");
    expect(formatted.text).toContain("code");
    expect(formatted.text).not.toContain("x1c");
    expect(formatted.style).toContain("code:");
    expect(formatted.style).toContain("link:");
    expect(formatted.style).toContain("quote:");
    expect(formatted.style).toContain("item:");
    expect(formatted.style).toContain("pre:");
    expect(parseStyleRanges(formatted.text, formatted.style).length).toBeGreaterThan(0);
  });

  test("rejects invalid links and leaves text intact", () => {
    const formatted = formatWiredMarkdown("[bad](ftp://example.org)");
    expect(formatted.style).toBeUndefined();
    expect(formatted.text).toBe("[bad](ftp://example.org)");
  });

  test("holds back unclosed fences and inline markers while streaming", () => {
    expect(holdBackUnclosed("hello **wor")).toBe("hello");
    expect(holdBackUnclosed("before\n```js\ncode")).toBe("before");
    expect(holdBackUnclosed("[label](https://exa")).toBe("");
    const partial = formatWiredMarkdown("hello **wor", { partial: true });
    expect(partial.text).toBe("hello");
    expect(partial.style).toBeUndefined();
  });

  test("sanitizes protocol separators and control characters", () => {
    expect(sanitizeWiredText("a\x1cb\x1dc\x1ed\x04e\r\nf\x00")).toBe("abcde\nf");
  });

  test("slices formatted text from a byte offset", () => {
    const formatted = formatWiredMarkdown("**hi 👋** tail");
    const prefix = "hi 👋";
    const sliced = sliceFormatted(formatted, Buffer.byteLength(prefix, "utf8"));
    expect(sliced.text).toBe(" tail");
    expect(sliced.style).toBeUndefined();
  });

  test("splits formatted text by bytes and lines preserving inline style", () => {
    const formatted = formatWiredMarkdown("**hello**\nworld");
    const chunks = splitFormatted(formatted, 6, 10);
    expect(chunks.map((chunk) => chunk.text)).toEqual(["hello", "world"]);
    expect(chunks[0].style).toBe("bold:0,5");
    expect(chunks[1].style).toBeUndefined();

    const lineChunks = splitFormatted(formatted, 100, 1);
    expect(lineChunks.map((chunk) => chunk.text)).toEqual(["hello", "world"]);

    const longLine = splitFormatted(formatWiredMarkdown("abcdefghij"), 4, 10);
    expect(longLine.map((chunk) => chunk.text)).toEqual(["abcd", "efgh", "ij"]);
  });

  test("truncates plain text with marker within limits", () => {
    const result = truncatePlainText("one two three four", 12, 10, "…");
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(12);
    expect(result.endsWith("…")).toBe(true);
    const lines = truncatePlainText("a\nb\nc\nd", 100, 2, "…");
    expect(lines.split("\n").length).toBeLessThanOrEqual(2);
  });
});
