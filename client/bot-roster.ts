export type BotListItem = {
  profile: string;
  label: string;
  preview?: string;
};

const profilePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isProfileName(value: string | undefined): value is string {
  return typeof value === "string" && profilePattern.test(value) && value !== "default";
}

export function sortBotList(bots: readonly BotListItem[]) {
  return [...bots].sort(
    (left, right) =>
      left.label.localeCompare(right.label, "ko") || left.profile.localeCompare(right.profile),
  );
}

export function filterBotList(bots: readonly BotListItem[], query: string) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...bots];
  return bots.filter(
    (bot) =>
      bot.label.toLocaleLowerCase().includes(needle) ||
      bot.profile.toLocaleLowerCase().includes(needle),
  );
}

export function initialsFor(label: string) {
  const words = label.split(/[\s_-]+/).filter(Boolean);
  const source =
    words.length > 1
      ? `${Array.from(words[0])[0] ?? ""}${Array.from(words[1])[0] ?? ""}`
      : Array.from(label.replace(/[\s_-]+/g, "")).slice(0, 2).join("");
  return source.toUpperCase() || "?";
}

export function initialAllowedProfile(
  candidate: string | undefined,
  bots: readonly BotListItem[],
) {
  if (!isProfileName(candidate)) return null;
  return bots.some((bot) => bot.profile === candidate) ? candidate : null;
}

export function allowedBot(profile: string | null, bots: readonly BotListItem[]) {
  if (!profile || !isProfileName(profile)) return null;
  return bots.find((bot) => bot.profile === profile) ?? null;
}
