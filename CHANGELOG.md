# Changelog

This repository starts as a source snapshot of a project that was developed privately, so there is no public
history before its first commit. Changes are listed here from that commit on, newest first.

The iPhone app is distributed separately, as a TestFlight beta: https://testflight.apple.com/join/zGubPubf
(open since 2026-11-29; the build there contains the app changes listed under 0.1.1).

## 0.1.1

- **Bridge:** loads in OMP 19.3. The 0.1.0 bridge does not: OMP 19.3 refuses any extension that imports the
  `@oh-my-pi/pi-tui` subpaths it removed, and prints `Failed to load extension …/omp-mobile-bridge.js` at start;
  sessions started that way never appear on the phone. After upgrading the companion, run `ompm install-extension`
  and restart the OMP sessions. A question asked through the bridge shows as OMP's generic tool card in the
  terminal on every OMP version; answering it is unchanged.
- **App:** the last line of a long reply is no longer dropped at some text sizes; "Show full message" no longer
  splits a word across two lines; in the terminal, Select All in the edit menu no longer leaves a selection that
  turns the next key into a delete, and text copied there carries no invisible character; the key row's last key
  and its Paste button are no longer under the row's edge fade; screen-reader labels for the Settings rows and for
  very long session titles.

## 0.1.0

Initial public source, and the first release of the Mac companion: one binary per architecture with the bridge
inside it, installed with `brew install henrysouchien/omp-mobile/omp-mobile`. The iPhone app is built from source.

- **App (iPhone):** live OMP sessions with status; the streaming transcript with tool calls, subagents and per-turn
  diffs; prompts with steer and follow-up queueing; stop; answers to OMP's questions; session rename, model,
  thinking level, compact, new and switch; launching OMP in allowed projects; a read-only file reader; tmux
  terminals.
- **Companion (macOS):** loopback HTTP and WebSocket service; one-time-code pairing with per-device tokens and
  revocation; projection of the bridge's raw events into the transcript; tmux terminals; file reads with a
  credential exclusion list; a LaunchAgent installer; a Tailscale Serve helper.
- **Bridge (OMP extension):** forwards session events over a Unix socket; relays prompts, answers and session
  commands; follows OMP's run state, including runs abandoned by `/clear` and `/new`; checks the OMP APIs each
  feature needs at session start.
- **Known limits:** the iPhone app is built from source only; no push notifications; tool approvals are
  terminal-only; iPhone and macOS only. See the README.
