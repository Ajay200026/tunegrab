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
    for (const href of await page.$$eval(".tools a", (all) => all.map((a) => a.getAttribute("href")))) {
      assert.equal((await page.goto(base + href)).status(), 200, href);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), href);
    }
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
