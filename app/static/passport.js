import { Friendly, draw, finishJpg, jpgBetween, makeCanvas, pdfBlob, pdfLib, stem, toBlob } from "/lib.js";
import { choices, element, slider } from "/ui.js";

const DPI = 300;
const pixels = (mm) => Math.round((mm / 25.4) * DPI);
/** `head` is the usual height of the head, chin to crown, as a share of the photo. */
const SIZES = {
  passport: { label: "35 × 45 mm", width: pixels(35), height: pixels(45), head: 0.76, print: true },
  square: { label: "2 × 2 inch", width: 600, height: 600, head: 0.6, print: true },
  small: { label: "25 × 35 mm", width: pixels(25), height: pixels(35), head: 0.72, print: true },
  form: { label: "200 × 230 pixels", width: 200, height: 230, head: 0.68 },
};
const PAPERS = { photo: [1200, 1800], a4: [2480, 3508] }; // 4 × 6 inch and A4

export function setupPassport(image, file, page) {
  page.fields.innerHTML = choices("size", "Photo size", Object.entries(SIZES).map(([key, { label }]) => [key, label]), "passport")
    + choices("range", "File size", [["any", "Any"], ["20-50", "20 to 50 KB"], ["0-100", "Under 100 KB"]], "any")
    + choices("paper", "Print on", [["photo", "4 × 6 inch photo paper"], ["a4", "A4"]], "photo")
    + "<p>Common uses: 35 × 45 mm for passports and many visas, 2 × 2 inch for US visas, 200 × 230 pixels for online exam forms. Rules change, so check the official instructions.</p>";
  const canvas = makeCanvas(1, 1);
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Your photo. Drag it, or use the arrow keys, to fit the head inside the oval.");
  const paper = page.fields.querySelector("[name=paper]").closest("fieldset");
  page.fields.prepend(element("div", { className: "compare crop" }, canvas,
    element("p", { textContent: "Drag and zoom until the head fills the oval, from chin to top of hair." })));
  canvas.closest("div").insertAdjacentHTML("beforeend", slider("zoom", "Zoom", 1, 5, 1, 0.01));
  const zoom = page.fields.querySelector("[name=zoom]");

  // The centre of the crop, as a share of the photo. Heads are usually above the middle.
  const centre = { x: 0.5, y: 0.42 };
  const chosen = () => SIZES[page.options().size];

  /** Draw the crop at any size, so the preview and the saved photo always match. */
  function crop(target) {
    const scale = Math.max(target.width / image.width, target.height / image.height) * Number(zoom.value);
    const half = { x: target.width / scale / image.width / 2, y: target.height / scale / image.height / 2 };
    centre.x = Math.min(1 - half.x, Math.max(half.x, centre.x));
    centre.y = Math.min(1 - half.y, Math.max(half.y, centre.y));
    const context = target.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, target.width, target.height);
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (centre.x - half.x) * image.width, (centre.y - half.y) * image.height,
      half.x * 2 * image.width, half.y * 2 * image.height, 0, 0, target.width, target.height);
    return scale;
  }

  let shown = 1;
  function refresh() {
    const { width, height, head, print } = chosen();
    paper.hidden = !print;
    canvas.height = 640;
    canvas.width = Math.round((640 * width) / height);
    shown = crop(canvas);
    const context = canvas.getContext("2d");
    const tall = 640 * head, top = 640 * Math.min(0.1, (1 - head) / 2);
    context.beginPath();
    context.ellipse(canvas.width / 2, top + tall / 2, tall * 0.36, tall / 2, 0, 0, Math.PI * 2);
    context.setLineDash([12, 9]);
    for (const [colour, line] of [["#0008", 5], ["#ffc845", 2.5]]) {
      context.strokeStyle = colour;
      context.lineWidth = line;
      context.stroke();
    }
  }
  page.onChange(refresh);
  const changed = () => zoom.dispatchEvent(new Event("input", { bubbles: true }));
  const move = (x, y) => { // in preview pixels
    centre.x -= x / shown / image.width;
    centre.y -= y / shown / image.height;
    changed();
  };

  const fingers = new Map();
  canvas.onpointerdown = (event) => { canvas.setPointerCapture(event.pointerId); fingers.set(event.pointerId, event); };
  canvas.onpointerup = canvas.onpointercancel = (event) => fingers.delete(event.pointerId);
  canvas.onpointermove = (event) => {
    const before = fingers.get(event.pointerId);
    if (!before) return;
    const ratio = canvas.width / canvas.getBoundingClientRect().width / fingers.size;
    const other = [...fingers.values()].find((finger) => finger.pointerId !== event.pointerId);
    if (other) { // pinch
      const gap = (finger) => Math.hypot(finger.clientX - other.clientX, finger.clientY - other.clientY) || 1;
      zoom.value = (Number(zoom.value) * gap(event)) / gap(before);
    }
    fingers.set(event.pointerId, event);
    move((event.clientX - before.clientX) * ratio, (event.clientY - before.clientY) * ratio);
  };
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoom.value = Number(zoom.value) * (event.deltaY < 0 ? 1.05 : 0.95);
    changed();
  }, { passive: false });
  canvas.onkeydown = (event) => {
    const step = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] }[event.key];
    if (step) { event.preventDefault(); move(...step); }
  };
  refresh();

  return async () => {
    const { width, height, label, print } = chosen();
    const { range, paper: paperName } = page.options();
    const photo = makeCanvas(width, height);
    // Shrink big photos in steps first, so the small result stays sharp.
    const scale = crop(photo);
    if (scale < 0.5) {
      const smaller = draw(image, Math.max(scale * 1.5, 0.02));
      const half = { x: width / scale / image.width / 2, y: height / scale / image.height / 2 };
      photo.getContext("2d").drawImage(smaller, (centre.x - half.x) * smaller.width, (centre.y - half.y) * smaller.height,
        half.x * 2 * smaller.width, half.y * 2 * smaller.height, 0, 0, width, height);
    }
    const [min, max] = range === "any" ? [0, Infinity] : range.split("-").map((kb) => kb * 1024);
    const blurry = scale > 1.3 ? " · the original is small, so this may look soft" : "";
    const name = `${stem(file.name)}-passport`;
    const results = [{ name: `${name}.jpg`, blob: await jpgBetween(photo, min, max, DPI), note: `one photo · ${label}${print ? ` · ${width} × ${height} pixels` : ""}${blurry}` }];
    if (!print) return results;

    const { sheet, count } = layOut(photo, PAPERS[paperName]);
    const picture = finishJpg(new Uint8Array(await (await toBlob(sheet, "image/jpeg", 0.95)).arrayBuffer()), 0, DPI);
    const paperLabel = paperName === "a4" ? "A4" : "4 × 6 inch";
    const { PDFDocument } = await pdfLib();
    const pdf = await PDFDocument.create();
    const size = [(sheet.width / DPI) * 72, (sheet.height / DPI) * 72];
    pdf.addPage(size).drawImage(await pdf.embedJpg(picture), { x: 0, y: 0, width: size[0], height: size[1] });
    results.push(
      { name: `${name}-sheet.jpg`, blob: new Blob([picture], { type: "image/jpeg" }), note: `${count} photos on ${paperLabel} · for a photo shop` },
      { name: `${name}-sheet.pdf`, blob: await pdfBlob(pdf), note: `${count} photos on ${paperLabel} · to print at home, choose "Actual size" or 100%` },
    );
    return results;
  };
}

/** Fill the paper with copies, turned whichever way fits more. */
function layOut(photo, [short, long]) {
  const margin = 36, gap = 24;
  const fit = (space, item) => Math.floor((space - margin * 2 + gap) / (item + gap));
  const [width, height, columns, rows] = [[short, long], [long, short]]
    .map(([w, h]) => [w, h, fit(w, photo.width), fit(h, photo.height)])
    .sort((a, b) => b[2] * b[3] - a[2] * a[3])[0];
  if (columns * rows < 1) throw new Friendly("This photo doesn't fit on that paper.");
  const sheet = makeCanvas(width, height);
  const context = sheet.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  context.strokeStyle = "#bbb"; // cutting guide
  const left = Math.round((width - columns * (photo.width + gap) + gap) / 2), top = Math.round((height - rows * (photo.height + gap) + gap) / 2);
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const x = left + column * (photo.width + gap), y = top + row * (photo.height + gap);
      context.drawImage(photo, x, y);
      context.strokeRect(x - 0.5, y - 0.5, photo.width + 1, photo.height + 1);
    }
  }
  return { sheet, count: columns * rows };
}
