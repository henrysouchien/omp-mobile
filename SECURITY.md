# Security

## Reporting a vulnerability

Please report privately through GitHub:
[Report a vulnerability](https://github.com/henrysouchien/omp-mobile/security/advisories/new).
Do not open a public issue for something that lets a third party read files, run commands or pair a device.

Include what you did, what happened, and the commit you tested. This is a community project maintained in spare
time: you will get an acknowledgement, but there is no guaranteed response time and no bounty. Fixes land on the
`main` branch; there are no maintained older versions.

## What this software can do

Read this before you install it. **A paired phone can type in a shell on your Mac** and read files under your home
directory. That is the purpose of the tool, so the security question is who can become a paired phone and what can
reach the companion.

## How access is limited

| Area | What the code does |
| --- | --- |
| Network | The companion listens on `127.0.0.1` and refuses to bind any other address. A physical phone reaches it through Tailscale Serve on your own tailnet, over HTTPS. |
| Pairing | `ompm pair` on the Mac prints a one-time code that expires after five minutes and works once; five wrong guesses cancel it. The phone exchanges it for a device token. Only SHA-256 hashes of codes and tokens are written to disk, and they are compared in constant time. |
| Devices | Each phone has its own token. `ompm devices` lists them; `ompm revoke <deviceId>` cuts one off and closes its open connections within a second. |
| Browsers | WebSocket upgrades whose `Origin` does not match the `Host` they were sent to are refused, unless you allowed that origin explicitly. |
| Files | A paired phone may read text files under your home directory, a configured project or a live session's folder, after symlinks are resolved, except a fixed list of credential locations and file types. Content that is not text is never sent, and reads are capped at 1 MiB. The exact list is in [docs/INSTALL.md](docs/INSTALL.md#what-the-phone-may-read). |
| Launching OMP | Only in directories you added with `ompm projects add`. |
| Terminal | A paired phone may attach to tmux sessions on the Mac and type in them. There is no narrower permission today: every paired device has it. |
| The bridge | It runs inside your OMP process with OMP's privileges, listens on a Unix socket readable only by your user under `~/.omp-mobile/hosts/`, and writes nothing outside `~/.omp-mobile`. It never refuses, delays or alters a tool call. |
| Logs | The file-read log line records the device, the outcome and the size, not the path or content. Other log lines can contain paths and error text, so read a log before you paste it into a public issue. |

## What you are trusting

- **Every device on your tailnet that can reach the Mac** can attempt to pair, but needs a current one-time code
  that only someone at the Mac can print.
- **A paired phone, and anyone who can unlock it.** The token is stored in the iOS keychain, available only while
  the phone is unlocked, and not included in backups to other devices. A lost phone should be revoked at once.
- **Tailscale**, for transport encryption and for keeping the service off the public internet.
- **OMP and the extensions you load into it.** The bridge is one more extension in that process.

## Not supported

- Exposing the companion by any route other than Tailscale Serve on your own tailnet: port forwarding, a reverse
  proxy on a public address, a public tunnel, Tailscale Funnel.
- Sharing one companion between people. A paired device acts as you.

## Known limits

These are known; they are not vulnerabilities to report:

- File reading covers the text files in your home directory, minus the exclusion list. That is by design: the app
  opens the files your sessions mention, wherever they are, and a paired phone has a terminal in any case.
- Terminal access cannot be withheld from an individual paired device.
- This model has not had an independent security review.
