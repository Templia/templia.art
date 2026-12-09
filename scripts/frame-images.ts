// Renders one 4K image per day of a guest's stay for the Samsung Frame TV:
// a welcome screen on the first day, the day's sign each day after, and a
// farewell on the last day. Images go to frame/<slug>/ (gitignored — they
// carry the guest's name).
//
//   npx tsx scripts/frame-images.ts 2026-12-09          # guests/2026-12-09.md
//   npx tsx scripts/frame-images.ts 2026-12-09 --lang es
//   npx tsx scripts/frame-images.ts 2026-12-09 --html   # HTML only, no PNGs
//   npx tsx scripts/frame-images.ts --general           # between-stays image

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseGuestFile, guestNameSlug } from "../src/lib/parse-guest";
import { getTzolkinDate, DAY_SIGNS, type DaySign } from "../src/lib/tzolkin";
import QRCode from "qrcode";

const W = 3840;
const H = 2160;
// Playwright's headless shell is steadier for batch screenshots; fall back to desktop Chrome.
const SHELL = path.join(process.env.HOME ?? "", "Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell");
const CHROME = fs.existsSync(SHELL) ? SHELL : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const ROOT = path.resolve(__dirname, "..");

// Direction palettes, matching .day-card in globals.css.
const PALETTES: Record<string, { bg: string; ink: string; strong: string; soft: string; accent: string }> = {
  East: { bg: "#d39a7c", ink: "#2e130a", strong: "#6e2c18", soft: "#bf8164", accent: "#a8401f" },
  North: { bg: "#e7dfcc", ink: "#221c12", strong: "#6f6248", soft: "#cfc4aa", accent: "#a8862f" },
  West: { bg: "#8fa08a", ink: "#141c14", strong: "#2b3a2b", soft: "#778a72", accent: "#2f5e4e" },
  South: { bg: "#e4b56f", ink: "#2c1a08", strong: "#6a3c15", soft: "#cf9d58", accent: "#c0601f" },
};

const COPY = {
  en: {
    day: (n: number, total: number) => `Day ${n} of ${total}`,
    welcome: (name: string) => `Welcome to Templia, ${name}`,
    farewell: (name: string) => `Safe travels, ${name}`,
    farewellSub: "The road goes on with you",
    footer: (name: string) => `For ${name} · Templia Art · Tulum`,
    qr: "Your journey calendar",
    locale: "en-US",
  },
  es: {
    day: (n: number, total: number) => `Día ${n} de ${total}`,
    welcome: (name: string) => `Bienvenido a Templia, ${name}`,
    farewell: (name: string) => `Buen viaje, ${name}`,
    farewellSub: "El camino sigue contigo",
    footer: (name: string) => `Para ${name} · Templia Art · Tulum`,
    qr: "Tu calendario del viaje",
    locale: "es-MX",
  },
};

function glyphSvg(sign: DaySign): string {
  return fs
    .readFileSync(path.join(ROOT, "glyphs", sign.svgFile), "utf8")
    .replace(/<\?xml[^>]*\?>/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<style[\s\S]*?<\/style>/, "")
    .replace(/class="st0"/g, 'fill="currentColor"')
    .replace(/\s(id|style|x|y|xml:space|enable-background)="[^"]*"/g, "");
}

/** A QR code as an SVG of square modules, drawn in `color` on a transparent ground. */
function qrSvg(text: string, color: string): string {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const n = modules.size;
  const q = 2; // quiet zone, in modules; the pale panel behind it adds more
  let d = "";
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) if (modules.get(y, x)) d += `M${x + q} ${y + q}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 2 * q} ${n + 2 * q}" shape-rendering="crispEdges"><path fill="${color}" d="${d}"/></svg>`;
}

/** The tone as a Maya bar-and-dot numeral: dots above, bars below. */
function toneNumeral(n: number, color: string): string {
  const bars = Math.floor(n / 5);
  const dots = n % 5;
  const unit = 52;
  const width = 420;
  let y = 0;
  let out = "";
  if (dots) {
    const gap = 30;
    const total = dots * unit + (dots - 1) * gap;
    for (let i = 0; i < dots; i++) {
      out += `<circle cx="${(width - total) / 2 + unit / 2 + i * (unit + gap)}" cy="${unit / 2}" r="${unit / 2}" fill="${color}"/>`;
    }
    y = unit + 26;
  }
  for (let i = 0; i < bars; i++) {
    out += `<rect x="0" y="${y}" width="${width}" height="${unit * 0.8}" rx="${unit * 0.4}" fill="${color}"/>`;
    y += unit * 0.8 + 22;
  }
  return `<svg viewBox="0 0 ${width} ${y}" width="${width}" height="${y}">${out}</svg>`;
}

