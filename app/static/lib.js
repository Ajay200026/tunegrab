/** Pure helpers and image/PDF building blocks. Everything runs in the browser. */

/** The message is safe to show to the visitor. */
export class Friendly extends Error {}

export const MAX_PIXELS = 16_000_000; // Safari on iPhone refuses larger canvases

export const size = (bytes) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
export const stem = (name) => name.replace(/\.[^.]+$/, "") || "file";

/** "1-3, 5" -> [0, 1, 2, 4] */
export function parsePages(text, count) {
  const pages = [];
  for (const part of text.split(",").map((p) => p.trim()).filter(Boolean)) {
    const match = part.match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
    if (!match) throw new Friendly(`"${part}" isn't a page number. Write pages like 1-3, 5.`);
    const from = Number(match[1]), to = Number(match[2] ?? match[1]);
    if (from < 1 || to < from || to > count) throw new Friendly(`This PDF has pages 1 to ${count}. Check "${part}".`);
    for (let page = from; page <= to; page++) if (!pages.includes(page - 1)) pages.push(page - 1);
  }
  if (!pages.length) throw new Friendly("Enter the pages you want, like 1-3, 5.");
  return pages;
}

export function makeCanvas(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

export async function openImage(file) {
  try {
    return await createImageBitmap(file); // applies the photo's rotation
  } catch {
    const heic = /\.hei[cf]$/i.test(file.name) ? " iPhone HEIC photos open in Safari but not in most other browsers." : "";
    throw new Friendly(`Can't open "${file.name}" as an image.${heic}`);
  }
}

/** Draw at the given scale, shrinking in halves so small results stay sharp. */
export function draw(image, scale = 1, background) {
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (image.width * image.height)));
  const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  let source = image;
  while (source.width > width * 2 && source.height > height * 2 && source.width * source.height / 4 <= MAX_PIXELS) {
    const half = makeCanvas(source.width / 2, source.height / 2);
    half.getContext("2d").drawImage(source, 0, 0, half.width, half.height);
    source = half;
  }
  const canvas = makeCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.imageSmoothingQuality = "high";
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(source, 0, 0, width, height);
  return canvas;
}

export async function toBlob(canvas, type, quality) {
  const blob = await new Promise((done) => canvas.toBlob(done, type, quality));
  if (!blob) throw new Friendly("Your device ran out of memory. Try a smaller file.");
  if (blob.type !== type) throw new Friendly("This browser can't save that format. Choose JPG or PNG.");
  return blob;
}

/** The best-looking JPG that is no bigger than `limit` bytes. */
export async function jpgUnder(image, limit) {
  let scale = 1;
  for (let attempt = 0; attempt < 14; attempt++) {
    const canvas = draw(image, scale, "#fff");
    const best = await toBlob(canvas, "image/jpeg", 0.95);
    if (best.size <= limit) return { blob: best, width: canvas.width, height: canvas.height };
    let low = 0.45, high = 0.95, found = await toBlob(canvas, "image/jpeg", low);
    if (found.size <= limit) {
      for (let step = 0; step < 6; step++) {
        const middle = (low + high) / 2;
        const blob = await toBlob(canvas, "image/jpeg", middle);
        if (blob.size <= limit) [low, found] = [middle, blob];
        else high = middle;
      }
      return { blob: found, width: canvas.width, height: canvas.height };
    }
    // Quality alone isn't enough, so use fewer pixels. Start again from what was really drawn.
    scale = (canvas.width / image.width) * Math.min(0.9, Math.sqrt(limit / found.size));
  }
  throw new Friendly("That size is too small for this photo. Choose a bigger one.");
}

/** A JPG with exactly the canvas's pixels, between `min` and `max` bytes. */
export async function jpgBetween(canvas, min, max, dpi) {
  let blob = await toBlob(canvas, "image/jpeg", 0.95);
  if (blob.size > max - 32) {
    let low = 0.1, high = 0.95;
    blob = await toBlob(canvas, "image/jpeg", low);
    if (blob.size > max - 32) throw new Friendly(`This photo can't fit under ${size(max)} at that size. Choose a bigger file size.`);
    for (let step = 0; step < 7; step++) {
      const middle = (low + high) / 2, attempt = await toBlob(canvas, "image/jpeg", middle);
      if (attempt.size <= max - 32) [low, blob] = [middle, attempt];
      else high = middle;
    }
  }
  return new Blob([finishJpg(new Uint8Array(await blob.arrayBuffer()), min, dpi)], { type: "image/jpeg" });
}

/** Record the print resolution, and pad with an invisible comment when a form demands a minimum size. */
export function finishJpg(bytes, min = 0, dpi = 0) {
  const jfif = bytes[2] === 0xff && bytes[3] === 0xe0 && String.fromCharCode(...bytes.subarray(6, 10)) === "JFIF";
  if (jfif && dpi) bytes.set([1, dpi >> 8, dpi & 255, dpi >> 8, dpi & 255], 13);
  let missing = min - bytes.length;
  if (missing <= 0) return bytes;
  const at = jfif ? 4 + (bytes[4] << 8 | bytes[5]) : 2;
  const parts = [];
  while (missing > 0) {
    const length = Math.min(65533, Math.max(1, missing - 4));
    const comment = new Uint8Array(length + 4).fill(32);
    comment.set([0xff, 0xfe, (length + 2) >> 8, (length + 2) & 255]);
    parts.push(comment);
    missing -= comment.length;
  }
  const result = new Uint8Array(bytes.length + parts.reduce((sum, part) => sum + part.length, 0));
  result.set(bytes.subarray(0, at));
  let offset = at;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  result.set(bytes.subarray(at), offset);
  return result;
}

