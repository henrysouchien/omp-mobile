# OMP Mobile

Use the OMP session that is already running in your terminal from your iPhone: read the live transcript, send
prompts, answer its questions and open a real terminal on your Mac. Everything stays on your own machines.

> **Unofficial.** OMP is [oh-my-pi](https://github.com/can1357/oh-my-pi). This is a community client for it and is
> not affiliated with or endorsed by its authors.

**Status: early.** The Mac side installs with Homebrew. The iPhone app is a TestFlight beta:
[testflight.apple.com/join/zGubPubf](https://testflight.apple.com/join/zGubPubf). It is not on the App Store. Read
[Limitations](#limitations) first.

```sh
brew install henrysouchien/omp-mobile/omp-mobile   # the companion, as `ompm`; brings tmux
ompm install-extension    # the bridge, loaded by every new OMP process
ompm install-service      # the companion, on 127.0.0.1 only, started at login
ompm pair --qr            # a one-time code for the phone
```

The full path, including Tailscale, building the app yourself and running everything from source instead, is in
[docs/INSTALL.md](docs/INSTALL.md).

<p>
  <img src="docs/images/home.png" alt="Home: live OMP sessions grouped by project, one marked Needs input, and the Mac's terminals" width="24%">
  <img src="docs/images/conversation-tools.png" alt="A conversation: tool calls, a subagent row and the assistant's summary" width="24%">
  <img src="docs/images/question.png" alt="OMP asking a question, with the choices and a Submit answer button" width="24%">
  <img src="docs/images/terminal.png" alt="A terminal on the Mac with the extra key row above the keyboard" width="24%">
</p>

The screens above show sessions made for the pictures, with a stand-in model.

## Why

**The problem.** An OMP run can take minutes or hours and then stop on a question. If you have left your desk, your
choices are to wait until you are back or to drive a terminal UI through an SSH app on a phone keyboard.

**What this does.** A small extension inside each OMP process (the *bridge*) reports what that session is doing to a
service on your Mac (the *companion*). The iPhone app talks to the companion over your own
[Tailscale](https://tailscale.com) network and shows the session as a native conversation you can read and act on.

| You get | How |
| --- | --- |
| The session you already have | The bridge attaches to the live OMP process in your terminal. It is not a second, headless agent: what you type on the phone and what you type in the terminal reach the same session. |
| A native conversation, not a terminal screenshot | Markdown, code, thinking, tool calls, subagents and per-turn diffs are drawn as native rows from OMP's own typed events. |
| A real terminal when you need one | The app attaches to tmux sessions on the Mac, including the one OMP runs in. |
| No server in the middle | The companion listens on loopback only. Your tailnet carries the traffic. Nothing is relayed through a service run by this project. |

## What you can do from the phone

- See every live OMP session on the Mac, with whether it is working or needs input.
- Read the transcript as it streams: assistant text, thinking, tool calls with their details, subagents and their
  transcripts, and the files each turn changed as diffs.
- Send a prompt. While a run is going, steer it now or queue the message for when the turn ends. Stop a run.
- Answer the questions OMP asks through its `ask` tool, with the same choices the terminal shows.
- Rename the session, change the model or the thinking level, compact, start a new session or switch to a saved one.
- Start OMP in a project folder you have allowed: a new session, the most recent one, or a saved one.
- Open the files a conversation mentions, read-only.
- Attach to a tmux session and type in it, with an extra key row for the keys a phone keyboard lacks.

What it does **not** do is listed under [Limitations](#limitations).

## How it works

```
 iPhone app
     │  HTTPS + WebSocket over your tailnet (Tailscale Serve)
     ▼
 companion on the Mac ── listens on 127.0.0.1:47831 only
     │
     ├── Unix sockets in ~/.omp-mobile/hosts/ ──▶ bridge extension inside each running OMP
     │                                            (forwards OMP's events, relays prompts and answers)
     └── tmux ──▶ terminals, including the one OMP runs in
```

| Part | Where | What it is |
| --- | --- | --- |
| Bridge | `integrations/omp-extension` | An ordinary OMP extension. It observes the session and relays what the phone sends. It carries no policy of its own ([ADR-003](docs/adr/ADR-003-bridge-observes-only.md)). |
| Companion | `apps/companion` | A Bun service and CLI (`ompm`). It pairs devices, turns the bridge's raw events into the transcript the phone draws, attaches terminals through tmux, and serves files. |
| App | `apps/ios` | An Expo / React Native iPhone app. |
| Shared code | `packages/contracts`, `packages/client-core`, `packages/native-ui`, `integrations/terminal` | The wire schemas, the client state machine, the UI components and the tmux adapter. |

The wire protocol is in [docs/PROTOCOL.md](docs/PROTOCOL.md); the stack decisions are in [docs/adr](docs/adr).

### Design choices

1. **Attach, do not replace.** The phone joins the interactive session in your terminal. Leaving the phone out of it
   changes nothing about how you use OMP at your desk.
2. **Your network, not ours.** The companion refuses to bind anything but loopback. Reaching it from a phone is your
   tailnet's job.
3. **Probe, do not guess.** At every session start the bridge checks the OMP APIs it needs, one feature at a time.
   An OMP update that removes one turns off that one feature with a stated reason instead of breaking the app.
4. **Strict wire contracts.** Every message on every hop is validated against a schema in `packages/contracts`.

## Security in one line

**A paired phone can type in a shell on your Mac.** That is the feature, so treat pairing a phone like handing it
an SSH key.

- The companion listens on `127.0.0.1` only and refuses any other address.
- Pairing uses a one-time code that expires after five minutes. Only hashes of codes and device tokens are stored.
  `ompm devices` lists paired phones and `ompm revoke <deviceId>` cuts one off.
- A paired phone can read files under your home directory, except a list of credential locations. The exact rule is
  in [docs/INSTALL.md](docs/INSTALL.md#what-the-phone-may-read).
- Exposing the companion any other way than Tailscale Serve on your own tailnet (port forwarding, public tunnels)
  is unsupported.

How to report a vulnerability, and the model in more detail: [SECURITY.md](SECURITY.md).

## Requirements

| On | You need |
| --- | --- |
| The Mac | macOS, [Homebrew](https://brew.sh), and OMP 19.0 or newer as `omp` on your `PATH`. From source instead of Homebrew: [Bun](https://bun.sh) 1.3.5 or newer and tmux 3.2 or newer. |
| The iPhone | iOS and Apple's [TestFlight](https://apps.apple.com/app/testflight/id899247664) app, for the beta build |
| To build the app yourself instead | A checkout of this repository, Bun, Xcode, CocoaPods, and an Apple developer team (a free personal team works; its builds expire after 7 days); Developer Mode enabled on the phone |
| Between them | [Tailscale](https://tailscale.com) on both, in the same tailnet, with MagicDNS and HTTPS certificates enabled. The iOS simulator on the same Mac needs none of this. |

OMP compatibility: 19.0 is the oldest release supported. The test suite in this repository runs against OMP 19.3.0
([what was run](integrations/omp-extension/README.md#probed-omp-builds)).

## Quick start

1. **Install the companion and the bridge.** The commands at the top of this page, through `ompm install-extension`.
   OMP loads the bridge into every OMP process started *after* that; restart the ones already running.
2. **Start the companion.** `ompm install-service` runs it as a LaunchAgent that starts at login; `ompm serve` runs
   it in the foreground.
3. **Build the app onto your phone.** From a checkout of this repository, after `bun install`:
   `scripts/ios-device.sh <APPLE_TEAM_ID>` with the phone connected and unlocked. For the simulator:
   `scripts/ios-build.sh <simulator-udid> Release`.
4. **Publish the companion to your tailnet.** `ompm tailscale-serve` prints the `https://…ts.net` URL, or tells you
   which Tailscale setting to enable.
5. **Pair.** `ompm pair --base-url https://<mac>.<tailnet>.ts.net --qr`, then scan the QR code with the iPhone
   camera.
6. **Allow projects.** `ompm projects add ~/code/my-app` lets the phone list and launch sessions there.

Each step, with what can go wrong, is in [docs/INSTALL.md](docs/INSTALL.md).

## Commands

`ompm` is the binary Homebrew installs, or `bun apps/companion/src/cli.ts` from a checkout. `ompm help` lists
everything; `ompm <command> --help` describes one.

| Command | What it does |
| --- | --- |
| `ompm serve [--port 47831]` | Run the companion (loopback only). |
| `ompm install-service` / `uninstall-service` | Run the companion as a LaunchAgent, or remove it. From a checkout it takes `--sha <commit>` and builds that commit. Asks first. |
| `ompm install-extension [--target PATH]` | Put the bridge into OMP's extensions directory, then list running OMPs still on another bridge. Asks first. |
| `ompm version` | Print the companion's version and the commit it was built from. |
| `ompm pair [--base-url URL] [--qr]` | Print a one-time pairing code and link. |
| `ompm tailscale-serve` | Publish the companion on your tailnet with Tailscale Serve and print its URL. |
| `ompm devices` / `ompm revoke <deviceId>` | List paired phones; cut one off. |
| `ompm projects add <dir> [--name NAME]` / `list` / `remove <dir>` | Choose where the phone may list and launch sessions. |
| `ompm status` | Print the live OMP sessions and tmux terminals the companion sees. |

State lives in `~/.omp-mobile` (override with `OMP_MOBILE_HOME`). Settings are in
`~/.omp-mobile/companion/config.json`; the keys are documented in
[docs/INSTALL.md](docs/INSTALL.md#4-add-projects).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| A running OMP does not appear on the phone | It started before the bridge was installed, or with `--no-extensions`. Quit it and start it again (`omp --continue` resumes the previous session). |
| Launching from the phone fails with `extension-not-installed` | The bridge is not in the extensions directory that OMP uses. The error names the path it checked; run `ompm install-extension --target <that path>`. |
| Launching fails with `launch-timeout` | OMP started but its bridge never registered. The error carries the last lines of the terminal; the usual cause is an OMP start-up error shown there. If OMP is older than 19.0, the error says so first. |
| The phone says the bridge or companion is a different version | A running OMP still holds an older bridge, or the companion is older than the app. Rebuild and reinstall the bridge, restart that OMP, restart the companion. |
| `ompm tailscale-serve` exits 2 | MagicDNS or HTTPS certificates are off for your tailnet. It prints the setting to enable in the Tailscale admin console; run it again afterwards. |
| Pairing works, then the app cannot connect | A proxy changed the `Host` header. Allow the URL once: `ompm serve --allow-origin https://<mac>.<tailnet>.ts.net`. |
| The app cannot connect, and the Mac is awake | First check that Tailscale is connected on the phone; turning it off and on restarts it. Then look in `companion.log`: `ws.ready` is a connection that got through, `request.refused` is one the companion turned away, with the reason. Neither line means nothing from the phone reached the Mac. |
| `ompm serve` says the port is in use | Another companion is running, often the LaunchAgent. Use that one, or pass `--port` with a separate `OMP_MOBILE_HOME`. |

Logs: `~/.omp-mobile/companion/companion.log` for the companion, `~/.omp-mobile/hosts/bridge-<pid>.log` for each
OMP's bridge.

## Limitations

- **The iPhone app is a TestFlight beta.** It is not on the App Store. Each beta build stops opening 90 days after
  it was uploaded, so the app has to be updated in TestFlight from time to time. Building it yourself needs Xcode
  and an Apple developer team.
- **iPhone and macOS only.** No Android app, no iPad layout, and the service installer is launchd-only.
- **No push notifications.** The app shows what needs input when you open it; it cannot wake you.
- **Tool approvals stay in the terminal.** The phone shows that OMP is waiting but cannot approve or deny a tool
  call.
- **Not every OMP feature is on the phone.** Built-in slash commands that live in OMP's terminal UI are not
  available from the composer; the terminal screen is the way to reach them.
- **App and companion must match.** The app reads the companion's messages strictly, so build both from the same
  commit and update the app before the companion.
- **A paired phone has broad read access** under your home directory (see Security above).
- **OMP changes quickly.** A new OMP release can turn a feature off until the bridge is updated.

## Alternatives

Other ways to reach an OMP session from a phone, each with a different approach. This list makes no claim about
which is better for you:

- OMP's own `/collab`, built into OMP.
- [Paseo](https://paseo.sh/omp), an open-source mobile and desktop app.
- [PinkCollab](https://github.com/3xian/PinkCollab), an unofficial Android client.
- [omp-portal](https://github.com/can1357/oh-my-pi/discussions/8898), a community project for driving a home session
  from a phone.
- [Sesori](https://sesori.com), a mobile client.
- SSH and tmux in a terminal app: full fidelity and nothing to install on the Mac, at the cost of a terminal UI on
  a phone keyboard.

What is particular to this project: a native iPhone app, attached to the interactive session in your terminal, with
no relay between your phone and your Mac.

## FAQ

**Does my code or transcript pass through a server?**
No. The phone talks to the companion on your Mac over your tailnet. This project runs no service.

**Do I need Tailscale?**
For a physical phone, yes: the companion only listens on loopback, and Tailscale Serve is the supported way to
reach it. The simulator on the same Mac connects to `http://127.0.0.1:47831` directly.

**Does it change how OMP behaves in the terminal?**
The bridge observes and relays. It registers a replacement for OMP's `ask` tool that delegates to the built-in one,
so that a question can be answered from either side; the terminal dialog is the native one.

**Which OMP versions work?**
OMP 19.0 or newer. In an older OMP the bridge stays off and says so in `bridge-<pid>.log`. From 19.0 on there is no
version gate: the bridge checks the specific OMP APIs each feature needs when a session starts and reports any that
are missing in the same log. The suite here runs against 19.3.0.

**Can several phones pair with one Mac?**
Yes. Each gets its own token and can be revoked separately.

**How do I remove it?**
[docs/INSTALL.md](docs/INSTALL.md#removing-omp-mobile): revoke the phone, remove the service, delete the bridge
file and `~/.omp-mobile`.

## Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first so the approach can be
agreed before you write it. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgements

- **[T3 Code](https://github.com/pingdotgg/t3code)** (MIT, T3 Tools Inc.). The app's interface is built to match
  T3 Code's mobile app: the theme is T3 Code's, and the conversation rows, composer, cards and code, diff and file
  views are modelled on its components and in places ported from them. Its design is the reason this app looks
  the way it does. T3 Code is not affiliated with this project.
- **[xterm.js](https://github.com/xtermjs/xterm.js)** (MIT) draws the terminal.
- **[OMP, oh-my-pi](https://github.com/can1357/oh-my-pi)** (MIT) is the agent this is a client for.

Details and license texts: [NOTICE](NOTICE).

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for the third-party code included here.
