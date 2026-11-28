import qrcode from "qrcode-terminal";

/** The deep link the iOS app registers (`ompmobile://pair?baseUrl=…&code=…`). */
export function pairingLink(baseUrl: string, code: string): string {
  return `ompmobile://pair?baseUrl=${encodeURIComponent(baseUrl)}&code=${encodeURIComponent(code)}`;
}

/** What `pair` prints: the code (typed on the phone), expiry, the deep link, and with `qr` the link as a terminal QR code. */
export function pairingInstructions(opts: { code: string; expiresAt: string; baseUrl: string; qr: boolean }): string {
  const link = pairingLink(opts.baseUrl, opts.code);
  const lines = [
    `Pairing code: ${opts.code}`,
    `Expires: ${new Date(opts.expiresAt).toLocaleTimeString()} (${opts.expiresAt}); single use.`,
    `Enter it in the app (base URL ${opts.baseUrl}) or open this link on the phone:`,
    link,
  ];
  if (opts.qr) {
    // `generate` hands the rendered block to the callback synchronously. `small` uses half-block characters.
    let block = "";
    qrcode.generate(link, { small: true }, (rendered) => {
      block = rendered;
    });
    lines.push("", "Or scan with the iPhone camera:", block, `Code (to type instead): ${opts.code}`);
  }
  return `${lines.join("\n")}\n`;
}
