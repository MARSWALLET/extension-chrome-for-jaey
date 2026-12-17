import { describe, expect, it } from "vitest";
import { Jimp, JimpMime } from "jimp";
import { createPdfBuffer } from "./pdf.js";
import {
  compressImageBuffer,
  compressPdfBuffer,
  createZipBuffer,
  ensureZipName,
  extractZipBuffer,
} from "./archive.js";

describe("archive and compression helpers", () => {
  it("zips and unzips multiple files safely with duplicate name handling", () => {
    const zip = createZipBuffer([
      { name: "report.txt", content: Buffer.from("Hello world") },
      { name: "../report.txt", content: Buffer.from("Second copy") },
      { name: "data.json", content: Buffer.from('{"ok":true}') },
    ]);

    expect(zip.byteLength).toBeGreaterThan(20);
    expect(ensureZipName("bundle")).toBe("bundle.zip");

    const extracted = extractZipBuffer(zip);
    expect(extracted).toHaveLength(3);
    const names = extracted.map((f) => f.name).sort();
    expect(names).toEqual(["data.json", "report-2.txt", "report.txt"]);
    expect(extracted.find((f) => f.name === "data.json")?.mimeType).toBe("application/json");
  });

  it("resizes and compresses an image to JPEG", async () => {
    const img = new Jimp({ width: 800, height: 600, color: 0x336699ff });
    const png = Buffer.from(await img.getBuffer(JimpMime.png));

    const res = await compressImageBuffer(png, {
      format: "jpeg",
      quality: 65,
      maxWidth: 400,
    });

    expect(res.mimeType).toBe("image/jpeg");
    expect(res.width).toBe(400);
    expect(res.height).toBe(300);
    expect(res.compressedBytes).toBeGreaterThan(0);
  });

  it("optimizes a PDF buffer and preserves page count", async () => {
    const pdf = await createPdfBuffer("Sample Doc", ["Paragraph one.", "Paragraph two."]);
    const res = await compressPdfBuffer(pdf);
    expect(res.pageCount).toBe(1);
    expect(res.compressedBytes).toBeLessThanOrEqual(res.originalBytes);
  });
});
