import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import {
  appendPdfPage,
  createPdfBuffer,
  ensurePdfName,
  extractPdfPages,
  fillPdfForm,
  getPdfPageCount,
  listPdfFormFields,
  mergePdfBuffers,
  removePdfPages,
  rotatePdfPages,
  stampPdfImage,
  stampPdfText,
} from "./pdf.js";

// Valid 1x1 transparent PNG
const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

describe("pdf utilities", () => {
  it("creates a rich PDF with tables, quotes, themes, metadata, and signature block", async () => {
    const buf = await createPdfBuffer(
      "Q4 Invoice — “Summary”",
      [
        "# Line Items",
        "| Item | Qty | Total |",
        "| --- | --- | --- |",
        "| Consulting | 10 | $1,500 |",
        "| Support | 1 | $500 |",
        "> Payment due within 14 days.",
        "- Revenue grew 22% year-over-year",
        "---",
        "Everything is looking great… let’s keep going!",
      ],
      {
        subtitle: "Prepared for Acme Corp",
        meta: { "Invoice #": "INV-2026-01", Date: "2026-12-13" },
        theme: "blue",
        pageSize: "a4",
        footer: "Confidential · Personal Browser Agent",
        signature: {
          imageBuffer: SAMPLE_PNG,
          imageMimeType: "image/png",
          signerName: "Saheed Suleiman",
          signerTitle: "Founder",
          date: "2026-12-13",
        },
      },
    );
    expect(buf.byteLength).toBeGreaterThan(1000);
    expect(await getPdfPageCount(buf)).toBe(1);

    const signed = await stampPdfImage({
      existing: buf,
      imageBuffer: SAMPLE_PNG,
      imageMimeType: "image/png",
      caption: "Signed electronically",
    });
    expect(await getPdfPageCount(signed)).toBe(1);
  });

  it("appends pages, stamps text, merges, extracts, removes, and rotates pages", async () => {
    const a = await createPdfBuffer("Doc A", ["First document"]);
    const b = await createPdfBuffer("Doc B", ["Second document"]);

    const appended = await appendPdfPage(a, ["## Appendix", "Added notes"]);
    expect(await getPdfPageCount(appended)).toBe(2);

    const stamped = await stampPdfText({ existing: appended, text: "CONFIDENTIAL", pageIndex: 0 });
    expect(await getPdfPageCount(stamped)).toBe(2);

    const merged = await mergePdfBuffers([stamped, b]);
    expect(await getPdfPageCount(merged)).toBe(3);

    const extracted = await extractPdfPages(merged, [2, 0]);
    expect(await getPdfPageCount(extracted)).toBe(2);

    const removed = await removePdfPages(merged, [1]);
    expect(await getPdfPageCount(removed)).toBe(2);

    const rotated = await rotatePdfPages(b, [0], 90);
    const loaded = await PDFDocument.load(rotated);
    expect(loaded.getPage(0).getRotation().angle).toBe(90);
  });

  it("lists and fills AcroForm fields", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const form = doc.getForm();
    const nameField = form.createTextField("full_name");
    nameField.addToPage(page, { x: 40, y: 300, width: 200, height: 24 });
    const agreeField = form.createCheckBox("agree");
    agreeField.addToPage(page, { x: 40, y: 260, width: 16, height: 16 });
    const raw = Buffer.from(await doc.save());

    const fields = await listPdfFormFields(raw);
    expect(fields.map((f) => f.name)).toEqual(["full_name", "agree"]);

    const filled = await fillPdfForm(raw, { full_name: "Ada Lovelace", agree: "true", nonexistent: "x" });
    expect(filled.filled).toEqual(["full_name", "agree"]);
    expect(filled.missing).toEqual(["nonexistent"]);

    const after = await listPdfFormFields(filled.buffer);
    expect(after.find((f) => f.name === "full_name")?.value).toBe("Ada Lovelace");
    expect(after.find((f) => f.name === "agree")?.value).toBe(true);
  });

  it("normalizes pdf file names", () => {
    expect(ensurePdfName("invoice")).toBe("invoice.pdf");
    expect(ensurePdfName("Report.PDF")).toBe("Report.PDF");
  });
});
