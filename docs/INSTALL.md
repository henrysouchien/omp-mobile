# OMP Mobile: install

How to run the companion on your Mac and use OMP (`omp`) from the iPhone app. The Mac side installs with Homebrew
or runs from a checkout; the iPhone app comes from TestFlight or is built from this repository. State lives in
`$OMP_MOBILE_HOME` (default `~/.omp-mobile`).

**Before you start, know what you are installing:** a paired phone can type in a shell on your Mac and read files
under your home directory. Read [What the phone may read](#what-the-phone-may-read) and
[SECURITY.md](../SECURITY.md).

## 0. Prerequisites, and the two ways to get `ompm`

On the Mac: macOS and OMP 19.0 or newer as `omp` on your `PATH`. For a physical phone:
[Tailscale](https://tailscale.com) on the Mac and the phone, signed in to the same tailnet, and Apple's
[TestFlight](https://apps.apple.com/app/testflight/id899247664) app. To build the app yourself instead: a
checkout of this repository, [Bun](https://bun.sh) 1.3.5 or newer, Xcode, CocoaPods and an Apple developer team.

### With Homebrew

```sh
brew install henrysouchien/omp-mobile/omp-mobile   # installs `ompm` and, as a dependency, tmux
ompm version                                       # omp-mobile-companion <version>+<commit>
```

`ompm` is one file that holds the companion and the bridge. It needs no Bun and no checkout. Where the sections
below differ for it, they say so:

| Section | With the Homebrew `ompm` |
| --- | --- |
| 1 | `ompm install-extension` writes the bridge it carries. There is nothing to build. |
| 2 | `ompm install-service` takes no `--sha`: the LaunchAgent runs `ompm serve` itself, through Homebrew's stable link (`/opt/homebrew/bin/ompm` on Apple Silicon). |
| 6 | Upgrade, go back and remove with `brew`: see [Homebrew: upgrade, go back, remove](#homebrew-upgrade-go-back-remove). |

The binaries are not notarized. Homebrew does not quarantine what it downloads, so they run; a copy downloaded
with a browser from the releases page is refused by macOS until you clear the attribute
(`xattr -d com.apple.quarantine <file>`). The Intel binary is built with each release but has not been run by the
maintainers.

### From a checkout

Also needs Bun 1.3.5 or newer and tmux 3.2 or newer.

```sh
git clone https://github.com/henrysouchien/omp-mobile.git
cd omp-mobile
bun install
alias ompm='bun apps/companion/src/cli.ts'   # used below; `ompm help` lists every command, `ompm <command> --help` one
```

Commands below that name a file in the repository run from its root. `revoke`, `install-service`,
`uninstall-service` and `install-extension` ask before changing anything; `--yes` skips the question.

## 1. Install the OMP bridge

The bridge is an OMP extension. From a checkout, build it first; then copy it into OMP's extensions directory:

```sh
bun run --cwd integrations/omp-extension build   # from a checkout only
ompm install-extension          # asks before copying; --yes to skip the prompt
```

It lands in `~/.omp/agent/extensions/omp-mobile-bridge.js`, and OMP loads it into every **new** OMP process (no
trust prompt). OMP processes that were already running do not have it; see
[Bridge versions](#6-bridge-versions-upgrades-rollback-removal).

If your OMP uses another agent directory, install the bridge there with `--target` (the full file path):

```sh
ompm install-extension --target ~/.omp/profiles/<name>/agent/extensions/omp-mobile-bridge.js   # omp --profile <name>
ompm install-extension --target "$PI_CODING_AGENT_DIR/extensions/omp-mobile-bridge.js"          # PI_CODING_AGENT_DIR set
```

**OMP compatibility.** OMP 19.0 is the oldest release supported. In an older OMP the bridge stays off and writes one
line saying so to `bridge-<pid>.log`; `install-extension` warns when the `omp` on your `PATH` is that old, and a
launch from the phone that fails names it. From 19.0 on there is no version gate. At every session start the
bridge checks the OMP APIs and the ask schema it actually uses, separately for answering questions and for session
commands. A missing piece turns off only that feature, with the reason "OMP <version>: <surface> missing; update
the bridge". Answering questions also requires an interactive terminal session with OMP's `ask` tool enabled. Tool
approvals are terminal-only.

`$OMP_MOBILE_HOME/hosts/bridge-<pid>.log` records the result as a `self-check {…}` line at each session start. If
something is missing, answer in the terminal until a compatible bridge is installed.

## 2. Start the companion

Foreground (Ctrl+C stops it):

```sh
ompm serve                      # http://127.0.0.1:47831, loopback only
```

Or as a LaunchAgent that starts at login and restarts if it exits:

```sh
ompm install-service                                 # Homebrew: runs `ompm serve` (asks first)
ompm install-service --sha "$(git rev-parse HEAD)"   # checkout: builds that commit, writes the LaunchAgent, starts it
ompm uninstall-service                               # stops it and deletes the plist (asks first)
```

From a checkout, the service runs a release built from a commit, never your working tree. The build exports the commit from git's
objects into a scratch directory, installs dependencies from that commit's lockfile, bundles the companion into
`$OMP_MOBILE_HOME/companion/releases/<sha>/companion.js` and deletes the scratch directory. The LaunchAgent
(`~/Library/LaunchAgents/dev.omp.mobile.companion.plist`) runs `<bun> <that bundle> serve` with
`PATH` = `~/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` and the current
`OMP_MOBILE_HOME`. A restart (`launchctl kickstart -k gui/$(id -u)/dev.omp.mobile.companion`) reruns the same
release, whatever the checkout holds; deploy a new companion by running `install-service` again. If `omp` or `tmux`
is installed somewhere outside that `PATH`, set `launch.ompPath` (section 4) or link it into one of those
directories.

Logs: `$OMP_MOBILE_HOME/companion/service.{out,err}.log`, plus the structured `companion.log`. Run
`install-service` again after changing `OMP_MOBILE_HOME`.

`ompm status` prints the live OMP sessions and tmux sessions the companion sees.

**A second companion** (a test setup next to your everyday one) needs its own `OMP_MOBILE_HOME` and port; plain
`serve` fails with "Failed to start server. Is port 47831 in use?" while the first one runs:

```sh
export OMP_MOBILE_HOME=/tmp/ompm-test
ompm serve --port 47861
ompm pair --base-url http://127.0.0.1:47861      # in another shell with the same OMP_MOBILE_HOME
```

Run it in the foreground only: the LaunchAgent label is shared, so `install-service` or `uninstall-service` from
the second home replaces or removes your everyday service. Pairing the phone with it revokes the phone on the first
companion (the app asks first). An OMP registers with the companion whose `OMP_MOBILE_HOME` it was started with.

## 3. Get the app and pair the phone

### Simulator

Building the app needs a checkout of this repository with `bun install` done.

```sh
scripts/ios-build.sh <simulator-udid> Release     # builds, installs and launches; `xcrun simctl list devices` shows UDIDs
ompm pair                                         # one-time code (5 minutes, single use) + ompmobile://pair link
xcrun simctl openurl booted "<the printed link>"
```

### Physical iPhone

The companion only listens on 127.0.0.1. Tailscale Serve publishes it to your tailnet, and only your tailnet, at
`https://<mac>.<tailnet>.ts.net`.

1. Install the app. With TestFlight installed on the phone, open
   [testflight.apple.com/join/zGubPubf](https://testflight.apple.com/join/zGubPubf) on the phone and accept. A
   beta build stops opening 90 days after it was uploaded; TestFlight offers the newer one.

   Or build it yourself, with the phone connected by USB and unlocked:

   ```sh
   scripts/ios-device.sh <APPLE_TEAM_ID>
   ```

   The first build asks Xcode to register the phone and create a development certificate, so Xcode must be signed
   in (Settings → Accounts) with an Apple ID on that team, and the phone needs Developer Mode (Settings → Privacy &
   Security). A free personal team works; its builds stop opening after 7 days. Do not run this while
   `scripts/ios-build.sh` is running, or the other way round: both regenerate `apps/ios/ios`. More detail is in
   [apps/ios/README.md](../apps/ios/README.md). Your own build and the TestFlight one are the same app to iOS:
   installing one replaces the other.

2. Publish the companion and pair:

   ```sh
   ompm tailscale-serve            # checks Tailscale, MagicDNS and HTTPS certificates, then runs
                                   #   tailscale serve --bg --https=443 http://127.0.0.1:47831
                                   # and prints the https URL (--port N if the companion runs elsewhere)
   ompm pair --base-url https://<mac>.<tailnet>.ts.net --qr
   ```

   Scan the QR code with the iPhone camera, or open the printed link on the phone. If neither works, type the code
   and the URL into the app's pairing screen.

`tailscale-serve` exits 2 without changing anything when the tailnet is not ready, and prints the step to take:
HTTPS certificates off → [admin console](https://login.tailscale.com/admin/dns) → DNS → **HTTPS Certificates** →
Enable HTTPS; no MagicDNS name → same page → **MagicDNS** → Enable. Run it again afterwards. It exits 1 when
Tailscale is not installed or not running. The certificate check runs `tailscale cert` with its output discarded,
so no files are written. Undo with `tailscale serve --https=443 off`.

**Origin check.** The companion refuses WebSocket upgrades whose `Origin` does not match the `Host` they were sent
to. Tailscale Serve preserves `Host`, so this normally just works. If pairing succeeds but the app then cannot
connect (the upgrade is answered 403 `forbidden` and `companion.log` shows `ws.origin-rejected`), allow the URL
explicitly:

```sh
ompm serve --allow-origin https://<mac>.<tailnet>.ts.net
```

The origin is stored in `$OMP_MOBILE_HOME/companion/config.json` (`allowedOrigins`) and read on every upgrade, so
it persists and the LaunchAgent picks it up too. With the LaunchAgent already running, that command stores the
origin and then fails to bind the port; the running service applies it on the next connection.

`ompm devices` lists paired phones. `ompm revoke <deviceId>` cuts one off (asks first; open connections close
within a second).

## 4. Add projects

The phone can only list sessions for, and launch OMP in, directories you allow:

```sh
ompm projects add ~/code/my-app --name "My App"   # stored as its canonical path
ompm projects list
ompm projects remove ~/code/my-app
```

Projects live in `$OMP_MOBILE_HOME/companion/config.json`, created with defaults on the first `serve`. Changes
apply without restarting `serve`, except `launch.tmuxSocket`:

| Key | Default | Meaning |
| --- | --- | --- |
| `projects` | `[]` | `{name, cwd}` entries (use the CLI) |
| `launch.ompPath` | `"omp"` | OMP executable, resolved on the companion's `PATH` |
| `launch.extraArgs` | `[]` | Appended to every launch, e.g. `["--profile", "work"]` |
| `launch.env` | `{}` | Extra environment for a launched OMP (`OMP_MOBILE_HOME` is always set to the companion's) |
| `launch.tmuxSocket` | `null` | `tmux -L` server for terminals and launches; `null` is your default server (read when `serve` starts; `serve --tmux-socket` overrides) |
| `launch.extensionCheck` | `true` | Refuse to launch when the bridge is not installed in the agent directory the launched OMP will use |
| `sessionsDir` | `null` | OMP sessions root; `null` is `~/.omp/agent/sessions` (or `$XDG_DATA_HOME/omp/sessions` when that exists) |
| `allowedOrigins` | `[]` | Extra WebSocket origins accepted besides the connection's own; add with `serve --allow-origin` |

### What the phone may read

The app opens files that a conversation names through `GET /v1/files` ([protocol](PROTOCOL.md)). Any paired device
may read; there is no separate permission. What it may read:

- **Inside your home directory, a project, or a live session's folder.** A file is served only when its real path
  (symlinks followed) is under your home directory, a configured project or a live OMP's working directory.
  `/etc/hosts`, other users' files and anything a symlink points to outside those are refused.
- **Never credentials.** Whatever the root, the companion does not serve anything at or under `~/.ssh`, `~/.gnupg`,
  `~/.aws`, `~/.azure`, `~/.config/gh`, `~/.config/gcloud`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`,
  `~/.pypirc`, `~/.omp-mobile` (pairings) or `~/Library/Keychains`; OMP's credential files (`agent.db`, `auth*`,
  `config.yml`, `settings.json`, `models.*`, `mcp.json`) outside its `sessions/` directories; or, anywhere, ssh
  keys (`id_*` without an extension), `*.pem`, `*.key`, `*.p12`, `*.pfx`, keychains and `.env` / `.env.*` (the
  `.example`, `.sample`, `.template` and `.dist` templates excepted). The check runs on the path as written and as
  resolved, and before the file's existence is looked up, so an absent file there is refused the same way. The
  phone says "This file is private on the Mac".
- **OMP's `local://` plan files** are read from the session's own `local/` directory, and only from there.
- **Text only.** A file that is not valid UTF-8 text (most PDFs, images, databases) is reported as binary and its
  content is not sent. Text is capped at 1 MiB per read.
- `companion.log` records each read as `files.read` with the device, the outcome and the size, never the path or
  the content.

**Every other text file under your home directory is readable by a paired phone**: notes, exports, shell history,
other repositories, configuration files that are not on the list above. A list of excluded places is a second line
of defence, not a first: keep secrets in the excluded places, and revoke a lost phone at once
(`ompm revoke <deviceId>`).

## 5. Launch OMP from the phone

For a project, the phone offers **New** (`omp --cwd <cwd>`), **Continue** (`omp --cwd <cwd> -c`, the most recent
session there) and **Resume** a saved session from the project's list (`omp --cwd <cwd> --resume <file>`).

The companion starts OMP in a new detached tmux session `omp-<project>-<n>` (120×40) and waits up to 20 s for its
bridge to register. OMP is `exec`ed, so the tmux session closes when OMP exits. Watch or type on the Mac with
`tmux attach -t omp-<project>-<n>`; the phone shows the same session as that conversation's terminal.

Refusals:

| Error | Meaning |
| --- | --- |
| `409 extension-not-installed` | Do section 1. The error names the path it checked and the `--target` to install there. |
| `409 already-live` | Another launch for that project is still starting, or the chosen session is already open in a live OMP. |
| `504 launch-timeout` | The bridge never registered. The error includes the last 20 lines of the terminal, and the tmux session is closed. |

## 6. Bridge versions, upgrades, rollback, removal

An OMP that was already running before section 1, or started with `--no-extensions`, has no bridge: it is not
listed as a session and the phone cannot read or prompt it. If it runs in tmux it still appears in the phone's
**Terminals** list as a plain tmux session, which you can attach to and type into.

To bring it under the bridge, restart it once the bridge is installed:

1. Quit that OMP (`/exit` or `/quit`). Its conversation is saved.
2. Start it again: `omp -c` in the same directory continues that session (inside tmux, so the phone also gets its
   terminal). Or, on the phone, open the project and **Resume** the session from its list.

Resume a session only after the old OMP has exited: without a bridge the companion cannot tell that it is still
open.

The companion speaks one bridge protocol version. A running OMP with a different bridge is not listed as a session
(its tmux session still appears under Terminals) and is logged once as `host.bridge-unsupported` in
`companion.log`.

### "This session's bridge or companion is a different version"

The phone says this when a message from the companion, or through it from an OMP's bridge, does not match what the
app expects. Usually an older bridge is still loaded in a running OMP, or the companion is older than the app.
Waiting does not fix it:

1. Rebuild and reinstall the bridge (section 1). A running OMP keeps the bridge it started with, so restart that
   OMP as above.
2. Restart the companion: stop and start `ompm serve`, or for the LaunchAgent run `install-service` again with the
   commit you are on.
3. On the phone, pull to refresh on Home and open the session again (a restarted OMP is listed as a new session).

The companion also checks what it sends and what a bridge sends it. A field or transcript item that a newer OMP
made unreadable is left out, or replaced by a "could not show" notice, instead of failing the whole list or
conversation. `companion.log` records it once per session as `wire.repaired` or `wire.dropped`, naming the message
type and field path, never content. A `wire.*` line means this OMP produces something `packages/contracts` does not
describe yet; see "Wire guard" in [PROTOCOL.md](PROTOCOL.md).

### Upgrading

A running OMP keeps the bridge it started with. Installing a bridge never restarts or changes running OMPs; only
OMPs started afterwards load the new file. `ompm install-extension` lists every live OMP whose bridge differs from
the file it just installed, with its state; restart each one once it is idle.

1. `git pull`, then `bun install`.
2. `bun run --cwd integrations/omp-extension build && ompm install-extension --yes` (add `--target` as in section
   1 for another agent directory).
3. Install the new app build on the phone: update it in TestFlight, or `scripts/ios-device.sh` (section 3) for
   your own build. **Do this before step 4**: the app reads the companion's messages strictly, so a companion
   that sends a field the app does not know yet breaks the older app.
4. Restart the companion: for the LaunchAgent, `ompm install-service --sha "$(git rev-parse HEAD)"`; otherwise stop
   and start `ompm serve`. OMP sessions and tmux keep running, and the phone reconnects within a few seconds.
5. Restart an OMP only when you want it on the new bridge.

### Rolling back

1. `git checkout <previous commit>`, then `bun install`.
2. Rebuild and reinstall the bridge as in Upgrading step 2.
3. Reinstall the app build from that commit, then restart the companion, in that order.
4. OMPs started while the newer bridge was installed keep it until they restart. Their conversations are not
   affected.

To see which bridge an OMP runs: `companion.log` shows `host.connected` with `bridgeVersion`
`0.1.0+<first 8 hex digits of the SHA-256 of the file that OMP loaded>`. Compare with the installed file:
`shasum -a 256 ~/.omp/agent/extensions/omp-mobile-bridge.js | cut -c1-8`.

### Homebrew: upgrade, go back, remove

Upgrading from 0.1.0 to 0.1.1 was done once, on one Mac, through steps 2 and 3; step 4 and going back have not
been exercised. The steps follow from how the pieces work:

1. Update the app on the phone first, as in Upgrading step 3.
2. `brew upgrade omp-mobile`, then `ompm version`.
3. `ompm install-extension --yes` writes the new binary's bridge; OMPs started afterwards load it.
4. `launchctl kickstart -k gui/$(id -u)/dev.omp.mobile.companion` restarts the service on the new binary. The
   LaunchAgent points at Homebrew's stable link, so it does not need installing again.

To go back, install the formula of the earlier release from the tap's history, then repeat steps 3 and 4:

```sh
cd "$(brew --repository henrysouchien/omp-mobile)" && git log --oneline -- Formula/omp-mobile.rb
git checkout <commit of the earlier formula> && brew reinstall omp-mobile
```

To remove: do "Removing OMP Mobile" below, then `brew uninstall omp-mobile` and
`brew untap henrysouchien/omp-mobile`. Homebrew leaves tmux installed.

### Removing OMP Mobile

1. While the companion still runs, revoke the phone: in the app, Settings → **Revoke this device**, or
   `ompm devices` and then `ompm revoke <deviceId>` for each.
2. `ompm uninstall-service` (or stop `ompm serve`), and `tailscale serve --https=443 off` if you published it.
3. `rm ~/.omp/agent/extensions/omp-mobile-bridge.js`, plus any copy you installed with `--target`. Running OMPs
   keep working; new ones start without the bridge.
4. `rm -rf ~/.omp-mobile` (or your `$OMP_MOBILE_HOME`): pairings, settings and logs.

## 7. What the companion changes on your Mac

- Files only under `$OMP_MOBILE_HOME`, the one bridge file in OMP's extensions directory, and, if you install the
  service, one LaunchAgent plist.
- tmux: only session-scoped options (`mouse` while a phone is attached, restored on detach). It never sets a global
  option, and its test suite fails if any tmux command it issues sets a global or untargeted option.
- Tailscale: nothing unless you run `ompm tailscale-serve`, which runs the one `tailscale serve` command shown in
  section 3.
