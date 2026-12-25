import { Friendly, draw, jpgBetween, makeCanvas, stem, toBlob } from "/lib.js";
import { choices, element, slider } from "/ui.js";

const INKS = { black: [15, 15, 20], blue: [20, 45, 140] };

export function setupSignature(image, file, page) {
  const source = draw(image, Math.min(1, 1400 / Math.max(image.width, image.height)), "#fff");
  const number = (name, label) => `<label class="text short">${label}<input name="${name}" type="number" min="20" max="3000" inputmode="numeric"></label>`;
  page.fields.innerHTML = slider("keep", "Keep faint strokes", 0, 100, 50)
    + choices("ink", "Ink colour", [["original", "As written"], ["black", "Black"], ["blue", "Blue"]], "original")
    + choices("size", "Size in pixels", [["140x60", "140 × 60"], ["300x100", "300 × 100"], ["413x177", "413 × 177 (3.5 × 1.5 cm)"]], "140x60")
    + number("width", "Or type a width") + number("height", "and a height")
    + choices("range", "File size", [["10-20", "10 to 20 KB"], ["0-50", "Under 50 KB"], ["0-100", "Under 100 KB"]], "10-20");
  const preview = makeCanvas(1, 1);
  preview.setAttribute("role", "img");
  preview.setAttribute("aria-label", "Preview of the cleaned signature");
  const problem = element("p", { role: "status" });
  page.fields.prepend(element("div", { className: "compare signature" }, preview, problem));

  const analysed = analyse(source);
  let cleaned;
  let last = "";
  function refresh() {
    const { keep, ink } = page.options();
    if (last === keep + ink) return;
    last = keep + ink;
    cleaned = extract(source, analysed, Number(keep), INKS[ink]);
    problem.textContent = cleaned ? "" : "No signature found. Try moving the slider, or take a clearer photo.";
    preview.hidden = !cleaned;
    if (!cleaned) return;
    preview.width = cleaned.width;
    preview.height = cleaned.height;
    preview.getContext("2d").drawImage(cleaned, 0, 0);
  }
  page.onChange(refresh);
  refresh();

  return async () => {
    refresh();
    if (!cleaned) throw new Friendly("No signature found. Try moving the slider, or take a clearer photo.");
    const options = page.options();
    if (!options.width !== !options.height) throw new Friendly("Type both a width and a height, or leave both empty.");
    const [width, height] = options.width ? [Number(options.width), Number(options.height)] : options.size.split("x").map(Number);
    const [min, max] = options.range.split("-").map((kb) => kb * 1024);
    const canvas = makeCanvas(width, height);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    const scale = Math.min((width * 0.92) / cleaned.width, (height * 0.88) / cleaned.height);
    const fitted = draw(cleaned, scale);
    context.drawImage(fitted, (width - fitted.width) / 2, (height - fitted.height) / 2);
    return [
      { name: `${stem(file.name)}-signature.jpg`, blob: await jpgBetween(canvas, min, max, 300), note: `${width} × ${height} pixels · for online forms` },
      { name: `${stem(file.name)}-signature.png`, blob: await toBlob(cleaned, "image/png"), note: "see-through background · for Word and PDF documents" },
    ];
  };
}

/** Brightness of every pixel, and of the paper around it, so shadows don't count as ink. */
function analyse(canvas) {
  const { width, height } = canvas;
  const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
  const luma = new Float32Array(width * height);
  for (let p = 0, i = 0; p < luma.length; p++, i += 4) luma[p] = data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
  const radius = Math.round(Math.max(width, height) / 20);
  let paper = average(luma, width, height, radius);
  // Average again without the ink, which would otherwise make the paper look darker near strokes.
  const filled = luma.map((value, p) => Math.max(value, paper[p] * 0.97));
  paper = average(filled, width, height, radius);
  return { luma, paper };
}

function average(values, width, height, radius) {
  const sums = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += values[y * width + x];
      sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1] + row;
    }
  }
  const result = new Float32Array(values.length);
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius) * (width + 1), bottom = Math.min(height, y + radius + 1) * (width + 1);
    const rows = (bottom - top) / (width + 1);
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius), right = Math.min(width, x + radius + 1);
      result[y * width + x] = (sums[bottom + right] - sums[bottom + left] - sums[top + right] + sums[top + left]) / (rows * (right - left));
    }
  }
  return result;
}

/** The ink alone on a transparent canvas, trimmed to the signature. Returns null if there is none. */
function extract(canvas, { luma, paper }, keep, ink) {
  const { width, height } = canvas;
  const threshold = 0.34 - 0.0028 * keep; // how much darker than the paper ink has to be
  const darkness = new Float32Array(luma.length);
  for (let p = 0; p < luma.length; p++) darkness[p] = 1 - luma[p] / Math.max(1, paper[p]);

  // Group touching ink pixels, to drop specks and anything entering from the photo's edge.
  const group = new Int32Array(luma.length);
  const groups = [null];
  const stack = [];
  for (let start = 0; start < luma.length; start++) {
    if (group[start] || darkness[start] < threshold) continue;
    const info = { size: 0, edge: false };
    groups.push(info);
    group[start] = groups.length - 1;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop(), x = p % width, y = (p - x) / width;
      info.size++;
      if (!x || !y || x === width - 1 || y === height - 1) info.edge = true;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (group[next] || darkness[next] < threshold) continue;
          group[next] = groups.length - 1;
          stack.push(next);
        }
      }
    }
  }
  const largest = (list) => list.reduce((most, info) => Math.max(most, info.size), 0);
  const all = groups.slice(1), inside = all.filter((info) => !info.edge);
  // Keep strokes that run off the photo only when there is no real signature inside it.
  const usable = largest(inside) >= Math.max(60, luma.length * 0.0004) ? inside : all;
  const smallest = Math.max(8, largest(usable) * 0.012);
  const kept = new Set(usable.filter((info) => info.size >= smallest));
  if (largest(usable) < 60) return null;

  let left = width, top = height, right = -1, bottom = -1;
  for (let p = 0; p < luma.length; p++) {
    if (!kept.has(groups[group[p]])) continue;
    const x = p % width, y = (p - x) / width;
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  left = Math.max(0, left - 3); top = Math.max(0, top - 3); right = Math.min(width - 1, right + 3); bottom = Math.min(height - 1, bottom + 3);

  const result = makeCanvas(right - left + 1, bottom - top + 1);
  const context = result.getContext("2d");
  const pixels = canvas.getContext("2d").getImageData(left, top, result.width, result.height);
  const { data } = pixels;
  const isKept = (x, y) => x >= 0 && y >= 0 && x < width && y < height && kept.has(groups[group[y * width + x]]);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const x = left + (p % result.width), y = top + Math.floor(p / result.width);
    // Include the soft edge right next to a stroke, for smooth outlines.
    const near = isKept(x, y) || isKept(x - 1, y) || isKept(x + 1, y) || isKept(x, y - 1) || isKept(x, y + 1);
    const alpha = near ? Math.min(1, Math.max(0, (darkness[y * width + x] - threshold * 0.5) / (threshold * 1.1))) : 0;
    for (let c = 0; c < 3; c++) data[i + c] = ink ? ink[c] : data[i + c] * 0.6; // pens photograph paler than they are
    data[i + 3] = alpha * 255;
  }
  context.putImageData(pixels, 0, 0);
  return result;
}
