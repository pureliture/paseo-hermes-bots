import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listBots, openBot } from "./shared/bot";
import { configuredBotProfiles, profileLabel } from "./server/allowlist";
import { openNativeBot } from "./server/native-bot";
import { createHermesBotProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createHermesBotProvider());

  server.handle(listBots, () => ({
    bots: configuredBotProfiles().map((profile) => ({ profile, label: profileLabel(profile) })),
  }));

  server.handle(openBot, ({ profile, start }, { paseo }) => openNativeBot(paseo, profile, start));

  return () => {};
}