/** Strip a leading "Departure · 7 E · " or "12 K'at · " so the title stands alone. */
function bareTitle(title: string): string {
  return title.split(" · ").pop()!.trim();
}

/** The day's closing sentence — the descriptions end with "<Kin> is a day to …". */
function essence(description: string): string {
  const sentences = description.match(/[^.!?]+[.!?]+/g) ?? [description];
  return sentences[sentences.length - 1].trim();
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function render(args: {
  guest: string;
  index: number;
  total: number;
  date: Date;
  title: string;
  description: string;
  stay: { sign: DaySign; label: string }[];
  lang: "en" | "es";
  url: string;
}): string {
  const { guest, index, total, date, lang } = args;
  const t = COPY[lang];
  const kin = getTzolkinDate(date);
  const pal = PALETTES[kin.daySign.direction];
  const first = index === 0;
  const last = index === total - 1;
  const when = date.toLocaleDateString(t.locale, { weekday: "long", month: "long", day: "numeric" });

  const headline = first ? t.welcome(guest) : last ? t.farewell(guest) : "";
  const stayRow = args.stay
    .map((d, i) => {
      const state = i < index ? "past" : i === index ? "now" : "next";
      return `<div class="kin ${state}"><div class="mini">${glyphSvg(d.sign)}</div><span>${esc(d.label)}</span></div>`;
    })
    .join("");

  return `<!doctype html>
<html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;1,400;1,500&family=Inter:wght@400;500&display=block" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${W}px; height: ${H}px; overflow: hidden; }
  body {
    background: ${pal.bg};
    color: ${pal.ink};
    font-family: "Cormorant Garamond", Georgia, serif;
    position: relative;
  }
  /* soft paper grain and a vignette so it reads as a print, not a screen */
  body::before {
    content: ""; position: absolute; inset: 0;
    background:
      radial-gradient(ellipse at 30% 45%, rgba(255,255,255,0.18), transparent 60%),
      radial-gradient(ellipse at center, transparent 55%, rgba(0,0,0,0.16) 100%);
  }
  .frame { position: absolute; inset: 120px 180px; display: grid; grid-template-columns: 1300px 1fr; column-gap: 200px; }
  .art { display: flex; flex-direction: column; align-items: center; justify-content: center; color: ${pal.strong}; gap: 70px; }
  .art .glyph svg { width: 1000px; height: auto; display: block; filter: drop-shadow(0 18px 30px rgba(0,0,0,0.12)); }
  .text { display: flex; flex-direction: column; justify-content: center; padding-bottom: 260px; }
  .headline { max-width: 1520px; font-size: 150px; font-weight: 500; line-height: 1.02; margin-bottom: 90px; letter-spacing: -1px; }
  .eyebrow { font-family: Inter, sans-serif; font-size: 50px; letter-spacing: 10px; text-transform: uppercase; color: ${pal.strong}; margin-bottom: 50px; }
  .kinname { font-size: ${headline ? 190 : 300}px; font-weight: 500; line-height: 0.95; letter-spacing: -2px; }
  .meaning { font-family: Inter, sans-serif; font-size: 52px; letter-spacing: 6px; text-transform: uppercase; color: ${pal.accent}; margin: 40px 0 70px; }
  .title { font-size: ${headline ? 96 : 118}px; font-style: italic; line-height: 1.08; margin-bottom: 50px; }
  .essence { font-size: 64px; line-height: 1.35; max-width: 1850px; color: ${pal.strong}; }
  .rule { width: 260px; height: 4px; background: ${pal.accent}; margin: 0 0 60px; opacity: 0.8; }
  .stay { position: absolute; left: 180px; right: 180px; bottom: 120px; display: flex; justify-content: space-between; align-items: flex-end; }
  .kin { display: flex; flex-direction: column; align-items: center; gap: 18px; width: 220px; color: ${pal.strong}; }
  .kin .mini svg { width: 120px; height: auto; display: block; }
  .kin span { font-family: Inter, sans-serif; font-size: 30px; letter-spacing: 2px; white-space: nowrap; }
  .kin.past { opacity: 0.38; }
  .kin.next { opacity: 0.6; }
  .kin.now { color: ${pal.ink}; }
  .kin.now .mini svg { width: 170px; }
  .kin.now span { font-weight: 500; }
  .kin.now::after { content: ""; width: 14px; height: 14px; border-radius: 50%; background: ${pal.accent}; }
  .qr { position: absolute; right: 180px; top: 230px; display: flex; flex-direction: column; align-items: center; gap: 26px; }
  .qr .code { width: 380px; height: 380px; padding: 18px; background: rgba(255,255,255,0.55); border-radius: 18px; }
  .qr .code svg { width: 100%; height: 100%; display: block; }
  .qr span { font-family: Inter, sans-serif; font-size: 30px; letter-spacing: 3px; color: ${pal.strong}; }
  .footer { position: absolute; right: 180px; top: 120px; font-family: Inter, sans-serif; font-size: 34px; letter-spacing: 6px; text-transform: uppercase; color: ${pal.strong}; opacity: 0.75; }
</style></head>
<body>
  <div class="footer">${esc(t.footer(guest))}</div>
  <div class="qr"><div class="code">${qrSvg(args.url, pal.ink)}</div><span>${esc(t.qr)}</span></div>
  <div class="frame">
    <div class="art">
      <div class="tone">${toneNumeral(kin.tone.number, pal.strong)}</div>
      <div class="glyph">${glyphSvg(kin.daySign)}</div>
    </div>
    <div class="text">
      ${headline ? `<div class="headline">${esc(headline)}</div>` : ""}
      <div class="eyebrow">${esc(t.day(index + 1, total))} · ${esc(when)}</div>
      <div class="kinname">${esc(kin.displayName)}</div>
      <div class="meaning">${esc(kin.daySign.englishName)} · ${esc(kin.tone.meaning)}</div>
      <div class="rule"></div>
      <div class="title">${esc(bareTitle(args.title))}</div>
      <div class="essence">${esc(last ? t.farewellSub + ". " + essence(args.description) : essence(args.description))}</div>
    </div>
  </div>
  <div class="stay">${stayRow}</div>
</body></html>`;
}

/** Shown between stays: the house, Tulum, and the 20 day signs, with a QR code to the site. */
function renderGeneral(lang: "en" | "es"): string {
  const pal = PALETTES.North;
  const t = lang === "es"
    ? { eyebrow: "Tulum · Quintana Roo · México", head: "Un lugar guiado por el calendario maya",
        body: "Cada huésped de Templia Art recibe un viaje trazado sobre los 260 días del Tzolk'in sagrado: un signo, un sentido, para cada día de su estancia.",
        qr: "Descubre Templia" }
    : { eyebrow: "Tulum · Quintana Roo · Mexico", head: "A stay guided by the Maya calendar",
        body: "Every guest at Templia Art receives a journey mapped to the 260 days of the sacred Tzolk'in: one day sign, one meaning, for each day of the stay.",
        qr: "Discover Templia" };
  const photo = "file://" + path.join(ROOT, "public/assets/images/image006.jpg");
  const logo = fs.readFileSync(path.join(ROOT, "public/assets/images/logo.svg"), "utf8")
    .replace(/<\?xml[^>]*\?>/, "").replace(/fill="#3A3A3A"/g, `fill="${pal.ink}"`);
  const signs = DAY_SIGNS.map((d) => `<div class="sign">${glyphSvg(d)}</div>`).join("");
  const url = `https://templia.art/?via=frame${lang === "es" ? "&lang=es" : ""}`;
  return `<!doctype html>
<html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;1,400&family=Inter:wght@400;500&display=block" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${W}px; height: ${H}px; overflow: hidden; }
  body { background: ${pal.bg}; color: ${pal.ink}; font-family: "Cormorant Garamond", Georgia, serif; position: relative; }
  body::before { content: ""; position: absolute; inset: 0;
    background: radial-gradient(ellipse at 70% 40%, rgba(255,255,255,0.22), transparent 60%),
                radial-gradient(ellipse at center, transparent 55%, rgba(0,0,0,0.12) 100%); }
  .photo { position: absolute; left: 0; top: 0; bottom: 0; width: 1700px;
    background: url("${photo}") center 40% / cover; }
  .photo::after { content: ""; position: absolute; inset: 0; box-shadow: inset -30px 0 60px rgba(0,0,0,0.08); }
  .text { position: absolute; left: 1960px; right: 220px; top: 0; bottom: 520px; display: flex; flex-direction: column; justify-content: center; }
  .logo svg { width: 1100px; height: auto; display: block; margin-bottom: 90px; }
  .eyebrow { font-family: Inter, sans-serif; font-size: 46px; letter-spacing: 10px; text-transform: uppercase; color: ${pal.strong}; margin-bottom: 60px; }
  .head { font-size: 128px; font-weight: 500; line-height: 1.04; letter-spacing: -1px; margin-bottom: 60px; }
  .rule { width: 220px; height: 3px; background: ${pal.accent}; margin-bottom: 60px; }
  .body { font-size: 62px; line-height: 1.32; max-width: 1450px; color: ${pal.strong}; }
  .signs { position: absolute; left: 1960px; right: 220px; bottom: 150px; display: grid; grid-template-columns: repeat(10, 1fr); row-gap: 40px; color: ${pal.strong}; opacity: 0.7; }
  .sign svg { width: 108px; height: auto; display: block; margin: 0 auto; }
  .qr { position: absolute; right: 220px; top: 150px; display: flex; flex-direction: column; align-items: center; gap: 26px; }
  .qr .code { width: 360px; height: 360px; padding: 18px; background: rgba(255,255,255,0.6); border-radius: 18px; }
  .qr .code svg { width: 100%; height: 100%; display: block; }
  .qr span { font-family: Inter, sans-serif; font-size: 30px; letter-spacing: 3px; color: ${pal.strong}; }
</style></head>
<body>
  <div class="photo"></div>
  <div class="qr"><div class="code">${qrSvg(url, pal.ink)}</div><span>${esc(t.qr)}</span></div>
  <div class="text">
    <div class="logo">${logo}</div>
    <div class="eyebrow">${esc(t.eyebrow)}</div>
    <div class="head">${esc(t.head)}</div>
    <div class="rule"></div>
    <div class="body">${esc(t.body)}</div>
  </div>
  <div class="signs">${signs}</div>
</body></html>`;
}

function shoot(htmlPath: string, pngPath: string) {
  const shot = () => execFileSync(CHROME, [
    ...(CHROME === SHELL ? [] : ["--headless=new"]), "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
    `--window-size=${W},${H}`, "--virtual-time-budget=8000", "--allow-file-access-from-files",
    `--screenshot=${pngPath}`, `file://${htmlPath}`,
  ], { stdio: "ignore" });
  try { shot(); } catch { shot(); }
}

function main() {
  const argv = process.argv.slice(2);
  const file = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--lang");
  if (!file && !argv.includes("--general")) throw new Error("usage: frame-images.ts <guest file, e.g. 2026-12-09> [--lang es] [--html]");
  const lang = (argv.includes("--lang") ? argv[argv.indexOf("--lang") + 1] : "en") as "en" | "es";
  const htmlOnly = argv.includes("--html");
  if (argv.includes("--general")) {
    const outDir = path.join(ROOT, "frame", "general", lang);
    fs.mkdirSync(outDir, { recursive: true });
    const htmlPath = path.join(outDir, "templia-tulum.html");
    fs.writeFileSync(htmlPath, renderGeneral(lang));
    if (!htmlOnly) { shoot(htmlPath, path.join(outDir, "templia-tulum.png")); fs.unlinkSync(htmlPath); }
    console.log(`→ ${path.relative(ROOT, outDir)}`);
    return;
  }

  if (!file) return;
  const { slug, journey } = parseGuestFile(file.endsWith(".md") ? file : `${file}.md`);
  const guest = journey.guestName ?? "Guest";
  const days = lang === "es" && journey.es ? journey.es.days : journey.days;
  const dates = days.map((d) => new Date(d.date + "T12:00:00"));
  const stay = dates.map((d) => {
    const k = getTzolkinDate(d);
    return { sign: k.daySign, label: k.displayName };
  });

  // ?via=frame tags visits that came from scanning the TV, like ?via=guest for the message link.
  const url = `https://templia.art/journey/${slug}-${guestNameSlug(guest)}/?via=frame${lang === "es" ? "&lang=es" : ""}`;
  console.log(url);

  const outDir = path.join(ROOT, "frame", `${slug}-${guestNameSlug(guest)}`, lang);
  fs.mkdirSync(outDir, { recursive: true });

  days.forEach((day, i) => {
    const name = `day-${String(i + 1).padStart(2, "0")}-${day.date}`;
    const htmlPath = path.join(outDir, `${name}.html`);
    fs.writeFileSync(htmlPath, render({ guest, index: i, total: days.length, date: dates[i], title: day.title, description: day.description, stay, lang, url }));
    if (htmlOnly) return;
    const shot = () => execFileSync(CHROME, [
      ...(CHROME === SHELL ? [] : ["--headless=new"]), "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
      `--window-size=${W},${H}`, "--virtual-time-budget=8000",
      `--screenshot=${path.join(outDir, `${name}.png`)}`, `file://${htmlPath}`,
    ], { stdio: "ignore" });
    try { shot(); } catch { shot(); }
    fs.unlinkSync(htmlPath);
    console.log(`${name}.png`);
  });
  console.log(`→ ${path.relative(ROOT, outDir)}`);
}

main();
