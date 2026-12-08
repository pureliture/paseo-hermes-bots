import type { PluginClientContext } from "@getpaseo/plugin/client";
import { NativeBotSidebar, OpenBotChat } from "./client/native-bots";

export default function contribute(client: PluginClientContext) {
  const removeSidebar = client.addSidebarHeaderItem({
    id: "hermes-bots",
    title: "Hermes Bots",
    Component: NativeBotSidebar,
  });
  const removeScreen = client.addScreen({
    id: "open-chat",
    title: "Hermes Bots",
    Component: OpenBotChat,
  });
  return () => {
    removeSidebar();
    removeScreen();
  };
}
