import { describe, expect, it } from "vitest";
import { buildOtpAuthUri, generateTotpCode, parseOtpAuthUri } from "./totp.js";
import { generateQrPngBuffer, scanQrFromImageBuffer } from "../files/qr.js";

describe("TOTP authenticator and QR helpers", () => {
  it("matches official RFC 6238 SHA1 test vector at T=59s", () => {
    // RFC 6238 test secret "12345678901234567890" in Base32 = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const res = generateTotpCode({
      secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      digits: 8,
      period: 30,
      algorithm: "SHA1",
      nowMs: 59_000,
    });
    expect(res.code).toBe("94287082");
    expect(res.secondsRemaining).toBe(1);
  });

  it("parses and rebuilds Google Authenticator otpauth:// URIs", () => {
    const uri = buildOtpAuthUri({
      issuer: "GitHub",
      accountName: "saheed@example.com",
      secret: "JBSWY3DPEHPK3PXP",
    });
    expect(uri).toContain("otpauth://totp/GitHub:saheed%40example.com?");
    const parsed = parseOtpAuthUri(uri);
    expect(parsed.issuer).toBe("GitHub");
    expect(parsed.accountName).toBe("saheed@example.com");
    expect(parsed.secret).toBe("JBSWY3DPEHPK3PXP");
    expect(parsed.digits).toBe(6);
    expect(parsed.period).toBe(30);
  });

  it("generates a QR PNG and scans it back accurately", async () => {
    const uri = "otpauth://totp/GitHub:saheed?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";
    const png = await generateQrPngBuffer(uri, 320);
    expect(png.byteLength).toBeGreaterThan(200);

    const decoded = await scanQrFromImageBuffer(png);
    expect(decoded.found).toBe(true);
    if (decoded.found) {
      expect(decoded.data).toBe(uri);
    }
  });
});
