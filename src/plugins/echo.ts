import type { BotPlugin } from "../plugin.ts";

const echoPlugin: BotPlugin = {
  name: "echo",
  version: "1.0.0",
  description: "Replies with the text following !echo.",
  setup(context) {
    context.command(
      "echo",
      async ({ args, argv }, event) => {
        if (argv.length === 0) {
          await context.actions.reply(event, "Usage: !echo <text>");
          return;
        }
        await context.actions.reply(event, args);
      },
      { description: "Echo the supplied text" },
    );
  },
};

export default echoPlugin;
