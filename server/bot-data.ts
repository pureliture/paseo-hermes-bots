import { isAbsolute, join } from "node:path";

export function paseoHome() {
  const home = process.env.PASEO_HOME;
  if (!home || !isAbsolute(home)) throw new Error("Paseo 데이터 경로를 확인할 수 없습니다.");
  return home;
}

export function botDataPath(profile: string) {
  return join(paseoHome(), "plugin-data", "paseo-hermes-bot-mode", "bots", profile);
}
