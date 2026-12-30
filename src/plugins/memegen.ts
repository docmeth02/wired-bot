import type { BotPlugin } from "../plugin.ts";

const MEME_HOST = "api.memegen.link";
const MAX_MEME_BYTES = 8 * 1024 * 1024;
const MAX_MEME_TEXT_LENGTH = 200;
const FETCH_TIMEOUT_MS = 8_000;

export function buildMemeUrl(template: string, top: string, bottom: string): string {
  const normalized = template.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(normalized)) {
    throw new Error("Template must contain only letters, digits, underscores, or hyphens");
  }
  const encode = (value: string): string => encodeURIComponent(value.trim()).replace(/%20/g, "_");
  return `https://${MEME_HOST}/images/${encodeURIComponent(normalized)}/${encode(top)}/${encode(bottom)}.png`;
}

export function detectImageExtension(data: Buffer): string | undefined {
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpg";
  if (data.length >= 6) {
    const header = data.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "gif";
  }
  if (data.length >= 12) {
    const riff = data.subarray(0, 4).toString("ascii");
    const webp = data.subarray(8, 12).toString("ascii");
    if (riff === "RIFF" && webp === "WEBP") return "webp";
  }
  return undefined;
}

async function downloadMeme(url: string): Promise<{ data: Buffer; extension: string }> {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "image/png,image/jpeg,image/gif,image/webp" },
    });
  } catch (error) {
    throw new Error(`request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`meme service returned HTTP ${response.status}`);
  }
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType && !contentType.startsWith("image/")) {
    await response.body?.cancel().catch(() => {});
    throw new Error("meme service returned a non-image response");
  }
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > MAX_MEME_BYTES) {
      throw new Error(`image exceeds ${MAX_MEME_BYTES / 1024 / 1024} MB limit`);
    }
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("meme response has no body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_MEME_BYTES) {
      await reader.cancel();
      throw new Error(`image exceeds ${MAX_MEME_BYTES / 1024 / 1024} MB limit`);
    }
    chunks.push(value);
  }
  const data = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  const extension = detectImageExtension(data);
  if (!extension) throw new Error("meme service returned an unsupported image format");
  return { data, extension };
}

const memegenPlugin: BotPlugin = {
  name: "memegen",
  version: "1.0.0",
  description: "Generates meme images through memegen.link and posts them as Wired pictures.",
  setup(context) {
    context.command(
      "meme",
      async ({ args }, event) => {
        const trimmed = args.trim();
        if (!trimmed || trimmed.toLowerCase() === "help") {
          await context.actions.reply(event, "Usage: !meme <template> <top text>;<bottom text>");
          return;
        }
        const space = trimmed.search(/\s/);
        if (space <= 0) {
          await context.actions.reply(event, "Usage: !meme <template> <top text>;<bottom text>");
          return;
        }
        const template = trimmed.slice(0, space);
        const rest = trimmed.slice(space + 1);
        const semicolon = rest.indexOf(";");
        if (semicolon < 0) {
          await context.actions.reply(event, "Usage: !meme <template> <top text>;<bottom text>");
          return;
        }
        const top = rest.slice(0, semicolon).trim();
        const bottom = rest.slice(semicolon + 1).trim();
        if (!top || !bottom) {
          await context.actions.reply(event, "Usage: !meme <template> <top text>;<bottom text>");
          return;
        }
        if (top.length > MAX_MEME_TEXT_LENGTH || bottom.length > MAX_MEME_TEXT_LENGTH) {
          await context.actions.reply(event, `Meme text is limited to ${MAX_MEME_TEXT_LENGTH} characters per line.`);
          return;
        }
        let url: string;
        try {
          url = buildMemeUrl(template, top, bottom);
        } catch (error) {
          await context.actions.reply(event, `Invalid meme request: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (context.mode === "dry-run") {
          context.logger.info("dry-run would fetch meme", { url });
          await context.actions.reply(event, `Dry-run: would post a meme using template "${template}".`);
          return;
        }
        let meme: { data: Buffer; extension: string };
        try {
          meme = await downloadMeme(url);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          context.logger.warn("meme fetch failed", { template, error: message });
          await context.actions.reply(event, `Could not fetch meme: ${message}`);
          return;
        }
        try {
          await context.actions.reply(event, "", {
            pictures: [{ name: `${template.toLowerCase()}.${meme.extension}`, data: meme.data }],
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          context.logger.warn("meme post failed", { template, error: message });
          try {
            await context.actions.reply(event, `Could not post meme: ${message}`);
          } catch {
            // The failure notice itself can fail when writes are disabled or the target is unavailable.
          }
        }
      },
      { description: "Create a meme image with memegen.link: !meme <template> <top>;<bottom>." },
    );
  },
};

export default memegenPlugin;