/** Improve pixels in place. All settings run from 0 to 100 except `light` (-100 to 100). */
export function enhance({ data, width, height }, { auto, light, colour, sharp }) {
  const count = width * height;
  // Auto: stretch the brightness range, ignoring the darkest and brightest 0.5%.
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) histogram[(data[i] * 54 + data[i + 1] * 183 + data[i + 2] * 19) >> 8]++;
  const percentile = (share) => {
    let seen = 0;
    for (let value = 0; value < 256; value++) if ((seen += histogram[value]) > count * share) return value;
    return 255;
  };
  const strength = auto / 100;
  const black = Math.min(percentile(0.005), 90) * strength;
  const white = 255 - (255 - Math.max(percentile(0.995), 120)) * strength;
  const middle = Math.min(0.95, Math.max(0.05, (percentile(0.5) - black) / Math.max(1, white - black)));
  // Move the middle brightness part of the way towards 0.46.
  const autoGamma = Math.min(1.35, Math.max(0.5, Math.log(0.46) / Math.log(middle)));
  const gamma = (1 + (autoGamma - 1) * 0.7 * strength) * 2 ** (-light / 100);
  const curve = new Float32Array(256);
  for (let value = 0; value < 256; value++) {
    curve[value] = 255 * Math.min(1, Math.max(0, (value - black) / Math.max(1, white - black))) ** gamma;
  }

  const boost = colour / 100;
  const luma = new Float32Array(count);
  for (let i = 0, p = 0; p < count; i += 4, p++) {
    let r = curve[data[i]], g = curve[data[i + 1]], b = curve[data[i + 2]];
    const y = r * 0.213 + g * 0.715 + b * 0.072;
    const most = Math.max(r, g, b), saturation = most ? (most - Math.min(r, g, b)) / most : 0;
    const gain = 1 + boost * (1 - saturation); // vivid colours get less, so skin stays natural
    luma[p] = y;
    data[i] = y + (r - y) * gain;
    data[i + 1] = y + (g - y) * gain;
    data[i + 2] = y + (b - y) * gain;
  }

  if (sharp > 0 && width > 2 && height > 2) {
    // Unsharp mask on brightness only, skipping tiny differences so noise isn't amplified.
    const amount = (sharp / 100) * 1.8;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1, p = y * width + 1; x < width - 1; x++, p++) {
        const blur = (luma[p - width - 1] + luma[p - width + 1] + luma[p + width - 1] + luma[p + width + 1]
          + 2 * (luma[p - 1] + luma[p + 1] + luma[p - width] + luma[p + width]) + 4 * luma[p]) / 16;
        const detail = luma[p] - blur, strong = Math.abs(detail) - 1.5;
        if (strong <= 0) continue;
        const add = Math.sign(detail) * Math.min(30, strong * amount), i = p * 4;
        data[i] += add; data[i + 1] += add; data[i + 2] += add;
      }
    }
  }
}

// --- PDF ---

const pdfError = (error, file) => /password|encrypt/i.test(`${error?.name} ${error?.message}`)
  ? new Friendly(`"${file.name}" is locked with a password. Save an unlocked copy first, then try again.`)
  : new Friendly(`Can't read "${file.name}". It may be damaged, or not a PDF.`);

export const pdfLib = () => import("/vendor/pdf-lib.js");

/** Open for editing: merging and splitting keep text and quality. */
export async function editPdf(file) {
  const { PDFDocument } = await pdfLib();
  try {
    const pdf = await PDFDocument.load(await file.arrayBuffer());
    pdf.getPageCount();
    return pdf;
  } catch (error) {
    throw pdfError(error, file);
  }
}

/** Yield each page drawn on a white canvas: { canvas, number, count, width, height } (size in points). */
export async function* pdfPages(file, dpi) {
  const pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
  const base = new URL("/vendor/pdfjs/", location.href).href;
  const task = pdfjs.getDocument({
    data: await file.arrayBuffer(), cMapUrl: `${base}cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/`,
  });
  try {
    let pdf;
    try {
      pdf = await task.promise;
    } catch (error) {
      throw pdfError(error, file);
    }
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const { width, height } = page.getViewport({ scale: 1 });
      const scale = Math.min(dpi / 72, Math.sqrt(MAX_PIXELS / (width * height)));
      const canvas = makeCanvas(width * scale, height * scale);
      await page.render({ canvas, viewport: page.getViewport({ scale }) }).promise;
      yield { canvas, number, count: pdf.numPages, width, height };
      page.cleanup();
      canvas.width = canvas.height = 0; // free memory early on phones
    }
  } finally {
    await task.destroy();
  }
}

export const pdfBlob = async (pdf) => new Blob([await pdf.save()], { type: "application/pdf" });
