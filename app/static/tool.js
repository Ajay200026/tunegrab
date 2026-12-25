import {
  Friendly, draw, editPdf, enhance, jpgUnder, openImage, parsePages, pdfBlob, pdfLib, pdfPages, size, stem, toBlob,
} from "/lib.js";

const $ = (id) => document.getElementById(id);
const IMAGES = "image/*,.heic,.heif", PDFS = "application/pdf,.pdf";
const TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

const choices = (name, legend, options, checked) => `<fieldset><legend>${legend}</legend>${options.map(([value, label]) =>
  `<label><input type="radio" name="${name}" value="${value}"${value === checked ? " checked" : ""}><span>${label}</span></label>`).join("")}</fieldset>`;

/** Each tool's run() receives (files, options, report) and returns [{ name, blob, note }]. */
const TOOLS = {
  "compress-photo": {
    title: "Shrink a photo to a set size",
    intro: "For online forms that only accept small photos. You get the best quality that fits under the size you pick.",
    accept: IMAGES, multiple: true, action: "Shrink",
    fields: choices("kb", "Keep it under", [["20", "20 KB"], ["50", "50 KB"], ["100", "100 KB"], ["200", "200 KB"], ["500", "500 KB"]], "50")
      + `<label class="text">Or type a size in KB<input name="custom" type="number" min="5" max="20000" inputmode="numeric"></label>`,
    async run(files, options, report) {
      const kb = Number(options.custom || options.kb);
      return each(files, report, async (file) => {
        const image = await openImage(file);
        const { blob, width, height } = await jpgUnder(image, kb * 1024);
        const smaller = width < image.width ? `, made smaller from ${image.width} × ${image.height}` : "";
        return { name: `${stem(file.name)}-${kb}kb.jpg`, blob, note: `was ${size(file.size)} · ${width} × ${height} pixels${smaller}` };
      });
    },
  },
  "convert-image": {
    title: "Convert an image", intro: "Change photos and screenshots to the format you need.",
    accept: IMAGES, multiple: true, action: "Convert",
    fields: choices("format", "Convert to", [["jpg", "JPG"], ["png", "PNG"], ["webp", "WebP"]], "jpg"),
    run: (files, { format }, report) => each(files, report, async (file) => {
      const image = await openImage(file);
      const canvas = draw(image, 1, format === "jpg" ? "#fff" : undefined);
      return { name: `${stem(file.name)}.${format}`, blob: await toBlob(canvas, TYPES[format], 0.92), note: `${canvas.width} × ${canvas.height} pixels` };
    }),
  },
  "photo-enhancer": {
    title: "Photo enhancer",
    intro: "Brighten, sharpen and bring out the colours. It improves what is in the photo; it can't invent detail that a very blurry photo never had.",
    accept: IMAGES, action: "Save improved photo", setup: setupEnhancer,
  },
  "images-to-pdf": {
    title: "Photos to PDF", intro: "Put photos of documents, bills or notes into one PDF, in the order you choose.",
    accept: IMAGES, multiple: true, ordered: true, action: "Make PDF",
    fields: choices("page", "Page size", [["a4", "A4"], ["photo", "Same as photo"]], "a4"),
    async run(files, { page }, report) {
      const { PDFDocument } = await pdfLib();
      const pdf = await PDFDocument.create();
      for (const [index, file] of files.entries()) {
        report(`Adding photo ${index + 1} of ${files.length}…`);
        const image = await openImage(file);
        const canvas = draw(image, Math.min(1, 2400 / Math.max(image.width, image.height)), "#fff");
        const picture = await pdf.embedJpg(await (await toBlob(canvas, "image/jpeg", 0.88)).arrayBuffer());
        image.close();
        const wide = picture.width > picture.height;
        const [width, height] = page === "a4" ? (wide ? [841.89, 595.28] : [595.28, 841.89]) : [picture.width / 2, picture.height / 2];
        const margin = page === "a4" ? 24 : 0;
        const fit = picture.scaleToFit(width - margin * 2, height - margin * 2);
        pdf.addPage([width, height]).drawImage(picture, { x: (width - fit.width) / 2, y: (height - fit.height) / 2, ...fit });
      }
      return [{ name: `${stem(files[0].name)}.pdf`, blob: await pdfBlob(pdf), note: pages(files.length) }];
    },
  },
  "pdf-to-images": {
    title: "PDF to JPG", intro: "Save every page of a PDF as a picture.",
    accept: PDFS, action: "Make pictures",
    fields: choices("dpi", "Quality", [["100", "Small"], ["150", "Normal"], ["250", "High"]], "150"),
    async run([file], { dpi }, report) {
      const results = [];
      for await (const page of pdfPages(file, Number(dpi))) {
        report(`Saving page ${page.number} of ${page.count}…`);
        const blob = await toBlob(page.canvas, "image/jpeg", 0.9);
        results.push({ name: `${stem(file.name)}-page-${page.number}.jpg`, blob, note: `${page.canvas.width} × ${page.canvas.height} pixels` });
      }
      return results;
    },
  },
  "merge-pdf": {
    title: "Merge PDFs", intro: "Join PDFs into one file, in the order you choose.",
    accept: PDFS, multiple: true, ordered: true, minimum: 2, action: "Merge",
    async run(files, _, report) {
      const { PDFDocument } = await pdfLib();
      const merged = await PDFDocument.create();
      for (const [index, file] of files.entries()) {
        report(`Adding file ${index + 1} of ${files.length}…`);
        await copyPages(await editPdf(file), merged);
      }
      return [{ name: "merged.pdf", blob: await pdfBlob(merged), note: pages(merged.getPageCount()) }];
    },
  },
  "split-pdf": {
    title: "Split a PDF", intro: "Take out only the pages you need.",
    accept: PDFS, action: "Split",
    fields: `<label class="text">Pages to keep<input name="pages" placeholder="1-3, 5" autocomplete="off"></label>`
      + choices("mode", "Save as", [["one", "One PDF"], ["many", "One PDF per page"]], "one"),
    async run([file], options, report) {
      const { PDFDocument } = await pdfLib();
      const source = await editPdf(file);
      const wanted = parsePages(options.pages, source.getPageCount());
      const groups = options.mode === "one" ? [wanted] : wanted.map((page) => [page]);
      const results = [];
      for (const [index, group] of groups.entries()) {
        report(`Saving file ${index + 1} of ${groups.length}…`);
        const pdf = await PDFDocument.create();
        await copyPages(source, pdf, group);
        const label = options.mode === "one" ? "pages" : `page-${group[0] + 1}`;
        results.push({ name: `${stem(file.name)}-${label}.pdf`, blob: await pdfBlob(pdf), note: pages(group.length) });
      }
      return results;
    },
  },
  "compress-pdf": {
    title: "Shrink a PDF", intro: "Best for scanned documents. Each page becomes a picture, so you can no longer select or search the text.",
    accept: PDFS, action: "Shrink",
    fields: choices("level", "Quality", [["small", "Smallest"], ["balanced", "Balanced"], ["clear", "Clearest"]], "balanced"),
    async run([file], { level }, report) {
      const [dpi, quality] = { small: [90, 0.45], balanced: [125, 0.6], clear: [170, 0.75] }[level];
      const { PDFDocument } = await pdfLib();
      const pdf = await PDFDocument.create();
      for await (const page of pdfPages(file, dpi)) {
        report(`Shrinking page ${page.number} of ${page.count}…`);
        const picture = await pdf.embedJpg(await (await toBlob(page.canvas, "image/jpeg", quality)).arrayBuffer());
        pdf.addPage([page.width, page.height]).drawImage(picture, { x: 0, y: 0, width: page.width, height: page.height });
      }
      const blob = await pdfBlob(pdf);
      if (blob.size >= file.size) {
        throw new Friendly(`This PDF is already small (${size(file.size)}). ${level === "small" ? "It can't be shrunk further here." : "Try Smallest."}`);
      }
      return [{ name: `${stem(file.name)}-small.pdf`, blob, note: `was ${size(file.size)} · ${pages(pdf.getPageCount())}` }];
    },
  },
};

