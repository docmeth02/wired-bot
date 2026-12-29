import {
  isValidLinkAddress,
  parseStyleRanges,
  validateOutgoingStyle,
  type StyleKind,
  type StyleRange,
} from "@wired/client";

export interface FormattedText {
  text: string;
  style?: string;
  ranges: StyleRange[];
}

interface OutputLine {
  text: string;
  renderedText: string;
  block?: { kind: StyleKind; depth?: number };
  inline: boolean;
  inlineRanges: StyleRange[];
}

const MAX_STYLE_BYTES = 16384;

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function sanitizeWiredText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

function findUnclosedInline(line: string): number | undefined {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      if (end === -1) return i;
      i = end + 1;
      continue;
    }
    if (line.startsWith("**", i)) {
      const end = line.indexOf("**", i + 2);
      if (end === -1) return i;
      i = end + 2;
      continue;
    }
    if (line.startsWith("~~", i)) {
      const end = line.indexOf("~~", i + 2);
      if (end === -1) return i;
      i = end + 2;
      continue;
    }
    if (ch === "*" || ch === "_") {
      let end = i + 1;
      while (end < line.length) {
        if (line[end] === ch) break;
        end++;
      }
      if (end >= line.length) return i;
      i = end + 1;
      continue;
    }
    if (ch === "[") {
      const labelEnd = line.indexOf("](", i + 1);
      if (labelEnd === -1) return i;
      const urlEnd = line.indexOf(")", labelEnd + 2);
      if (urlEnd === -1) return i;
      i = urlEnd + 1;
      continue;
    }
    i++;
  }
  return undefined;
}

/** For partial streaming text, hold back an unclosed code fence or trailing unclosed inline marker. */
export function holdBackUnclosed(markdown: string): string {
  const lines = markdown.split("\n");
  let offset = 0;
  let openFenceOffset: number | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      if (openFenceOffset === undefined) openFenceOffset = offset;
      else openFenceOffset = undefined;
    }
    offset += line.length + 1;
  }
  if (openFenceOffset !== undefined) {
    return markdown.slice(0, openFenceOffset).replace(/\n$/, "");
  }
  const lastNewline = markdown.lastIndexOf("\n");
  const lastLineStart = lastNewline + 1;
  const lastLine = markdown.slice(lastLineStart);
  const unclosed = findUnclosedInline(lastLine);
  if (unclosed !== undefined) {
    return markdown.slice(0, lastLineStart + unclosed).replace(/\s+$/, "");
  }
  return markdown;
}

function serializeRanges(ranges: StyleRange[]): string {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.length - b.length || a.kind.localeCompare(b.kind));
  return sorted
    .map((range) => {
      const base = `${range.kind}:${range.start},${range.length}`;
      if (range.argument !== undefined) return `${base}:${range.argument}`;
      if (range.depth !== undefined && range.depth !== 1) return `${base}:${range.depth}`;
      return base;
    })
    .join(" ");
}

function finalizeStyle(text: string, ranges: StyleRange[]): { style?: string; ranges: StyleRange[] } {
  if (ranges.length === 0 || text.length === 0) return { ranges: [] };
  const raw = serializeRanges(ranges);
  const parsed = parseStyleRanges(text, raw);
  if (parsed.length === 0) return { ranges: [] };
  const canonical = serializeRanges(parsed);
  if (byteLength(canonical) > MAX_STYLE_BYTES) return { ranges: [] };
  try {
    validateOutgoingStyle(text, canonical);
  } catch {
    return { ranges: [] };
  }
  return { style: canonical, ranges: parsed };
}

interface InlineResult {
  text: string;
  ranges: StyleRange[];
}

