import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { openBot, listBots } from "../shared/bot";
import { initialsFor, isProfileName, sortBotList, type BotListItem } from "./bot-roster";

type ListState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; bots: BotListItem[] };

export function NativeBotSidebar({ theme, host, openScreen }: PluginSidebarItemProps) {
  const colors = theme.colors;
  const listRpc = useRpc(listBots);
  const [state, setState] = useState<ListState>({ status: "loading" });

  useEffect(() => {
    let canceled = false;
    setState({ status: "loading" });
    listRpc({})
      .then((result) => {
        if (!canceled) setState({ status: "ready", bots: sortBotList(result.bots) });
      })
      .catch(() => {
        if (!canceled) setState({ status: "error" });
      });
    return () => {
      canceled = true;
    };
  }, [listRpc, host.id]);

  return (
    <View
      testID="hermes-bots-section"
      accessibilityLabel="Hermes Bots"
      style={{
        marginTop: 8,
        paddingTop: 8,
        paddingBottom: 8,
        borderTopWidth: 1,
        borderTopColor: colors.border,
      }}
    >
      <Text
        style={{
          marginHorizontal: 16,
          marginBottom: 6,
          color: colors.foregroundMuted,
          fontSize: 12,
        }}
      >
        Hermes Bots
      </Text>
      {state.status === "loading" && (
        <View
          accessibilityRole="progressbar"
          accessibilityLabel="불러오는 중"
          style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16, minHeight: 44, columnGap: 8 }}
        >
          <ActivityIndicator size={14} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>불러오는 중</Text>
        </View>
      )}
      {state.status === "error" && (
        <Text style={{ paddingHorizontal: 16, color: colors.foregroundMuted, fontSize: 13 }}>
          Bot 목록을 불러오지 못했습니다
        </Text>
      )}
      {state.status === "ready" && state.bots.length === 0 && (
        <Text style={{ paddingHorizontal: 16, color: colors.foregroundMuted, fontSize: 13 }}>
          연결할 Hermes 프로필이 설정되지 않았습니다
        </Text>
      )}
      {state.status === "ready" && state.bots.length > 0 && (
        <View
          style={{
            marginHorizontal: 8,
            flexDirection: "row",
            flexWrap: "wrap",
            columnGap: 4,
            rowGap: 4,
          }}
        >
          {state.bots.map((bot) => (
            <Pressable
              key={bot.profile}
              testID={`hermes-bot-${bot.profile}`}
              accessibilityRole="button"
              accessibilityLabel={bot.label}
              onPress={() => openScreen({ screenId: "open-chat", params: { profile: bot.profile } })}
              style={({ pressed }) => ({
                alignItems: "center",
                justifyContent: "center",
                minWidth: 56,
                minHeight: 44,
                paddingHorizontal: 6,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <View
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: colors.surface2,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {initialsFor(bot.label)}
                </Text>
              </View>
              <Text
                numberOfLines={1}
                style={{ marginTop: 4, maxWidth: 72, color: colors.foregroundMuted, fontSize: 11 }}
              >
                {bot.label}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

type OpenState =
  | { status: "checking" }
  | { status: "opening" }
  | { status: "missing" }
  | { status: "unavailable" }
  | { status: "invalid" }
  | { status: "unsupported" };

export function OpenBotChat(props: PluginScreenProps) {
  return <OpenProfile key={JSON.stringify([props.host.id, props.params.profile])} {...props} />;
}

function OpenProfile({ theme, host, params, navigation }: PluginScreenProps) {
  const colors = theme.colors;
  const openBotRpc = useRpc(openBot);
  const [state, setState] = useState<OpenState>({ status: "checking" });
  const requestSeq = useRef(0);
  const mounted = useRef(true);
  const startLock = useRef(false);
  const profile = params.profile;
  const valid = isProfileName(profile);
  const canNavigate = typeof navigation?.openAgent === "function";

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!valid) {
      setState({ status: "invalid" });
      return;
    }
    if (!canNavigate) {
      setState({ status: "unsupported" });
      return;
    }
    const request = ++requestSeq.current;
    setState({ status: "checking" });
    openBotRpc({ profile, start: false })
      .then((result) => {
        if (!mounted.current || request !== requestSeq.current) return;
        if (result.status === "ready") {
          setState({ status: "opening" });
          navigation?.openAgent({ agentId: result.agentId, serverId: host.id });
        } else if (result.status === "missing") {
          setState({ status: "missing" });
        } else {
          setState({ status: "unavailable" });
        }
      })
      .catch(() => {
        if (!mounted.current || request !== requestSeq.current) return;
        setState({ status: "unavailable" });
      });
  }, [openBotRpc, profile, valid, canNavigate, host.id, navigation]);

  const startChat = () => {
    if (state.status !== "missing" || startLock.current || !valid) return;
    startLock.current = true;
    const request = ++requestSeq.current;
    setState({ status: "checking" });
    openBotRpc({ profile, start: true })
      .then((result) => {
        if (!mounted.current || request !== requestSeq.current) return;
        if (result.status === "ready") {
          setState({ status: "opening" });
          navigation?.openAgent({ agentId: result.agentId, serverId: host.id });
        } else if (result.status === "missing") {
          setState({ status: "missing" });
        } else {
          setState({ status: "unavailable" });
        }
      })
      .catch(() => {
        if (!mounted.current || request !== requestSeq.current) return;
        setState({ status: "unavailable" });
      })
      .finally(() => {
        startLock.current = false;
      });
  };

  const retry = () => {
    if (!valid || !canNavigate) return;
    const request = ++requestSeq.current;
    setState({ status: "checking" });
    openBotRpc({ profile, start: false })
      .then((result) => {
        if (!mounted.current || request !== requestSeq.current) return;
        if (result.status === "ready") {
          setState({ status: "opening" });
          navigation?.openAgent({ agentId: result.agentId, serverId: host.id });
        } else if (result.status === "missing") {
          setState({ status: "missing" });
        } else {
          setState({ status: "unavailable" });
        }
      })
      .catch(() => {
        if (!mounted.current || request !== requestSeq.current) return;
        setState({ status: "unavailable" });
      });
  };

  return (
    <View
      testID="hermes-bot-open-status"
      style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: colors.surface0 }}
    >
      {(state.status === "checking" || state.status === "opening") && (
        <>
          <ActivityIndicator size={18} color={colors.foregroundMuted} />
          <Text style={{ marginTop: 12, color: colors.foregroundMuted, fontSize: 14 }}>
            {state.status === "checking" ? "Bot Chat을 확인하고 있습니다" : "Bot Chat을 여는 중입니다"}
          </Text>
        </>
      )}
      {state.status === "missing" && (
        <>
          <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>
            확인된 Bot Chat 없음
          </Text>
          <Text style={{ marginTop: 8, textAlign: "center", color: colors.foregroundMuted, fontSize: 13 }}>
            이 프로필에는 아직 Bot Chat이 없습니다. 시작하면 새 대화가 만들어집니다.
          </Text>
          <Pressable
            testID="hermes-bot-start"
            accessibilityRole="button"
            accessibilityLabel="Bot Chat 시작"
            onPress={startChat}
            style={({ pressed }) => ({
              marginTop: 16,
              minHeight: 44,
              minWidth: 44,
              paddingHorizontal: 20,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: pressed ? colors.surface2 : colors.accent,
            })}
          >
            <Text style={{ color: colors.accentForeground, fontSize: 14, fontWeight: "600" }}>
              Bot Chat 시작
            </Text>
          </Pressable>
        </>
      )}
      {state.status === "unavailable" && (
        <>
          <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>
            Bot Chat을 확인할 수 없습니다
          </Text>
          <Text style={{ marginTop: 8, textAlign: "center", color: colors.foregroundMuted, fontSize: 13 }}>
            Hermes Gateway 연결 또는 기존 대화 상태를 확인할 수 없습니다. 새 대화를 자동으로 만들지 않습니다.
          </Text>
          <Pressable
            testID="hermes-bot-retry"
            accessibilityRole="button"
            accessibilityLabel="다시 확인"
            onPress={retry}
            style={({ pressed }) => ({
              marginTop: 16,
              minHeight: 44,
              minWidth: 44,
              paddingHorizontal: 20,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: pressed ? colors.surface1 : colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            })}
          >
            <Text style={{ color: colors.foreground, fontSize: 14 }}>다시 확인</Text>
          </Pressable>
        </>
      )}
      {state.status === "invalid" && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>
          지원하지 않는 Bot 프로필입니다.
        </Text>
      )}
      {state.status === "unsupported" && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>
          이 Paseo 버전에서는 네이티브 Bot Chat을 열 수 없습니다.
        </Text>
      )}
    </View>
  );
}
