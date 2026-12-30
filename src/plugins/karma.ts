import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BotPlugin } from "../plugin.ts";

interface KarmaStore {
  scores: Record<string, number>;
}

const TARGET_RE = /^[a-z0-9_.-]{1,64}$/;
const MAX_TOP = 10;

function normalizeTarget(raw: string): string | undefined {
  const target = raw.trim().replace(/^@/, "").toLowerCase();
  return TARGET_RE.test(target) ? target : undefined;
}

function loadStore(filePath: string): KarmaStore {
  if (!existsSync(filePath)) return { scores: {} };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("scores" in parsed)) return { scores: {} };
    const rawScores = parsed.scores;
    if (!rawScores || typeof rawScores !== "object" || Array.isArray(rawScores)) return { scores: {} };
    const scores: Record<string, number> = {};
    for (const [name, value] of Object.entries(rawScores)) {
      const target = normalizeTarget(name);
      if (target && typeof value === "number" && Number.isFinite(value)) scores[target] = Math.trunc(value);
    }
    return { scores };
  } catch {
    return { scores: {} };
  }
}

function saveStore(filePath: string, store: KarmaStore): void {
  const temp = `${filePath}.tmp`;
  writeFileSync(temp, JSON.stringify(store, null, 2));
  renameSync(temp, filePath);
}

const karmaPlugin: BotPlugin = {
  name: "karma",
  version: "1.0.0",
  description: "Tracks user karma with name++/name-- and !karma lookups.",
  setup(context) {
    const filePath = path.join(context.dataDir, "karma.json");
    const store = loadStore(filePath);

    context.on("message", async (event) => {
      if (event.isEdit || event.source === "news") return false;
      const match = /^@?([A-Za-z0-9_.-]{1,64})\s*(\+\+|--)$/.exec(event.text.trim());
      if (!match) return false;
      const target = normalizeTarget(match[1] ?? "");
      if (!target) return false;
      const senderLogin = event.sender.login?.toLowerCase();
      const senderNick = event.sender.nick.toLowerCase();
      if (senderLogin === target || senderNick === target) {
        await context.actions.reply(event, "You cannot change your own karma.");
        return true;
      }
      const delta = match[2] === "++" ? 1 : -1;
      store.scores[target] = (store.scores[target] ?? 0) + delta;
      saveStore(filePath, store);
      await context.actions.reply(event, `${target}: ${store.scores[target]}`);
      return true;
    });

    context.command(
      "karma",
      async ({ args }, event) => {
        const words = args.trim().split(/\s+/).filter((word) => word.length > 0);
        if (words[0]?.toLowerCase() === "reset") {
          if (!context.isAdmin(event.sender)) {
            await context.actions.reply(event, "You do not have permission to reset karma.");
            return;
          }
          const target = normalizeTarget(words[1] ?? "");
          if (!target) {
            await context.actions.reply(event, "Usage: !karma reset <name>");
            return;
          }
          if (store.scores[target] === undefined) {
            await context.actions.reply(event, `No karma recorded for ${target}.`);
            return;
          }
          delete store.scores[target];
          saveStore(filePath, store);
          await context.actions.reply(event, `Karma reset for ${target}.`);
          return;
        }
        if (words.length === 0 || words[0]?.toLowerCase() === "top") {
          const entries = Object.entries(store.scores)
            .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
            .slice(0, MAX_TOP);
          if (entries.length === 0) {
            await context.actions.reply(event, "No karma yet. Use name++ or name--.");
            return;
          }
          const lines = ["Karma:", ...entries.map(([name, score], index) => `${index + 1}. ${name}: ${score}`)];
          await context.actions.reply(event, lines.join("\n"));
          return;
        }
        const target = normalizeTarget(words[0] ?? "");
        if (!target) {
          await context.actions.reply(event, "Usage: !karma [top] | !karma <name> | !karma reset <name>");
          return;
        }
        await context.actions.reply(event, `${target}: ${store.scores[target] ?? 0}`);
      },
      { description: "Show karma for a name, top list, or (admin) reset a name." },
    );
  },
};

export default karmaPlugin;
