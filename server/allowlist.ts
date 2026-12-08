const profilePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export function isProfileName(value: unknown): value is string {
  return typeof value === "string" && profilePattern.test(value) && value !== "default";
}

export function configuredBotProfiles() {
  const configured = process.env.PASEO_HERMES_BOT_PROFILES;
  if (configured === undefined) return [];
  const parts = configured.split(",").map((part) => part.trim());
  if (
    parts.length === 0 ||
    parts.length > 12 ||
    parts.some((part) => !isProfileName(part)) ||
    new Set(parts).size !== parts.length
  ) {
    return [];
  }
  return parts;
}

export function verifyAllowlist(profile: string) {
  if (!configuredBotProfiles().includes(profile)) {
    throw new Error("허용된 Hermes Bot 프로필이 아닙니다.");
  }
}

export function profileLabel(profile: string) {
  return profile.length ? profile[0].toUpperCase() + profile.slice(1) : profile;
}
