# Privacy

OMP Mobile has no accounts and no servers of its own, and this project collects nothing from you.

- **Where your data goes.** The iPhone app talks only to the companion on your own Mac, at the address you paired
  it with, over your own Tailscale network. Transcripts, prompts, terminal input and output, and files you open
  travel between your phone and your Mac and nowhere else. Nothing is relayed through, or sent to, a service run by
  this project.
- **What the app stores on the phone.** The pairing (your Mac's address and a device token) in the iOS Keychain;
  unsent drafts and display preferences in the app's own storage. iOS can keep a Keychain entry after an app is
  deleted: revoking the phone (in the app's Settings, or `ompm revoke <deviceId>` on the Mac) makes the token
  worthless.
- **Analytics and tracking.** None. The app contains no analytics, advertising or crash-reporting SDK.
- **What the Mac side stores.** Pairings, settings and logs under `~/.omp-mobile` on your Mac. They stay on your
  Mac; [docs/INSTALL.md](docs/INSTALL.md) says how to remove them.
- **Apple and Tailscale.** If you install the app through TestFlight, Apple collects what TestFlight collects
  (for example crash reports and feedback you choose to send) under Apple's terms. Tailscale carries the traffic
  between your devices under Tailscale's terms. Neither is controlled by this project.

Questions: open an issue at https://github.com/henrysouchien/omp-mobile/issues.
