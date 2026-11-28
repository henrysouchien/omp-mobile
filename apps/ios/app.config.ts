import type { ConfigContext, ExpoConfig } from "expo/config";

/** The one `node:child_process` call used here (the app's tsconfig has no Node types; the config runs in Node). */
type ExecFileSync = (file: string, args: readonly string[], options: { encoding: "utf8"; stdio: readonly string[] }) => string;

/**
 * The commit this bundle is built from (`git rev-parse --short HEAD`), `+dirty` when tracked files differ from it;
 * undefined outside a git checkout. Settings shows it so a report names the app's code.
 */
function buildId(projectRoot: string): string | undefined {
  const { execFileSync } = require("node:child_process") as { execFileSync: ExecFileSync };
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", projectRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    const head = git("rev-parse", "--short", "HEAD").trim();
    return git("status", "--porcelain", "--untracked-files=no").length > 0 ? `${head}+dirty` : head;
  } catch {
    return undefined;
  }
}

export default ({ config, projectRoot }: ConfigContext): ExpoConfig => ({
  ...config,
  name: "OMP Mobile",
  slug: "omp-mobile",
  version: "0.1.0",
  scheme: "ompmobile",
  orientation: "portrait",
  icon: "./assets/icon.png",
  userInterfaceStyle: "automatic",
  ios: {
    bundleIdentifier: "dev.omp.mobile",
    supportsTablet: false,
    // TestFlight needs a build number that increases with every upload (scripts/ios-testflight.sh sets it).
    ...(process.env.OMP_IOS_BUILD_NUMBER ? { buildNumber: process.env.OMP_IOS_BUILD_NUMBER } : {}),
    // Physical-device signing team (scripts/ios-device.sh sets it); simulator builds need none.
    ...(process.env.APPLE_TEAM_ID ? { appleTeamId: process.env.APPLE_TEAM_ID } : {}),
    infoPlist: {
      // Loopback HTTP/WS to the companion from the simulator. Never NSAllowsArbitraryLoads.
      NSAppTransportSecurity: {
        NSAllowsLocalNetworking: true,
      },
      // Only OS-provided TLS (HTTPS/WSS to the companion): exempt, so uploads skip the export-compliance prompt.
      ITSAppUsesNonExemptEncryption: false,
    },
  },
  plugins: ["expo-secure-store", "./plugins/withIosSceneLifecycle.cjs"],
  extra: { ...config.extra, buildId: buildId(projectRoot) },
});