const pages = (count) => `${count} page${count === 1 ? "" : "s"}`;

async function copyPages(from, to, indices = from.getPageIndices()) {
  for (const page of await to.copyPages(from, indices)) to.addPage(page);
}

async function each(files, report, work) {
  const results = [];
  for (const [index, file] of files.entries()) {
    report(files.length > 1 ? `Working on ${index + 1} of ${files.length}…` : "Working…");
    results.push(await work(file));
  }
  return results;
}

// --- Page ---

const tool = TOOLS[location.pathname.replaceAll("/", "")];
const noun = tool.accept === PDFS ? "PDF" : "photo";
let files = [];
let links = [];
let busy = false;

document.title = `${tool.title} | TuneGrab`;
$("name").textContent = tool.title;
$("intro").textContent = tool.intro;
$("choose").textContent = tool.multiple ? `Choose ${noun}s` : `Choose a ${noun}`;
$("files").accept = tool.accept;
$("files").multiple = !!tool.multiple;
$("fields").innerHTML = tool.fields || "";
$("run").textContent = tool.action;
$("fields").addEventListener("input", (event) => { // a typed size and a preset exclude each other
  if (event.target.name === "kb") $("options").elements.custom.value = "";
});

const report = (text) => { $("progress").textContent = text; };

function clearResults() {
  links.forEach((link) => URL.revokeObjectURL(link));
  links = [];
  $("results").replaceChildren();
  $("results").hidden = true;
  $("message").textContent = "";
}

