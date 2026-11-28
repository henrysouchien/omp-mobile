// Adopts the UIKit scene-based life cycle, which apps built with the iOS 27 SDK must use:
// without it UIKit kills the app right after launch ("UIScene life cycle is required for
// apps built with this SDK").
//
// Adapted from T3 Code's withIosSceneLifecycle.cjs (MIT License, Copyright (c) 2026 T3 Tools Inc.)
// https://github.com/pingdotgg/t3code/blob/main/apps/mobile/plugins/withIosSceneLifecycle.cjs
// T3's plugin writes its own UIWindowSceneDelegate. Expo SDK 57 already ships
// `ExpoAppSceneDelegate` and `ExpoReactNativeFactoryProvider`, so this version rewrites the
// SDK 57 AppDelegate into the shape of the SDK 58 template instead:
//   - AppDelegate conforms to ExpoReactNativeFactoryProvider and only creates the factory;
//     the window and `startReactNative` move into the scene delegate.
//   - the Linking / Universal Links overrides are removed (Expo's scene forwarder calls
//     RCTLinkingManager itself).
//   - `SceneDelegate: ExpoAppSceneDelegate` is appended to AppDelegate.swift, so the
//     Xcode project needs no new file reference.
//   - Info.plist gets a UIApplicationSceneManifest that points at that SceneDelegate.
// It runs during `expo prebuild`, so the change survives `expo prebuild --clean`.
const { withAppDelegate, withInfoPlist } = require("expo/config-plugins");

const SCENE_DELEGATE = `

@objc(SceneDelegate)
class SceneDelegate: ExpoAppSceneDelegate {
  // Creates the window and starts React Native for the connecting scene.
}
`;

const CLASS_DECLARATION = "class AppDelegate: ExpoAppDelegate {";
const PROVIDER_DECLARATION = "class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {";

// The SDK 57 template creates the window and starts React Native in didFinishLaunching.
const WINDOW_STARTUP =
  /\n#if os\(iOS\) \|\| os\(tvOS\)\s+window = UIWindow\(frame: UIScreen\.main\.bounds\)\s+factory\.startReactNative\(\s+withModuleName: "main",\s+in: window,\s+launchOptions: launchOptions\)\s+#endif\n/;
const SCENE_STARTUP_COMMENT =
  "\n    // The scene delegate creates the window and starts React Native (UIScene life cycle).\n";

const LINKING_OVERRIDE =
  /\n  \/\/ Linking API\n  public override func application\(\s+_ app: UIApplication,\s+open url: URL,[\s\S]*?\n  }\n/;
const UNIVERSAL_LINKS_OVERRIDE =
  /\n  \/\/ Universal Links\n  public override func application\(\s+_ application: UIApplication,\s+continue userActivity: NSUserActivity,[\s\S]*?\n  }\n/;

function adoptSceneLifecycle(contents) {
  let next = contents;

  if (next.includes(CLASS_DECLARATION)) {
    next = next.replace(CLASS_DECLARATION, PROVIDER_DECLARATION);
  } else if (!next.includes(PROVIDER_DECLARATION)) {
    throw new Error("withIosSceneLifecycle: unrecognized AppDelegate class declaration.");
  }

  if (WINDOW_STARTUP.test(next)) {
    next = next.replace(WINDOW_STARTUP, SCENE_STARTUP_COMMENT);
  } else if (/factory\.startReactNative\(/.test(next)) {
    throw new Error(
      "withIosSceneLifecycle: could not move React Native startup into the scene delegate.",
    );
  }

  next = next.replace(LINKING_OVERRIDE, "").replace(UNIVERSAL_LINKS_OVERRIDE, "");
  if (next.includes("RCTLinkingManager.application(")) {
    throw new Error("withIosSceneLifecycle: could not remove the AppDelegate linking overrides.");
  }

  if (!next.includes("class SceneDelegate: ExpoAppSceneDelegate")) {
    next = `${next.trimEnd()}\n${SCENE_DELEGATE}`;
  }
  return next;
}

module.exports = function withIosSceneLifecycle(config) {
  config = withInfoPlist(config, (nextConfig) => {
    nextConfig.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: "Default Configuration",
            UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate",
          },
        ],
      },
    };
    return nextConfig;
  });

  return withAppDelegate(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "swift") {
      throw new Error("withIosSceneLifecycle requires a Swift AppDelegate.");
    }
    nextConfig.modResults.contents = adoptSceneLifecycle(nextConfig.modResults.contents);
    return nextConfig;
  });
};
