# Changelog

This repository starts as a source snapshot of a project that was developed privately, so there is no public
history before its first commit. Changes are listed here from that commit on, newest first.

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