function link(blob) {
  const url = URL.createObjectURL(blob);
  links.push(url);
  return url;
}

function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

const downloadLink = (name, blob, text, id = "") =>
  element("a", { className: "primary", href: link(blob), download: name, textContent: text, id });

async function add(chosen) {
  if (busy || !chosen.length) return;
  const added = [...chosen];
  const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  const wrong = added.find((file) => isPdf(file) !== (tool.accept === PDFS));
  clearResults();
  if (wrong) {
    $("message").textContent = `"${wrong.name}" isn't a ${noun}. Choose a ${noun}.`;
    return;
  }
  files = tool.multiple ? [...files, ...added] : [added[0]];
  showFiles();
}

function showFiles() {
  $("list").hidden = !files.length;
  $("options").hidden = !files.length || !!tool.setup;
  $("list").replaceChildren(...files.map((file, index) => {
    const move = (by, label, text) => element("button", {
      type: "button", ariaLabel: `Move ${file.name} ${label}`, textContent: text, disabled: !files[index + by],
      onclick() { change(() => { [files[index], files[index + by]] = [files[index + by], files[index]]; }); },
    });
    return element("li", {},
      element("span", { textContent: file.name, title: file.name }),
      element("small", { textContent: size(file.size) }),
      ...(tool.ordered && files.length > 1 ? [move(-1, "up", "↑"), move(1, "down", "↓")] : []),
      element("button", {
        type: "button", ariaLabel: `Remove ${file.name}`, textContent: "×",
        onclick() { change(() => files.splice(index, 1)); },
      }));
  }));
  tool.setup?.(files[0]);
}

function change(edit) {
  if (busy) return;
  edit();
  clearResults();
  showFiles();
}

async function finish(work) {
  if (busy) return;
  busy = true;
  clearResults();
  $("run").disabled = true;
  report("Working…");
  await new Promise((done) => setTimeout(done, 30)); // let the page show the message first
  try {
    await showResults(await work());
  } catch (error) {
    if (!(error instanceof Friendly)) console.error(error);
    $("message").textContent = error instanceof Friendly ? error.message : "Something went wrong with this file. Try another one.";
  } finally {
    busy = false;
    $("run").disabled = false;
    report("");
  }
}

async function showResults(results) {
  const nodes = results.map(({ name, blob, note }) => element("div", { className: "out" },
    ...(blob.type.startsWith("image/") ? [element("img", { src: link(blob), alt: "", loading: "lazy" })] : []),
    element("div", {}, element("b", { textContent: name }), element("small", { textContent: `${size(blob.size)} · ${note}` })),
    downloadLink(name, blob, "Download")));
  if (results.length > 1) {
    const { zipSync } = await import("/vendor/fflate.js");
    const contents = {};
    for (const { name, blob } of results) {
      let unique = name;
      for (let copy = 2; contents[unique]; copy++) unique = name.replace(/(\.[^.]+)$/, `-${copy}$1`);
      contents[unique] = [new Uint8Array(await blob.arrayBuffer()), { level: 0 }];
    }
    const zip = new Blob([zipSync(contents)], { type: "application/zip" });
    nodes.unshift(element("p", {}, downloadLink("files.zip", zip, `Download all ${results.length} (ZIP)`, "zip")));
  }
  $("results").replaceChildren(...nodes);
  $("results").hidden = false;
  $("results").scrollIntoView({ block: "nearest" });
}

