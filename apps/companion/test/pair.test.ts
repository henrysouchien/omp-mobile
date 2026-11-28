import { describe, expect, test } from "bun:test";
import { pairingInstructions, pairingLink } from "../src/pair";

const opts = { code: "K7QX-94MP", expiresAt: "2026-09-27T12:05:00.000Z", baseUrl: "https://mac.tailnet.ts.net" };

describe("pair output", () => {
  test("the deep link carries the base URL and code URL-encoded, as the app parses them", () => {
    const link = new URL(pairingLink("http://127.0.0.1:47831", "AB&C D"));
    expect(link.protocol).toBe("ompmobile:");
    expect(link.searchParams.get("baseUrl")).toBe("http://127.0.0.1:47831");
    expect(link.searchParams.get("code")).toBe("AB&C D");
  });

  test("--qr adds a QR block below the link and repeats the plain code for typing", () => {
    const link = pairingLink(opts.baseUrl, opts.code);
    const plain = pairingInstructions({ ...opts, qr: false });
    expect(plain).toContain(`Pairing code: ${opts.code}`);
    expect(plain).toContain(`${link}\n`);
    expect(plain).not.toMatch(/[▀▄█]/);

    const withQr = pairingInstructions({ ...opts, qr: true });
    expect(withQr.startsWith(plain.trimEnd())).toBe(true);
    const qrLines = withQr.split("\n").filter((line) => /[▀▄█]/.test(line));
    // A version ≥4 QR (this link is ~80 bytes): at least 33 modules + quiet zone, two module rows per text line.
    expect(qrLines.length).toBeGreaterThanOrEqual(17);
    expect(new Set(qrLines.map((line) => line.length)).size).toBe(1);
    expect(withQr.trimEnd().endsWith(`Code (to type instead): ${opts.code}`)).toBe(true);
  });
});
