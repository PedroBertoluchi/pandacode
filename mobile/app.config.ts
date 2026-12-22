import type { ConfigContext, ExpoConfig } from 'expo/config';

// Connect build config. The app reads EXPO_PUBLIC_PANDACODE_RELAY_URL and
// EXPO_PUBLIC_PANDACODE_GITHUB_CLIENT_ID, which Metro inlines into the bundle. The desktop's
// names (PANDACODE_RELAY_URL, PANDACODE_GITHUB_CLIENT_ID), from the shell or mobile/.env, work too.
const ALIASES = { EXPO_PUBLIC_PANDACODE_RELAY_URL: 'PANDACODE_RELAY_URL', EXPO_PUBLIC_PANDACODE_GITHUB_CLIENT_ID: 'PANDACODE_GITHUB_CLIENT_ID' };
for (const [expo, desktop] of Object.entries(ALIASES)) {
  if (!process.env[expo] && process.env[desktop]) process.env[expo] = process.env[desktop];
}

// A build outside EAS (an APK shared by link) names itself after the desktop release it goes with.
const release = process.env.PANDACODE_MOBILE_VERSION;
// `0.3.199-bertoluchi.2` comes before `0.3.199`, so a plain version takes the last slot.
const [major = 0, minor = 0, patch = 0, rebuild = 99] = (release ?? '').match(/\d+/g)?.map(Number) ?? [];

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  ...(release && { version: release, android: { ...config.android, versionCode: ((major * 100 + minor) * 1000 + patch) * 100 + rebuild } }),
  name: config.name ?? 'PandaCode',
  slug: config.slug ?? 'pandacode',
  extra: {
    ...config.extra,
    relayUrl: process.env.EXPO_PUBLIC_PANDACODE_RELAY_URL ?? '',
    githubClientId: process.env.EXPO_PUBLIC_PANDACODE_GITHUB_CLIENT_ID ?? '',
  },
});