function parseInline(input: string, depth = 0): InlineResult {
  if (depth > 3) return { text: input, ranges: [] };
  let out = "";
  const ranges: StyleRange[] = [];
  const appendWrapped = (kind: StyleKind, innerInput: string, argument?: string): void => {
    const inner = parseInline(innerInput, depth + 1);
    const start = byteLength(out);
    out += inner.text;
    const length = byteLength(inner.text);
    if (length > 0) {
      ranges.push({ kind, start, length, ...(argument !== undefined ? { argument } : {}) });
      for (const range of inner.ranges) {
        ranges.push({ ...range, start: range.start + start });
      }
    }
  };
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end > i + 1) {
        const content = input.slice(i + 1, end);
        const start = byteLength(out);
        out += content;
        ranges.push({ kind: "code", start, length: byteLength(content) });
        i = end + 1;
        continue;
      }
    }
    if (input.startsWith("**", i)) {
      const end = input.indexOf("**", i + 2);
      if (end > i + 2) {
        appendWrapped("bold", input.slice(i + 2, end));
        i = end + 2;
        continue;
      }
    }
    if (input.startsWith("~~", i)) {
      const end = input.indexOf("~~", i + 2);
      if (end > i + 2) {
        appendWrapped("strike", input.slice(i + 2, end));
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" || ch === "_") {
      const next = input[i + 1];
      const prev = i > 0 ? input[i - 1] : "";
      const opens = next !== undefined && !/\s/.test(next) && next !== ch && !(ch === "_" && /\w/.test(prev));
      if (opens) {
        let end = i + 2;
        while (end < input.length) {
          if (input[end] === ch && input[end - 1] !== ch && !/\s/.test(input[end - 1] ?? "")) break;
          end++;
        }
        if (end < input.length && input[end] === ch && end > i + 1) {
          appendWrapped("italic", input.slice(i + 1, end));
          i = end + 1;
          continue;
        }
      }
    }
    if (ch === "[") {
      const closeBracket = input.indexOf("](", i + 1);
      if (closeBracket !== -1) {
        const closeParen = input.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket);
          const url = input.slice(closeBracket + 2, closeParen);
          if (label.length > 0 && isValidLinkAddress(url)) {
            appendWrapped("link", label, url);
            i = closeParen + 1;
            continue;
          }
        }
      }
    }
    out += ch;
    i++;
  }
  return { text: out, ranges };
}



export interface FormatOptions {
  partial?: boolean;
}

export function formatWiredMarkdown(markdown: string, options: FormatOptions = {}): FormattedText {
  const normalized = sanitizeWiredText(markdown);
  const source = options.partial ? holdBackUnclosed(normalized) : normalized;
  const inputLines = source.split("\n");
  const outputLines: OutputLine[] = [];

  const addLine = (text: string, block?: { kind: StyleKind; depth?: number }, inline = true): void => {
    const line: OutputLine = {
      text,
      renderedText: text,
      ...(block ? { block } : {}),
      inline,
      inlineRanges: [],
    };
    if (inline) {
      const parsed = parseInline(text);
      line.renderedText = parsed.text;
      line.inlineRanges = parsed.ranges;
    }
    outputLines.push(line);
  };

  for (let i = 0; i < inputLines.length; i++) {
    const line = inputLines[i];
    if (/^\s*```/.test(line)) {
      // Opening fence; collect code lines until a closing fence.
      const codeLines: string[] = [];
      i++;
      while (i < inputLines.length && !/^\s*```\s*$/.test(inputLines[i])) {
        codeLines.push(inputLines[i]);
        i++;
      }
      if (codeLines.length === 0) {
        codeLines.push("");
      }
      for (const codeLine of codeLines) {
        addLine(codeLine, { kind: "pre" }, false);
      }
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      addLine(quote[1], { kind: "quote" });
      continue;
    }
    const item = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (item) {
      const indent = item[1].length;
      const depth = indent >= 4 ? 2 : 1;
      addLine(item[2], { kind: "item", depth });
      continue;
    }
    const numbered = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      const indent = numbered[1].length;
      const depth = indent >= 4 ? 2 : 1;
      addLine(numbered[2], { kind: "number", depth });
      continue;
    }
    addLine(line, undefined, true);
  }

  const text = outputLines.map((line) => line.renderedText).join("\n");
  const lineStartBytes: number[] = [];
  let offset = 0;
  for (const line of outputLines) {
    lineStartBytes.push(offset);
    offset += byteLength(line.renderedText) + 1;
  }

  const ranges: StyleRange[] = [];
  // Inline ranges.
  for (let index = 0; index < outputLines.length; index++) {
    const line = outputLines[index];
    for (const range of line.inlineRanges) {
      ranges.push({ ...range, start: lineStartBytes[index] + range.start });
    }
  }
  // Block ranges, contiguous per block kind.
  let groupStart = 0;
  while (groupStart < outputLines.length) {
    const block = outputLines[groupStart].block;
    if (!block) {
      groupStart++;
      continue;
    }
    let groupEnd = groupStart;
    while (
      groupEnd + 1 < outputLines.length &&
      outputLines[groupEnd + 1].block?.kind === block.kind &&
      (outputLines[groupEnd + 1].block?.depth ?? 1) === (block.depth ?? 1)
    ) {
      groupEnd++;
    }
    const start = lineStartBytes[groupStart];
    const end = lineStartBytes[groupEnd] + byteLength(outputLines[groupEnd].renderedText);
    if (end > start) {
      ranges.push({
        kind: block.kind,
        start,
        length: end - start,
        ...(block.kind === "item" || block.kind === "number" ? { depth: block.depth ?? 1 } : {}),
      });
    }
    groupStart = groupEnd + 1;
  }

  const finalized = finalizeStyle(text, ranges);
  return {
    text,
    ...(finalized.style !== undefined ? { style: finalized.style } : {}),
    ranges: finalized.ranges,
  };
}

