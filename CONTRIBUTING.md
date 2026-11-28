# Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first so the approach can be
agreed before you write it. This is a community project maintained in spare time, so reviews can take a while.

Security problems go through [SECURITY.md](SECURITY.md), not the issue tracker.

## Setup

You need [Bun](https://bun.sh) 1.3.5 or newer. The full test suite also starts real OMP processes in a private tmux
server with a local scripted model, so it needs `omp` and tmux 3.2 or newer on your `PATH`; it uses no network and
no credentials, and never touches your own OMP sessions or tmux server.

```sh
bun install
bun run typecheck     # tsc for every workspace
bun run test          # every workspace's tests
```

To work on one part, run its own scripts from its directory, for example:

```sh
cd apps/companion && bun test test/pairing.test.ts
cd integrations/omp-extension && bun run test      # builds the bridge first
```

Building the iPhone app needs Xcode and CocoaPods: see [apps/ios/README.md](apps/ios/README.md).

## Where things are

| Path | What |
| --- | --- |
| `packages/contracts` | Every message schema, for both hops. Start here for any change to what is sent. |
| `packages/client-core` | The app's client: connection, observation state, the transcript feed. No React. |
| `packages/native-ui` | React Native components and the theme. No network, no app state. |
| `apps/ios` | The app: screens and navigation. |
| `apps/companion` | The Mac service and the `ompm` CLI. |
| `integrations/omp-extension` | The bridge that runs inside OMP. |
| `integrations/terminal` | The tmux adapter the companion uses. |
| `docs/PROTOCOL.md`, `docs/adr/` | The wire protocol and the decisions behind the design. |

## What a change needs

- **It typechecks and the tests pass**, and a change in behaviour comes with a test that would have failed before.
- **Wire changes are additive.** The app reads the companion's messages strictly, so a new field must be optional,
  and a release must put the app that understands it on phones before a companion sends it. Say in the pull request
  which side has to be updated first.
- **The bridge stays an observer.** It reports what OMP does and relays what the phone asks for. It does not delay,
  refuse or reorder turns, tool calls or queued messages ([ADR-003](docs/adr/ADR-003-bridge-observes-only.md)).
- **Anything that depends on OMP's internals is probed.** A feature that needs an OMP API checks for it when a
  session starts and turns itself off with a reason when it is missing, instead of assuming a version.
- **No new way to reach the Mac.** The companion listens on loopback only.
- **Device behaviour is verified on a device.** For app changes, say whether you checked the simulator, a phone, or
  neither.

## Reporting a bug

Say what you did, what you expected and what happened, and include:

- the commit you built (the app shows its build in Settings),
- your OMP version (`omp --version`),
- the relevant lines of `~/.omp-mobile/companion/companion.log` and `~/.omp-mobile/hosts/bridge-<pid>.log`.

Read log lines before you paste them: they can contain paths from your machine.