$("files").addEventListener("change", () => { add($("files").files); $("files").value = ""; });
$("drop").addEventListener("dragover", (event) => { event.preventDefault(); $("drop").classList.add("over"); });
$("drop").addEventListener("dragleave", () => $("drop").classList.remove("over"));
$("drop").addEventListener("drop", (event) => {
  event.preventDefault();
  $("drop").classList.remove("over");
  add(event.dataTransfer.files);
});
$("options").addEventListener("submit", (event) => {
  event.preventDefault();
  if (files.length < (tool.minimum || 1)) {
    $("message").textContent = `Add at least ${tool.minimum} files.`;
    return;
  }
  const options = Object.fromEntries(new FormData($("options")));
  if (!tool.setup) finish(() => tool.run(files, options, report));
});

// --- Photo enhancer: live preview on a small copy, full size when saving ---

let enhancerJob = 0;
async function setupEnhancer(file) {
  const job = ++enhancerJob;
  $("fields").replaceChildren();
  if (!file) return;
  let image;
  try {
    image = await openImage(file);
  } catch (error) {
    if (job === enhancerJob) $("message").textContent = error.message;
    return;
  }
  if (job !== enhancerJob) return;
  const original = draw(image, Math.min(1, 1000 / Math.max(image.width, image.height)));
  const preview = draw(original);
  preview.setAttribute("role", "img");
  preview.setAttribute("aria-label", "Preview of the improved photo");
  const context = preview.getContext("2d");
  const slider = (name, label, min, value) => `<label class="slider">${label}<input type="range" name="${name}" min="${min}" max="100" value="${value}"></label>`;
  $("fields").innerHTML = slider("auto", "Auto fix", 0, 70) + slider("light", "Brightness", -100, 0)
    + slider("colour", "Colour", 0, 25) + slider("sharp", "Sharpness", 0, 40);
  const doubled = 4 * image.width * image.height <= 16_000_000;
  if (doubled) $("fields").insertAdjacentHTML("beforeend", `<label class="check"><input type="checkbox" name="double">Make it twice as big (${image.width * 2} × ${image.height * 2})</label>`);
  const hold = element("button", { type: "button", textContent: "Hold to see the original" });
  $("fields").prepend(element("p", { className: "compare" }, preview, hold));
  $("options").hidden = false;

  const settings = () => {
    const form = new FormData($("options"));
    return Object.fromEntries(["auto", "light", "colour", "sharp"].map((name) => [name, Number(form.get(name))]));
  };
  const improve = (canvas) => {
    const target = canvas.getContext("2d");
    const pixels = target.getImageData(0, 0, canvas.width, canvas.height);
    enhance(pixels, settings());
    target.putImageData(pixels, 0, 0);
    return canvas;
  };
  const showOriginal = () => { context.clearRect(0, 0, preview.width, preview.height); context.drawImage(original, 0, 0); };
  const refresh = () => { showOriginal(); improve(preview); };
  let waiting = false;
  $("fields").oninput = () => {
    if (links.length) clearResults();
    if (waiting) return;
    waiting = true;
    requestAnimationFrame(() => { waiting = false; refresh(); });
  };
  hold.onpointerdown = (event) => { hold.setPointerCapture(event.pointerId); showOriginal(); };
  hold.onpointerup = hold.onpointercancel = refresh;
  hold.onkeydown = (event) => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); showOriginal(); } };
  hold.onkeyup = hold.onblur = refresh;
  hold.oncontextmenu = (event) => event.preventDefault();
  refresh();

  $("options").onsubmit = () => finish(async () => {
    const png = file.type === "image/png"; // keep transparency
    const canvas = improve(draw(image, $("options").elements.double?.checked ? 2 : 1, png ? undefined : "#fff"));
    const blob = await toBlob(canvas, png ? "image/png" : "image/jpeg", 0.93);
    return [{ name: `${stem(file.name)}-improved.${png ? "png" : "jpg"}`, blob, note: `${canvas.width} × ${canvas.height} pixels` }];
  });
}
