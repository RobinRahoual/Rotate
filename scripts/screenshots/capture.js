#!/usr/bin/env node
/*
 * Génère les images du README (docs/screenshots/*.png) : le vrai panneau du
 * plugin, affiché dans Chromium avec Premiere simulé (voir harness.js).
 *
 *   node scripts/screenshots/capture.js [dossier-des-polices]
 *
 * Nécessite Playwright (Chromium) et ffmpeg. Le dossier des polices doit
 * contenir source-sans-3-latin-{400,600,700}-normal.woff2 (paquet npm
 * @fontsource/source-sans-3) ; à défaut, une police système est utilisée.
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..", "..");
const OUT = path.join(ROOT, "docs", "screenshots");
const FONTS = process.argv[2] || "";
const SCALE = 2;

// Vidéos de test : un rush 16:9 et un proxy vertical 9:16, 25 i/s.
const samples = fs.mkdtempSync(path.join(os.tmpdir(), "rotate-shots-"));
function video(name, size) {
  const file = path.join(samples, name);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc=size=${size}:rate=25:duration=1`, "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
  return file;
}
const SAMPLES = { "rush.mp4": video("rush.mp4", "320x180"), "proxy.mp4": video("proxy.mp4", "180x320") };

const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".woff2": "font/woff2", ".mp4": "video/mp4" };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split("?")[0]);
  let file;
  if (url.startsWith("/__samples/")) file = SAMPLES[url.slice(11)];
  else if (url.startsWith("/__fonts/")) file = FONTS && path.join(FONTS, path.basename(url));
  else file = path.join(ROOT, path.normalize(url));
  if (!file || !file.startsWith(file.startsWith(ROOT) ? ROOT : file) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

// Cadre façon panneau Premiere : onglet « Rotate », contenu du panneau dans un iframe.
function frame(query, width, height) {
  return `<!DOCTYPE html><html><head><style>
    @font-face { font-family: Panel; src: url("/__fonts/source-sans-3-latin-400-normal.woff2"); }
    html, body { margin: 0; background: transparent; }
    #frame { width: ${width}px; border: 1px solid #3a3a3a; border-radius: 6px; overflow: hidden; background: #1e1e1e; display: inline-block; }
    #tab { height: 34px; display: flex; align-items: center; gap: 10px; padding: 0 14px; background: #232323;
           border-bottom: 1px solid #2f2f2f; color: #e6e6e6; font: 600 14px Panel, sans-serif; }
    #tab span { color: #9a9a9a; font-weight: 400; font-size: 16px; }
    iframe { display: block; width: ${width}px; height: ${height}px; border: 0; }
  </style></head><body>
    <div id="frame"><div id="tab">Rotate <span>≡</span></div>
    <iframe src="/scripts/screenshots/panel.html?${query}"></iframe></div>
  </body></html>`;
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(page, query, width, height) {
  await page.setContent(frame(query, width, height), { waitUntil: "load" });
  const panel = page.frameLocator("iframe");
  const handle = await page.$("iframe");
  const inner = await handle.contentFrame();
  await inner.waitForFunction(() => window.__harness && window.__harness.ready);
  await inner.evaluate(() => document.fonts.ready);
  return { panel, inner };
}

async function shot(page, name, selector = "#frame") {
  await page.locator(selector).screenshot({ path: path.join(OUT, name), omitBackground: true });
  console.log(`docs/screenshots/${name}`);
}

// Lance la rotation par défaut et valide l'aperçu.
async function rotateWithPreview(inner) {
  await inner.click("#rotate-default");
  await inner.waitForSelector("dialog[open] #yes");
  await inner.click("dialog[open] #yes");
}

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: SCALE, viewport: { width: 900, height: 900 } });
  await page.goto(`${base}/scripts/screenshots/panel.html?scenario=boot`); // fixe l'origine pour setContent
  page.setDefaultTimeout(20000);

  try {
    // 1. Panneau complet, après une rotation réussie.
    let { inner } = await open(page, "refreshDelay=150", 360, 760);
    await rotateWithPreview(inner);
    await inner.waitForSelector("#status.ok");
    await shot(page, "panneau.png");

    // 2. Rotation en cours (figée au 7e rush).
    ({ inner } = await open(page, "refreshDelay=450&blockAt=6", 360, 300));
    await rotateWithPreview(inner);
    await inner.waitForFunction(() => /7\/12/.test(document.getElementById("status-detail").textContent));
    await pause(400);
    await shot(page, "progression.png");

    // 3. Aperçu avant validation (deux rushs déjà verticaux).
    ({ inner } = await open(page, "prerotate=3,8", 560, 600));
    await inner.click("#rotate-default");
    await inner.waitForSelector("dialog[open] #yes");
    await pause(200);
    await page.locator("iframe").evaluate(() => 0);
    const box = await inner.evaluate(() => {
      const r = document.querySelector("dialog[open]").getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    const frameBox = await page.locator("iframe").boundingBox();
    await page.screenshot({
      path: path.join(OUT, "apercu.png"),
      clip: { x: frameBox.x + box.x - 1, y: frameBox.y + box.y - 1, width: box.width + 2, height: box.height + 2 },
    });
    console.log("docs/screenshots/apercu.png");

    // 4. Proxys verticaux en cours dans Media Encoder (3 sur 12 prêts).
    ({ inner } = await open(page, "manualPreset=1&prerotate=0,1,2,3,4,5,6,7,8,9,10,11", 360, 330));
    await inner.click("#make-proxies");
    await inner.waitForSelector("#status.ok");
    await inner.evaluate(() => window.__harness.completeProxies(3));
    await inner.waitForFunction(() => /3\/12/.test(document.getElementById("proxy-banner-text").textContent), null, { timeout: 15000 });
    // Réglages cadrés sur la section des proxys.
    await inner.evaluate(() => {
      const scroll = document.querySelector(".scroll");
      const section = document.getElementById("make-proxies").closest(".section");
      scroll.scrollTop = section.offsetTop - scroll.offsetTop;
    });
    await shot(page, "proxys.png");

    // 5. Mode réduit.
    ({ inner } = await open(page, "compact=1", 360, 190));
    await shot(page, "reduit.png");

    // 6. Nouvelle version disponible.
    ({ inner } = await open(page, "update=1", 360, 300));
    await inner.waitForSelector("#update-banner:not(.hidden)");
    await shot(page, "mise-a-jour.png");
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(samples, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
