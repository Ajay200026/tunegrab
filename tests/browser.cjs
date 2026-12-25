/* Browser tests for the photo and PDF tools. Needs Playwright, ffmpeg and a running server:
 *   .venv/bin/uvicorn app.main:app --port 8000 &
 *   node tests/browser.cjs [http://localhost:8000] [screenshot folder]
 */
const { chromium } = require("playwright");
const { execFileSync } = require("child_process");
const assert = require("assert");
const fs = require("fs"), os = require("os"), path = require("path");

const base = process.argv[2] || "http://localhost:8000", shots = process.argv[3];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tools-"));
const file = (name) => path.join(dir, name);
const ff = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
const probe = (name) => execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", file(name)]).toString().trim();

(async () => {
  ff("-f", "lavfi", "-i", "mandelbrot=size=3000x2000", "-frames:v", "1", "-q:v", "2", file("big.jpg"));
  ff("-f", "lavfi", "-i", "testsrc=size=600x900", "-frames:v", "1", file("tall.png"));
  ff("-i", file("big.jpg"), "-vf", "scale=1200:-1,eq=brightness=-0.3:contrast=0.6:saturation=0.6", "-q:v", "2", file("dark.jpg"));
  ff("-f", "lavfi", "-i", "color=red@0.0:size=40x40,format=rgba", "-frames:v", "1", file("clear.png"));
  ff("-f", "lavfi", "-i", "color=white:size=400x300", "-frames:v", "1", file("blank.png"));
  fs.writeFileSync(file("bad.jpg"), "not an image");
  fs.writeFileSync(file("bad.pdf"), "not a pdf");

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const uploads = [];
  context.on("request", (request) => request.method() !== "GET" && uploads.push(request.url()));

  async function visit(tool, inputs, act = async () => {}) {
    const page = await context.newPage();
    page.on("pageerror", (error) => { console.error(tool, error); process.exitCode = 1; });
    await page.goto(`${base}/${tool}`);
    await page.setInputFiles("#files", inputs.map(file));
    await act(page);
    return page;
  }
  async function use(tool, inputs, act) {
    const page = await visit(tool, inputs, act);
    await page.waitForSelector("#run:visible");
    await page.click("#run");
    await page.waitForFunction(() => !document.getElementById("run").disabled
      && (!document.getElementById("results").hidden || document.getElementById("message").textContent));
    const message = await page.textContent("#message");
    const names = [];
    for (const link of await page.$$("#results a")) {
      const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
      names.push(download.suggestedFilename());
      await download.saveAs(file(download.suggestedFilename()));
    }
    if (shots) await page.screenshot({ path: path.join(shots, `${tool}.png`), fullPage: true });
    await page.close();
    return { message, names };
  }
  const pick = (name, value) => (page) => page.check(`[name=${name}][value="${value}"]`, { force: true });
  const kb = (name) => fs.statSync(file(name)).size / 1024;
  const pdfText = async (name) => { // page sizes, through the app's own library
    const page = await context.newPage();
    await page.goto(base);
    const sizes = await page.evaluate(async (bytes) => {
      const { PDFDocument } = await import("/vendor/pdf-lib.js");
      const pdf = await PDFDocument.load(new Uint8Array(bytes));
      return pdf.getPages().map((p) => [Math.round(p.getWidth()), Math.round(p.getHeight())].join("x"));
    }, [...fs.readFileSync(file(name))]);
    await page.close();
    return sizes;
  };
  const test = async (name, run) => { try { await run(); console.log("ok  ", name); } catch (error) { process.exitCode = 1; console.log("FAIL", name, error.message); } };

  await test("photo fits under each size", async () => {
    for (const limit of ["20", "50", "500"]) {
      const { names: [out] } = await use("compress-photo", ["big.jpg"], pick("kb", limit));
      assert(kb(out) <= +limit && kb(out) > limit * 0.6, `${limit}: ${kb(out)}`);
    }
    const { names: [out] } = await use("compress-photo", ["big.jpg"], (p) => p.fill("[name=custom]", "35"));
    assert(kb(out) <= 35, `${kb(out)}`);
  });
  await test("convert formats", async () => {
    assert.equal((await use("convert-image", ["tall.png"])).names[0], "tall.jpg");
    assert.equal(probe("tall.jpg"), "mjpeg,600,900");
    await use("convert-image", ["big.jpg"], pick("format", "webp"));
    assert.equal(probe("big.webp"), "webp,3000,2000");
  });
  await test("several files give a zip", async () => {
    const { names } = await use("convert-image", ["big.jpg", "tall.png"]);
    assert.deepEqual(names, ["files.zip", "big.jpg", "tall.jpg"]);
    execFileSync("python3", ["-I", "-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None and len(z.namelist())==2", file("files.zip")]);
  });
  await test("enhancer brightens and enlarges", async () => {
    const { names: [out] } = await use("photo-enhancer", ["dark.jpg"], (p) => p.check("[name=double]"));
    assert.equal(probe(out), "mjpeg,2400,1600");
    const mean = (name) => execFileSync("ffmpeg", ["-v", "error", "-i", file(name), "-vf", "scale=1:1,format=gray", "-f", "rawvideo", "-"])[0];
    assert(mean(out) > mean("dark.jpg") + 20, `${mean("dark.jpg")} -> ${mean(out)}`);
  });
  await test("enhancer hold shows the original", async () => {
    const page = await visit("photo-enhancer", ["dark.jpg"]);
    await page.waitForSelector(".compare canvas");
    const snap = () => page.evaluate(() => document.querySelector(".compare canvas").toDataURL());
    const improved = await snap();
    await page.hover(".compare button"); await page.mouse.down();
    assert.notEqual(await snap(), improved);
    await page.mouse.up();
    assert.equal(await snap(), improved);
    await page.close();
  });
  await test("photo looks", async () => {
    const colour = (name) => [...execFileSync("ffmpeg", ["-v", "error", "-i", file(name), "-vf", "scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "-"])];
    const seen = new Set();
    for (const look of ["none", "vivid", "golden", "mono"]) {
      const { names: [out] } = await use("photo-enhancer", ["dark.jpg"], async (p) => { await p.waitForSelector(".looks canvas"); await pick("look", look)(p); });
      const [r, g, b] = colour(out);
      seen.add([r, g, b].join());
      if (look === "mono") assert(Math.max(r, g, b) - Math.min(r, g, b) <= 3, `${r},${g},${b}`);
    }
    assert.equal(seen.size, 4, "each look must differ");
    await use("photo-enhancer", ["clear.png"], async (p) => { await p.waitForSelector(".looks canvas"); await pick("look", "old")(p); });
    assert.equal(execFileSync("ffmpeg", ["-v", "error", "-i", file("clear-improved.png"), "-vf", "format=rgba", "-f", "rawvideo", "-"])[3], 0, "transparency must survive");
  });
  await test("passport photo, sheet and PDF", async () => {
    const drag = async (p) => {
      await p.waitForSelector(".crop canvas");
      const box = await (await p.$(".crop canvas")).boundingBox();
      await p.fill("[name=zoom]", "2");
      await p.mouse.move(box.x + 80, box.y + 80); await p.mouse.down(); await p.mouse.move(box.x + 160, box.y + 100); await p.mouse.up();
    };
    const { names } = await use("passport-photo", ["big.jpg"]);
    assert.deepEqual(names, ["files.zip", "big-passport.jpg", "big-passport-sheet.jpg", "big-passport-sheet.pdf"]);
    assert.equal(probe(names[1]), "mjpeg,413,531");
    assert.equal(probe(names[2]), "mjpeg,1800,1200");
    assert.deepEqual(await pdfText(names[3]), ["432x288"]);
    const bytes = fs.readFileSync(file(names[1]));
    assert.deepEqual([...bytes.subarray(13, 18)], [1, 1, 44, 1, 44], "must record 300 dpi");
    await use("passport-photo", ["big.jpg"], drag);
    assert(!bytes.equals(fs.readFileSync(file(names[1]))), "dragging must change the crop");
    const form = await use("passport-photo", ["big.jpg"], async (p) => { await p.waitForSelector(".crop canvas"); await pick("size", "form")(p); await pick("range", "20-50")(p); });
    assert.deepEqual(form.names, ["big-passport.jpg"]);
    assert.equal(probe(form.names[0]), "mjpeg,200,230");
    assert(kb(form.names[0]) >= 20 && kb(form.names[0]) <= 50, `${kb(form.names[0])}`);
  });
  await test("signature is cleaned and sized", async () => {
    const page = await context.newPage({});
    await page.setContent(`<body style="margin:0;width:1000px;height:700px;background:linear-gradient(120deg,#eee,#8a8a88)">
      <svg width=1000 height=700><path d="M250 400C300 200 380 220 340 420S460 250 480 380s80-120 100-20 90-90 170-60" fill=none stroke="#23356e" stroke-width=9 />
      <rect x=0 y=640 width=1000 height=60 fill="#3a2a1a" /><circle cx=850 cy=120 r=2 /></svg>`);
    await page.screenshot({ path: file("sign.png"), clip: { x: 0, y: 0, width: 1000, height: 700 } });
    await page.close();
    const { names: [, jpg, png] } = await use("signature", ["sign.png"], (p) => p.waitForSelector(".signature canvas"));
    assert.equal(probe(jpg), "mjpeg,140,60");
    assert(kb(jpg) >= 10 && kb(jpg) <= 20, `${kb(jpg)}`);
    const grey = execFileSync("ffmpeg", ["-v", "error", "-i", file(jpg), "-vf", "format=gray", "-f", "rawvideo", "-"]);
    assert(grey[0] > 250 && grey[grey.length - 1] > 250 && Math.min(...grey) < 120, "white paper, dark ink");
    const [, width, height] = probe(png).split(",").map(Number);
    assert(Math.abs(width - 510) < 30 && height < 260, `table edge and speck must be trimmed: ${width}x${height}`);
    await use("signature", ["sign.png"], async (p) => { await p.waitForSelector(".signature canvas"); await p.fill("[name=width]", "200"); await p.fill("[name=height]", "80"); });
    assert.equal(probe(jpg), "mjpeg,200,80");
    assert.match((await use("signature", ["blank.png"], (p) => p.waitForSelector("#run:visible"))).message, /No signature/);
  });
  await test("photos to PDF, in the chosen order", async () => {
    await use("images-to-pdf", ["big.jpg", "tall.png"], async (p) => { await p.click('[aria-label="Move tall.png up"]'); });
    assert.deepEqual(await pdfText("tall.pdf"), ["595x842", "842x595"]);
  });
  await test("PDF to JPG", async () => {
    const { names } = await use("pdf-to-images", ["tall.pdf"], pick("dpi", "100"));
    assert.deepEqual(names, ["files.zip", "tall-page-1.jpg", "tall-page-2.jpg"]);
    assert.equal(probe("tall-page-2.jpg"), "mjpeg,1169,827");
    const spread = execFileSync("ffmpeg", ["-v", "error", "-i", file("tall-page-1.jpg"), "-vf", "scale=8:8,format=gray", "-f", "rawvideo", "-"]);
    assert(Math.max(...spread) - Math.min(...spread) > 60, "page must not be blank");
  });
  await test("merge", async () => {
    const page = await visit("merge-pdf", ["tall.pdf"]);
    await page.click("#run");
    assert.match(await page.textContent("#message"), /at least 2/);
    await page.close();
    fs.copyFileSync(file("tall.pdf"), file("second.pdf"));
    await use("merge-pdf", ["tall.pdf", "second.pdf"]);
    assert.equal((await pdfText("merged.pdf")).length, 4);
  });
  await test("split", async () => {
    await use("split-pdf", ["merged.pdf"], (p) => p.fill("[name=pages]", "2-3, 1"));
    assert.deepEqual(await pdfText("merged-pages.pdf"), ["842x595", "595x842", "595x842"]);
    const { names } = await use("split-pdf", ["merged.pdf"], async (p) => { await p.fill("[name=pages]", "1,4"); await pick("mode", "many")(p); });
    assert.deepEqual(names, ["files.zip", "merged-page-1.pdf", "merged-page-4.pdf"]);
    assert.match((await use("split-pdf", ["merged.pdf"], (p) => p.fill("[name=pages]", "9"))).message, /pages 1 to 4/);
  });
  await test("shrink PDF", async () => {
    const before = kb("merged.pdf");
    await use("compress-pdf", ["merged.pdf"], pick("level", "small"));
    assert(kb("merged-small.pdf") < before * 0.7, `${before} -> ${kb("merged-small.pdf")}`);
    assert.equal((await pdfText("merged-small.pdf")).length, 4);
    assert.match((await use("compress-pdf", ["merged-small.pdf"], pick("level", "clear"))).message, /already small/);
  });
  await test("clear errors", async () => {
    assert.match((await use("compress-photo", ["bad.jpg"])).message, /Can't open/);
    assert.match((await use("merge-pdf", ["bad.pdf", "tall.pdf"])).message, /damaged/);
    assert.match((await use("pdf-to-images", ["bad.pdf"])).message, /damaged/);
    const page = await visit("merge-pdf", ["big.jpg"]);
    assert.match(await page.textContent("#message"), /isn't a PDF/);
    await page.close();
  });
  await test("transparent PNG turns white in JPG", async () => {
    const { names: [out] } = await use("convert-image", ["clear.png"]);
    assert(execFileSync("ffmpeg", ["-v", "error", "-i", file(out), "-vf", "scale=1:1,format=gray", "-f", "rawvideo", "-"])[0] > 250);
  });
  await test("home links work and phone pages fit", async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(base);
    if (shots) await page.screenshot({ path: path.join(shots, "home.png"), fullPage: true });
    await page.setViewportSize({ width: 320, height: 700 });
    // Every icon must exist in the icon file.
    const icons = await (await page.request.get(`${base}/icons.svg`)).text();
    const seen = new Set();
    const collect = async () => (await page.$$eval("use", (all) => all.map((use) => use.getAttribute("href").split("#")[1]))).forEach((name) => seen.add(name));
    await collect();
    for (const href of await page.$$eval(".tools a", (all) => all.map((a) => a.getAttribute("href")))) {
      assert.equal((await page.goto(base + href)).status(), 200, href);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), href);
      await collect();
    }
    assert(seen.size > 12);
    for (const name of seen) assert(icons.includes(`id="${name}"`), `icon ${name}`);
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(`${base}/photo-enhancer`);
    await page.setInputFiles("#files", file("dark.jpg"));
    await page.waitForSelector(".compare canvas");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "enhancer");
    if (shots) await page.screenshot({ path: path.join(shots, "enhancer-phone.png"), fullPage: true });
    await page.close();
  });
  await test("nothing is uploaded", async () => assert.deepEqual(uploads, []));
  await browser.close();
  fs.rmSync(dir, { recursive: true });
})();