export function plainTextFromMarkdown(markdown: string): string {
  return formatWiredMarkdown(markdown).text;
}

interface LineInfo {
  charStart: number;
  charEnd: number;
  byteStart: number;
  byteEnd: number;
}

function computeLines(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let charStart = 0;
  let byteStart = 0;
  for (;;) {
    const newline = text.indexOf("\n", charStart);
    const charEnd = newline === -1 ? text.length : newline;
    const lineText = text.slice(charStart, charEnd);
    const byteEnd = byteStart + byteLength(lineText);
    lines.push({ charStart, charEnd, byteStart, byteEnd });
    if (newline === -1) break;
    charStart = newline + 1;
    byteStart = byteEnd + 1;
  }
  return lines;
}



export function splitFormatted(formatted: FormattedText, maxBytes: number, maxLines?: number): FormattedText[] {
  if (!formatted.text) return [];
  const byteLimit = Math.max(1, Math.floor(maxBytes));
  const lineLimit = maxLines !== undefined && Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : Infinity;
  const text = formatted.text;
  const lines = computeLines(text);

  interface ChunkRange {
    charStart: number;
    charEnd: number;
    byteStart: number;
    byteEnd: number;
    lines: number;
  }
  const ranges: ChunkRange[] = [];
  let current:
    | { charStart: number; charEnd: number; byteStart: number; byteEnd: number; lines: number }
    | undefined;

  const flush = (): void => {
    if (current) {
      ranges.push(current);
      current = undefined;
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const lineBytes = line.byteEnd - line.byteStart;
    if (lineBytes > byteLimit) {
      flush();
      // Split one long line on UTF-8 codepoint boundaries.
      const lineText = text.slice(line.charStart, line.charEnd);
      let pieceStartChar = line.charStart;
      let pieceStartByte = line.byteStart;
      let pieceBytes = 0;
      let pieceChars = "";
      const emit = (): void => {
        if (!pieceChars) return;
        ranges.push({
          charStart: pieceStartChar,
          charEnd: pieceStartChar + pieceChars.length,
          byteStart: pieceStartByte,
          byteEnd: pieceStartByte + pieceBytes,
          lines: 1,
        });
      };
      for (const codepoint of lineText) {
        const cpBytes = byteLength(codepoint);
        if (pieceChars && pieceBytes + cpBytes > byteLimit) {
          emit();
          pieceStartChar += pieceChars.length;
          pieceStartByte += pieceBytes;
          pieceChars = "";
          pieceBytes = 0;
        }
        pieceChars += codepoint;
        pieceBytes += cpBytes;
      }
      emit();
      continue;
    }

    if (!current) {
      current = {
        charStart: line.charStart,
        charEnd: line.charEnd,
        byteStart: line.byteStart,
        byteEnd: line.byteEnd,
        lines: 1,
      };
      if (lineLimit <= 1) flush();
      continue;
    }

    const candidateBytes = line.byteEnd - current.byteStart;
    const candidateLines = current.lines + 1;
    if (candidateBytes > byteLimit || candidateLines > lineLimit) {
      flush();
      current = {
        charStart: line.charStart,
        charEnd: line.charEnd,
        byteStart: line.byteStart,
        byteEnd: line.byteEnd,
        lines: 1,
      };
      if (lineLimit <= 1) flush();
    } else {
      current.charEnd = line.charEnd;
      current.byteEnd = line.byteEnd;
      current.lines = candidateLines;
    }
  }
  flush();

  return ranges.map((chunk) => {
    const chunkText = text.slice(chunk.charStart, chunk.charEnd);
    const chunkStart = chunk.byteStart;
    const chunkEnd = chunk.byteEnd;
    const sliced: StyleRange[] = [];
    for (const range of formatted.ranges) {
      const rangeStart = range.start;
      const rangeEnd = range.start + range.length;
      if (rangeEnd <= chunkStart || rangeStart >= chunkEnd) continue;
      const start = Math.max(rangeStart, chunkStart) - chunkStart;
      const end = Math.min(rangeEnd, chunkEnd) - chunkStart;
      if (end <= start) continue;
      const length = end - start;
      sliced.push({
        kind: range.kind,
        start,
        length,
        ...(range.argument !== undefined ? { argument: range.argument } : {}),
        ...(range.depth !== undefined ? { depth: range.depth } : {}),
      });
    }
    const finalized = finalizeStyle(chunkText, sliced);
    return {
      text: chunkText,
      ...(finalized.style !== undefined ? { style: finalized.style } : {}),
      ranges: finalized.ranges,
    };
  });
}

export function sliceFormatted(formatted: FormattedText, startByte: number): FormattedText {
  const totalBytes = byteLength(formatted.text);
  if (startByte <= 0) return formatted;
  if (startByte >= totalBytes) return { text: "", ranges: [] };
  let consumedBytes = 0;
  let charIndex = 0;
  for (const codepoint of formatted.text) {
    const cpBytes = byteLength(codepoint);
    if (consumedBytes + cpBytes > startByte) break;
    consumedBytes += cpBytes;
    charIndex += codepoint.length;
  }
  const actualStart = consumedBytes;
  const text = formatted.text.slice(charIndex);
  const ranges: StyleRange[] = [];
  for (const range of formatted.ranges) {
    const rangeStart = range.start;
    const rangeEnd = range.start + range.length;
    if (rangeEnd <= actualStart) continue;
    const start = Math.max(rangeStart, actualStart) - actualStart;
    const end = Math.min(rangeEnd, totalBytes) - actualStart;
    if (end <= start) continue;
    ranges.push({
      kind: range.kind,
      start,
      length: end - start,
      ...(range.argument !== undefined ? { argument: range.argument } : {}),
      ...(range.depth !== undefined ? { depth: range.depth } : {}),
    });
  }
  const finalized = finalizeStyle(text, ranges);
  return {
    text,
    ...(finalized.style !== undefined ? { style: finalized.style } : {}),
    ranges: finalized.ranges,
  };
}

export function truncatePlainText(text: string, maxBytes: number, maxLines?: number, marker = "\n… [truncated]"): string {
  const fits = (value: string): boolean =>
    byteLength(value) <= maxBytes && (maxLines === undefined || value.split("\n").length <= maxLines);
  if (fits(text)) return text;
  const prefix = (limitBytes: number, limitLines: number | undefined): string => {
    let out = "";
    let bytes = 0;
    let lines = 1;
    for (const codepoint of text) {
      const cpBytes = byteLength(codepoint);
      if (bytes + cpBytes > limitBytes) break;
      if (codepoint === "\n") {
        if (limitLines !== undefined && lines + 1 > limitLines) break;
        lines++;
      }
      out += codepoint;
      bytes += cpBytes;
    }
    return out;
  };
  const candidate = prefix(Math.max(0, maxBytes - byteLength(marker)), maxLines === undefined ? undefined : Math.max(1, maxLines - 1)) + marker;
  if (fits(candidate)) return candidate;
  return prefix(maxBytes, maxLines);
}
