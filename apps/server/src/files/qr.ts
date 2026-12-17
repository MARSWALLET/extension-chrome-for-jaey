import { Jimp } from "jimp";
import jsQRMod from "jsqr";
import QRCode from "qrcode";

const decodeQr = (
  (jsQRMod as unknown as { default?: typeof jsQRMod.default }).default ??
  (jsQRMod as unknown as typeof jsQRMod.default)
);

export async function scanQrFromImageBuffer(
  input: Buffer,
): Promise<{ found: true; data: string } | { found: false }> {
  const img = await Jimp.fromBuffer(input);

  // Downscale huge images so jsQR is fast and reliable
  const maxDim = 1600;
  if (img.width > maxDim || img.height > maxDim) {
    const scale = Math.min(maxDim / img.width, maxDim / img.height);
    img.resize({
      w: Math.max(1, Math.round(img.width * scale)),
      h: Math.max(1, Math.round(img.height * scale)),
    });
  }

  const bitmap = img.bitmap;
  const rgba = new Uint8ClampedArray(bitmap.data.buffer, bitmap.data.byteOffset, bitmap.data.byteLength);
  const result = decodeQr(rgba, bitmap.width, bitmap.height, { inversionAttempts: "attemptBoth" });
  if (result?.data) {
    return { found: true, data: result.data };
  }

  // Fallback: boost contrast slightly and retry (helps on faint camera photos)
  img.greyscale().contrast(0.35);
  const b2 = img.bitmap;
  const rgba2 = new Uint8ClampedArray(b2.data.buffer, b2.data.byteOffset, b2.data.byteLength);
  const retry = decodeQr(rgba2, b2.width, b2.height, { inversionAttempts: "attemptBoth" });
  if (retry?.data) {
    return { found: true, data: retry.data };
  }

  return { found: false };
}

export async function generateQrPngBuffer(text: string, width = 360): Promise<Buffer> {
  const clean = text.trim();
  if (!clean) {
    throw new Error("QR code text cannot be empty.");
  }
  const safeWidth = Math.min(1024, Math.max(160, Math.round(width)));
  return QRCode.toBuffer(clean, {
    type: "png",
    width: safeWidth,
    margin: 2,
    errorCorrectionLevel: "M",
  });
}
