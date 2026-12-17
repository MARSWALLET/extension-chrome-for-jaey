import { describe, expect, it } from "vitest";
import { decodeQuotedPrintable, parseRawMimeEmail } from "./mime.js";

describe("MIME email parser", () => {
  it("decodes quoted-printable HTML emails cleanly", () => {
    const raw = [
      "From: Hugging Face <noreply@huggingface.co>",
      "Subject: Access token expiring",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      '<html><body><div style=3D"color: #222;"><p>Hi Saheed,</p><p>Token expires= ',
      'soon at <a href=3D"https://hf.co/settings/tokens">hf.co</a>.</p></div></body></html>',
    ].join("\r\n");

    const parsed = parseRawMimeEmail(raw);
    expect(parsed.htmlBody).toContain('style="color: #222;"');
    expect(parsed.htmlBody).toContain('href="https://hf.co/settings/tokens"');
    expect(parsed.htmlBody).not.toContain("=3D");
    expect(parsed.plainBody).toContain("Hi Saheed");
    expect(parsed.plainBody).not.toContain("<div");
  });

  it("extracts both plain and html parts from multipart/alternative", () => {
    const raw = [
      'Content-Type: multipart/alternative; boundary="b123"',
      "",
      "--b123",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello plain world",
      "--b123",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Hello <strong>HTML</strong> world</p>",
      "--b123--",
    ].join("\r\n");

    const parsed = parseRawMimeEmail(raw);
    expect(parsed.plainBody).toBe("Hello plain world");
    expect(parsed.htmlBody).toBe("<p>Hello <strong>HTML</strong> world</p>");
  });

  it("decodes UTF-8 quoted-printable sequences", () => {
    expect(decodeQuotedPrintable("Hello =E2=80=94 world=\r\n!")).toBe("Hello — world!");
  });
});
