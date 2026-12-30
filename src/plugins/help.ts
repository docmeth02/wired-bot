import type { BotPlugin } from "../plugin.ts";

const helpPlugin: BotPlugin = {
  name: "help",
  version: "1.0.0",
  description: "List plugin commands or show help for one command or plugin.",
  setup(context) {
    context.command(
      "help",
      async ({ args }, event) => {
        const query = args.trim().replace(/^[!/]/, "").split(/\s+/)[0]?.toLowerCase() ?? "";
        const commands = context.listCommands();
        const prefix = context.commandPrefix;
        if (query.length > 0) {
          const command = commands.find((item) => item.name === query);
          if (command) {
            const lines = [
              `${prefix}${command.name}${command.adminOnly ? " (admin only)" : ""}`,
              command.description ?? "No description.",
              `Plugin: ${command.plugin}`,
            ];
            await context.actions.reply(event, lines.join("\n"));
            return;
          }
          const plugin = context.listPlugins().find((item) => item.name === query);
          if (plugin) {
            const pluginCommands = plugin.commands;
            const lines = [
              `${plugin.name}${plugin.version !== undefined ? ` ${plugin.version}` : ""} — ${plugin.description ?? "No description."}`,
              pluginCommands.length > 0
                ? `Commands: ${pluginCommands.map((item) => `${prefix}${item.name}`).join(", ")}`
                : "No commands registered.",
            ];
            await context.actions.reply(event, lines.join("\n"));
            return;
          }
          await context.actions.reply(event, `Unknown command or plugin: ${query}. Use ${prefix}help.`);
          return;
        }
        if (commands.length === 0) {
          await context.actions.reply(event, "No plugin commands are loaded.");
          return;
        }
        const lines = ["Plugin commands:"];
        for (const command of commands.slice(0, 40)) {
          lines.push(
            `- ${prefix}${command.name}${command.adminOnly ? " (admin)" : ""}${command.description ? ` — ${command.description}` : ""}`,
          );
        }
        if (commands.length > 40) lines.push(`… and ${commands.length - 40} more; use ${prefix}help <command>.`);
        const pluginNames = context.listPlugins().map((plugin) => plugin.name);
        lines.push(`Loaded plugins: ${pluginNames.join(", ")}`);
        await context.actions.reply(event, lines.join("\n"));
      },
      { description: "List plugin commands or show help for one command or plugin." },
    );
  },
};

export default helpPlugin;
