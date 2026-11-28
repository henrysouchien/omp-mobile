# ADR-001: Stack and runtime for the first OMP mobile slice

- **Status:** Accepted, 2026-09-27
- **Scope:** Native iPhone app → one Mac companion → extension inside the running OMP (`omp` 18.3.5) plus an independent tmux terminal channel.

## Decisions

| Area | Decision | Evidence |
| --- | --- | --- |
| Repository | Bun 1.3.14 workspaces (`packages/*`, `apps/*`, `integrations/*`), TypeScript strict, `bun test`, `tsc --noEmit` per package. Packages are `@omp-mobile/<name>`. | Matches OMP's own runtime; one toolchain for companion, extension and shared code. |
| Layers | `packages/contracts` (zod only) ← `packages/client-core` (pure TS, injected fetch/WebSocket/storage) ← `packages/native-ui` (RN components + theme, no network) ← `apps/ios`. `apps/companion`, `integrations/omp-extension` depend only on `packages/contracts`; `integrations/terminal` is the tmux/PTY adapter used by the companion. | Package dependency boundaries |
| Wire contract | Protocol version 1, specified in [PROTOCOL.md](../PROTOCOL.md). Phone ↔ companion is HTTP JSON bodies plus one WebSocket carrying `{ t: … }` messages; extension ↔ companion is NDJSON `ipc.*` frames over a Unix socket. Every payload is validated by a `.strict()` zod schema in `@omp-mobile/contracts` (`parseMessage`, `parseIpcMessage`, `parseWith`). Namespaces `omp.*` / `terminal.*`. | Versioned schemas in `packages/contracts` |
| Client | Expo SDK ~57.0 managed prebuild (CNG) with CocoaPods, react-native 0.86.3, react 19.2.3, react-native-webview ^13.16.1, expo-secure-store, React Navigation 7 native-stack, react-native-screens, safe-area-context, keyboard-controller, expo-symbols; reanimated only if needed. | Tested in an iOS build spike |
| iOS 27 lifecycle | A local Expo config plugin adopts the UIScene lifecycle (SceneDelegate + `UIApplicationSceneManifest`) so it survives `expo prebuild --clean`. T3's MIT `withIosSceneLifecycle.cjs` may be adapted with attribution. | Verified in an iOS build spike |
| Visual bar | T3 Code mobile aesthetic (zinc canvas, single blue accent, hairline borders, flat assistant text, right user bubbles, collapsed tool rows, glass capsule composer) expressed with RN `StyleSheet` and a theme object — not uniwind/Tailwind. | T3 Code mobile design |
| Companion | Bun `Bun.serve` HTTP + WebSocket bound to `127.0.0.1` only; physical devices reach it through Tailscale Serve HTTPS/WSS once serve status is confirmed. Device bearer tokens from one-time Mac-initiated pairing; terminal permission granted separately on the Mac. | Loopback binding and explicit device pairing |
| PTY | Bun-native `Bun.spawn({ terminal: { cols, rows, data, exit } })` attaching `tmux attach` clients; Bun ≥ 1.3.5. Detach via `tmux detach-client -t <tty>` or killing the attach child, never prefix keystrokes. Strip `TMUX` from the child environment. | PTY runtime trial: 12/12 checks, 6/6 runs, incl. `bun build --compile` |
| Terminal renderer | `@xterm/xterm` 6.0.0 + `@xterm/addon-fit` 0.11.0 vendored into inline HTML inside `react-native-webview`; bytes cross the bridge as base64; control keys from an RN extra-key row share the `onData` path. | WebView renderer comparison |
| OMP host route | Ordinary OMP extension using the host-injected SDK (`api.pi`) and a versioned local IPC bridge to the companion. | OMP extension SDK |

## Rejected alternatives

- **SwiftUI-only client.** The SwiftUI simulator app proved the Xcode/simulator loop, not framework selection. A Swift client cannot share the TypeScript contracts, client core and presentation models that web and desktop clients would reuse.
- **node-pty on Node 24.** Works (12/12) only after `chmod +x` on the prebuilt `spawn-helper` or a source build, because npm 12 blocks its install scripts; adds a native addon and a second runtime. Kept as the only fallback.
- **Bun + node-pty.** Broken: no data, exit callback never fires, `resize` throws `ioctl(2) failed, EBADF` (§3). bun-pty 0.4.10 passes but polls (~9 ms first chunk) and is string-only, so non-UTF-8 bytes can be corrupted (§4).
- **`@xterm/headless` in Hermes.** Fails to load: `Platform.ts` needs `process.title` or `navigator`, `TaskQueue.ts` touches `window`; it has no renderer, and a Text-per-cell grid cannot keep up with OMP full-screen redraws.
- **SwiftTerm.** Best native IME/performance, but needs a custom native module before keyboard qualification; v1.20.0 is a pre-release ahead of 2.0. Retained as the fallback if WebView keyboard/IME qualification fails.
- **Collab as the phone boundary.** Phone screens do not connect to Collab or its relay. Collab is at most an optional internal adapter for specifically assigned capabilities; competing streams are not merged as transcript truth, and room/provider keys stay on the Mac.

## iOS 27 UIScene finding

An Expo SDK 57 Release build on Xcode 27 reports `BUILD SUCCEEDED`, and `simctl launch` returns a pid, yet the app exits immediately: `Application failed to launch: UIScene life cycle is required for apps built with this SDK`. Adding a `SceneDelegate` (subclassing `ExpoAppSceneDelegate`) and the scene manifest fixes it; SDK 58 preview generates both itself. Hand-patching `ios/` does not survive `expo prebuild --clean`, hence the config plugin.

**Acceptance check (every iOS build gate):** after launch the app must still be alive, e.g.

```sh
xcrun simctl spawn <udid> launchctl list | grep <bundle-id>
```

`BUILD SUCCEEDED` or a pid from `simctl launch` is not proof of a working launch.

## Consequences

- Upgrading to Expo SDK 58 once stable removes the local scene plugin; re-run the liveness check when doing so.
- The companion is POSIX/macOS-only (Bun terminal API) and ships as one `bun build --compile` binary.
- Phone resize must not silently take over the desktop tmux size (tmux `window-size latest`); the protocol carries `viewer-fit` vs `active-controller` roles and the terminal adapter must honour them.
- WebView keyboard focus/IME quirks are known risks; the keyboard bar is ASCII plus the extra-key row.
