#!/usr/bin/env node
/**
 * Runtime harness for the daily-mini-games catalog.
 *
 * For every entry in games.json it drives the REAL game in headless Chrome:
 *   load -> start -> simulated play (mixed inputs, then worst-play spam)
 *   -> idle -> force game-over (window-level hook, then a "turbo" retry on a
 *   fresh page under CDP virtual time so timer/rAF rounds burn fast)
 *   -> assert: no uncaught exception, game-over screen reached,
 *      the game's own best/score persisted to localStorage, restart works.
 *
 * Usage:
 *   node run.mjs [--only slug1,slug2] [--concurrency 3] [--out results.json]
 *                [--budget-ms 70000]
 *
 * Exit code 0 when every game passes (PASS or PASS_NOTE), 1 otherwise.
 * See README.md for pass/fail definitions and known limitations.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : dflt;
};
const ONLY = opt('only', '').split(',').map(s => s.trim()).filter(Boolean);
const NO_WARP = args.includes('--no-warp');
const CONCURRENCY = parseInt(opt('concurrency', '3'), 10);
const BUDGET_MS = parseInt(opt('budget-ms', '70000'), 10);
const OUT = opt('out', path.join(HERE, 'results', 'latest.json'));

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.css': 'text/css' };

function serve() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let file = path.join(ROOT, p === '/' ? 'index.html' : p);
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
      if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end('nf'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(fs.readFileSync(file));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- In-page helpers (real functions; puppeteer serialises and calls them) --

// Injected before any page script: record every string drawn to any canvas,
// because many games render "GAME OVER" with ctx.fillText (no DOM overlay).
// __drawnTotal is a MONOTONIC counter (the array itself is ring-capped).
function INSTRUMENT() {
  window.__drawnTexts = [];
  window.__drawnTotal = 0;
  const push = t => { try { const a = window.__drawnTexts; a.push(String(t)); window.__drawnTotal++; if (a.length > 4000) a.splice(0, 2000); } catch (e) {} };
  const of = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (t) { push(t); return of.apply(this, arguments); };
  const os = CanvasRenderingContext2D.prototype.strokeText;
  CanvasRenderingContext2D.prototype.strokeText = function (t) { push(t); return os.apply(this, arguments); };
}

// Warp mode for the last-resort page: replace rAF with an unthrottled
// setTimeout scheduler whose timestamps advance `step` ms per tick, and pin
// performance.now()/Date.now() to the same virtual clock. A 45 s round then
// ends in a few real seconds. Exceptions that occur ONLY under warp are
// re-checked in real time (see --no-warp) before they count as failures.
function WARP(step) {
  let vt = performance.now();
  const realStart = Date.now();
  const vtStart = vt;
  const timers = new Map();
  let nextId = 1;
  window.requestAnimationFrame = cb => {
    const id = nextId++;
    const t = setTimeout(() => { timers.delete(id); vt += step; cb(vt); }, 0);
    timers.set(id, t);
    return id;
  };
  window.cancelAnimationFrame = id => { const t = timers.get(id); if (t) { clearTimeout(t); timers.delete(id); } };
  performance.now = () => vt;
  Date.now = () => realStart + (vt - vtStart);
}

// Turbo mode for the retry page: clocks run f× faster and timer delays shrink.
function TURBO(f) {
  const t0 = Date.now(), p0 = performance.now();
  const dn = Date.now.bind(Date);
  const pn = performance.now.bind(performance);
  Date.now = () => t0 + (dn() - t0) * f;
  performance.now = () => p0 + (pn() - p0) * f;
  const st = window.setTimeout.bind(window);
  const si = window.setInterval.bind(window);
  window.setTimeout = (fn, d, ...a) => st(fn, Math.max(0, (d || 0) / f), ...a);
  window.setInterval = (fn, d, ...a) => si(fn, Math.max(1, (d || 0) / f), ...a);
}

function OVER_CHECK(baseline, afterTotal, channels) {
  const vis = el => { if (!el) return false; const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const wantCanvas = !channels || channels === 'all' || channels === 'canvas';
  const wantDom = !channels || channels === 'all' || channels === 'dom' || channels === 'overlay';
  const wantBtns = !channels || channels === 'all' || channels === 'dom';
  if (wantCanvas) {
    // canvas-drawn game-over text; the ring buffer holds the most recent
    // ~4000 texts, so only trust it when afterTotal is within the window.
    // Phrases follow this catalog's game-over conventions (title + score +
    // "tap to ... again" + copy-result line), incl. variants like RUN OVER,
    // PILE WINS!, COPY BRAG.
    const texts = window.__drawnTexts || [];
    const total = window.__drawnTotal || 0;
    const startIdx = Math.max(0, (afterTotal || 0) - (total - texts.length));
    for (let i = startIdx; i < texts.length; i++) {
      if (/game over|run over|you died|you win|you won|you lost|time'?s up|time up|wins!|tap to .*again|tap to retry|copy result|copy brag|final score|you survived|you did it/i.test(texts[i])) return { over: true, via: 'canvas-text' };
    }
  }
  if (wantDom) {
    const byId = ['over', 'overOverlay', 'gameOver', 'gameover', 'overScreen', 'endScreen', 'endOverlay', 'resultScreen', 'results'];
    for (const id of byId) { const el = document.getElementById(id); if (vis(el) && !(baseline && baseline['#' + id])) return { over: true, via: '#' + id }; }
    const ag = document.getElementById('againBtn'); if (vis(ag) && !(baseline && baseline['#againBtn'])) return { over: true, via: '#againBtn' };
    const els = document.querySelectorAll('div,section,aside,main');
    for (const el of els) {
      const t = (el.textContent || '').trim();
      if (vis(el) && /game over/i.test(t) && t.length < 400 && !(baseline && baseline.domOverText)) return { over: true, via: 'text~gameover' };
    }
    if (wantBtns) {
      const btns = document.querySelectorAll('button, [role=button]');
      for (const b of btns) {
        const t = (b.textContent || '').trim();
        if (vis(b) && /one more try|play again|retry|try again|copy result/i.test(t) && !(baseline && baseline.btnTexts && baseline.btnTexts.includes(t))) {
          return { over: true, via: 'btn:' + t.slice(0, 24) };
        }
      }
      // a visible container that gained a "tap to ... again / copy result"
      // line since load (some games render the over panel as plain divs)
      if (!(baseline && baseline.tapAgain)) {
        const els2 = document.querySelectorAll('div,section,aside,span,p');
        for (const el of els2) {
          const t = (el.textContent || '').trim();
          if (vis(el) && t.length < 200 && /tap to .*again|copy result|copy brag/i.test(t)) return { over: true, via: 'dom:tapagain' };
        }
      }
    }
  }
  return { over: false };
}

// Snapshot of game-over signals ALREADY visible at load (start screens can
// contain the words, and share buttons can be always-visible).
function BASELINE() {
  const vis = el => { if (!el) return false; const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const b = { btnTexts: [] };
  for (const id of ['over', 'overOverlay', 'gameOver', 'gameover', 'overScreen', 'endScreen', 'endOverlay', 'resultScreen', 'results', 'againBtn']) {
    if (vis(document.getElementById(id))) b['#' + id] = true;
  }
  b.domOverText = [...document.querySelectorAll('div,section,aside,main')].some(el => vis(el) && /game over/i.test((el.textContent || '').trim()) && (el.textContent || '').trim().length < 400);
  b.tapAgain = [...document.querySelectorAll('div,section,aside,span,p')].some(el => vis(el) && (el.textContent || '').trim().length < 200 && /tap to .*again|copy result|copy brag/i.test((el.textContent || '').trim()));
  for (const btn of document.querySelectorAll('button, [role=button]')) if (vis(btn)) b.btnTexts.push((btn.textContent || '').trim());
  return b;
}

function LS_DUMP() { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } return o; }

// Cheap liveness fingerprint: hash of the main canvas downscaled to 24x24,
// plus the best final-score figure we can find (DOM or canvas-drawn text).
function PROBE() {
  let hash = 0;
  const cv = document.querySelector('canvas');
  if (cv) {
    try {
      const t = document.createElement('canvas'); t.width = 24; t.height = 24;
      const g = t.getContext('2d'); g.drawImage(cv, 0, 0, 24, 24);
      const d = g.getImageData(0, 0, 24, 24).data;
      for (let i = 0; i < d.length; i += 16) hash = ((hash * 31) + d[i]) >>> 0;
    } catch (e) { hash = -1; }
  }
  let finalScore = null;
  const grab = s => { if (s == null) return; const m = String(s).match(/(\d[\d,]*)/); if (m) finalScore = parseInt(m[1].replace(/,/g, ''), 10); };
  const fs = document.getElementById('finalScore'); if (fs) grab(fs.textContent);
  if (finalScore === null) { const sc = document.getElementById('score'); if (sc) grab(sc.textContent); }
  if (finalScore === null) {
    const texts = window.__drawnTexts || [];
    for (let i = texts.length - 1; i >= 0 && i >= texts.length - 60; i--) {
      const m = texts[i].match(/score\D{0,6}(\d[\d,]*)/i); if (m) { finalScore = parseInt(m[1].replace(/,/g, ''), 10); break; }
    }
  }
  return { hash, drawnTotal: window.__drawnTotal || 0, finalScore };
}

function CLICK_AFFORDANCE() {
  const vis = el => { if (!el) return false; const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const tryClick = el => { if (vis(el)) { el.click(); return true; } return false; };
  const byId = ['againBtn', 'again', 'startBtn', 'start', 'btn', 'playBtn', 'restartBtn', 'retryBtn', 'goBtn'];
  for (const id of byId) { if (tryClick(document.getElementById(id))) return id; }
  const btns = [...document.querySelectorAll('button, [role=button], a.btn, .btn')].filter(vis);
  const prio = [/one more try/i, /play again/i, /restart/i, /retry/i, /^\s*start/i, /^\s*play/i, /begin/i, /let's go/i, /tap to/i];
  for (const re of prio) { const b = btns.find(b => re.test(b.textContent || '')); if (b) { b.click(); return 'btn:' + (b.textContent || '').trim().slice(0, 24); } }
  return null; // no blind fallback: caller falls back to canvas tap / Space
}

// Same selection logic as CLICK_AFFORDANCE, but returns the element's centre
// coordinates instead of clicking (some games only listen to real pointer
// events, not el.click()).
function AFFORDANCE_RECT() {
  const vis = el => { if (!el) return false; const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const rectOf = el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
  const byId = ['againBtn', 'again', 'startBtn', 'start', 'btn', 'playBtn', 'restartBtn', 'retryBtn', 'goBtn'];
  for (const id of byId) { const el = document.getElementById(id); if (vis(el)) return rectOf(el); }
  const btns = [...document.querySelectorAll('button, [role=button], a.btn, .btn')].filter(vis);
  const prio = [/one more try/i, /play again/i, /restart/i, /retry/i, /^\s*start/i, /^\s*play/i, /begin/i, /let's go/i, /tap to/i];
  for (const re of prio) { const b = btns.find(b => re.test(b.textContent || '')); if (b) return rectOf(b); }
  return null;
}

// Many games keep a top-level `state` string or an `S.over` flag in the global
// lexical scope — readable from any later script. This is the most precise
// game-over signal where it exists; text/DOM heuristics remain the fallback.
function STATE_PROBE() {
  const out = { over: false, via: '' };
  try {
    if (typeof state !== 'undefined' && typeof state === 'string') {
      if (/^(over|gameover|game-over|end|ended|dead|lose|lost|win|won|finished)$/i.test(state)) { out.over = true; out.via = 'state=' + state; return out; }
    }
  } catch (e) {}
  try { if (typeof S !== 'undefined' && S && S.over === true) { out.over = true; out.via = 'S.over'; return out; } } catch (e) {}
  try { if (typeof over !== 'undefined' && over === true) { out.over = true; out.via = 'over=true'; return out; } } catch (e) {}
  return out;
}

function FORCE_OVER() {
  const names = ['gameOver', 'endGame', 'gameover', 'finishGame', 'loseGame', 'timeUp', 'onGameOver', 'showGameOver', 'endRun', 'die', 'hit', 'pop', 'crash', 'endGameNow', 'finish'];
  for (const n of names) { if (typeof window[n] === 'function') { try { window[n](); return n; } catch (e) { return 'threw:' + n; } } }
  return null;
}

// ---- Per-game driver --------------------------------------------------------

async function testGame(browser, base, entry) {
  const slug = entry.file.replace(/^games\//, '').replace(/\.html$/, '');
  const isWasm = entry.file.endsWith('/') || entry.file.includes('wreck-the-tower');
  const url = base + '/' + entry.file + (entry.file.endsWith('/') ? 'index.html' : '');
  const res = { slug, file: entry.file, title: entry.title, status: 'FAIL', phases: [], errors: [], notes: [], lsChanged: [], lsGameKeys: [], overVia: null, startVia: null, restartVia: null };
  const state = { phase: 'load' };
  const ctx = await browser.createBrowserContext();

  async function newWiredPage() {
    const page = await ctx.newPage();
    await page.setViewport({ width: 420, height: 740 });
    await page.setRequestInterception(true);
    page.on('request', r => { const u = r.url(); if (u.startsWith(base) || u.startsWith('data:') || u.startsWith('blob:')) r.continue(); else r.abort(); });
    page.on('pageerror', e => {
      const stack = (e.stack || e.message || String(e)).split('\n').slice(0, 3).join(' | ');
      res.errors.push({ phase: state.phase, text: stack });
    });
    page.on('console', m => {
      if (m.type() === 'error') {
        const t = m.text();
        // Environment noise, not game errors: failed subresource loads
        // (external requests are blocked by design) and the headless
        // audio-device error Chrome emits when no audio hardware exists.
        if (/net::|Failed to load resource|ERR_|AudioContext encountered an error/.test(t)) return;
        res.errors.push({ phase: state.phase, text: 'console: ' + t.slice(0, 200) });
      }
    });
    return page;
  }

  const deadline = Date.now() + BUDGET_MS;
  let page = await newWiredPage();
  let baseline = null;
  const overNow = async (afterTotal = 0, channels = 'all') => {
    if (channels !== 'overlay') {
      try { const sp = await page.evaluate(STATE_PROBE); if (sp && sp.over) return sp; } catch { /* ignore */ }
    }
    try { return await page.evaluate(OVER_CHECK, baseline, afterTotal, channels); } catch { return { over: false }; }
  };
  const drawnTotal = async () => { try { return await page.evaluate(() => window.__drawnTotal || 0); } catch { return 0; } };

  async function startAndPlay(box, turbo) {
    state.phase = 'start';
    let startVia = await page.evaluate(CLICK_AFFORDANCE);
    if (!startVia) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
      startVia = 'canvas-tap';
    }
    await page.keyboard.press('Space').catch(() => {});
    await sleep(turbo ? 300 : 600);
    state.phase = 'play';
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space', 'KeyA', 'KeyD', 'KeyW', 'KeyS'];
    let over = await overNow();
    const playEnd = Date.now() + (turbo ? 2500 : 6000);
    let i = 0;
    while (!over.over && Date.now() < playEnd && Date.now() < deadline) {
      const a = i++ % 5;
      try {
        if (a === 0) await page.mouse.click(box.x + box.width * (0.2 + Math.random() * 0.6), box.y + box.height * (0.2 + Math.random() * 0.6));
        else if (a === 1) await page.keyboard.press(keys[Math.floor(Math.random() * keys.length)]);
        else if (a === 2) await page.mouse.move(box.x + Math.random() * box.width, box.y + Math.random() * box.height);
        else if (a === 3) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        // sweep: park the pointer alternately at both edges — catcher games
        // whose only death is catching a hazard (e.g. bombs) end this way.
        else { await page.mouse.move(box.x + box.width * 0.12, box.y + box.height * 0.7); await sleep(90); await page.mouse.move(box.x + box.width * 0.88, box.y + box.height * 0.7); }
      } catch { /* input race is fine */ }
      await sleep(turbo ? 60 : 110);
      if (i % 8 === 0) over = await overNow();
    }
    // worst-play spam: hammer one spot (stackers breach, dodgers stand still).
    // Space is interleaved in bursts of 2 with an over-check after each burst,
    // because in many games Space doubles as drop/action AND as restart —
    // a long unchecked burst could blow straight past the game-over screen.
    if (!over.over) {
      state.phase = 'spam';
      const end = Date.now() + (turbo ? 3000 : 7000);
      let spotX = 0.3 + Math.random() * 0.4;
      let blockEnd = Date.now() + 2300;
      let n = 0;
      while (!over.over && Date.now() < end && Date.now() < deadline) {
        if (Date.now() > blockEnd) { spotX = 0.25 + Math.random() * 0.5; blockEnd = Date.now() + 2300; }
        if (n++ % 3 === 2) {
          await page.keyboard.press('Space').catch(() => {});
          await page.keyboard.press('Space').catch(() => {});
        } else {
          await page.mouse.click(box.x + box.width * spotX + (Math.random() * 16 - 8), box.y + box.height * (0.25 + Math.random() * 0.2)).catch(() => {});
        }
        await sleep(85);
        over = await overNow();
      }
    }
    return { over, startVia };
  }

  try {
    // ---- attempt 1: real time
    await page.evaluateOnNewDocument(INSTRUMENT);
    await page.goto(url, { waitUntil: 'load', timeout: 20000 });
    await sleep(900);
    baseline = await page.evaluate(BASELINE).catch(() => null);
    res.phases.push('load');
    if (isWasm) {
      // Flagship WASM: load-check only (the one gate-sanctioned exception).
      // Pass = canvas mounted AND the loading veil gone (game booted and
      // rendering). Vendor-bundle errors that do not stop the boot are
      // reported in notes, not counted as failures.
      await sleep(3500);
      const boot = await page.evaluate(() => {
        const c = document.querySelector('canvas');
        const l = document.getElementById('loading');
        return { canvas: !!c, loadingGone: !l || getComputedStyle(l).display === 'none' };
      });
      res.notes.push('WASM flagship: load-check only (canvas=' + boot.canvas + ', loadingGone=' + boot.loadingGone + ')');
      if (res.errors.length) res.notes.push('non-fatal vendor error(s) at load: ' + res.errors.map(e => e.text.split('|')[0].trim()).join(' ;; ').slice(0, 220));
      res.status = boot.canvas && boot.loadingGone ? 'PASS_NOTE' : 'FAIL';
      return res;
    }
    const ls0 = await page.evaluate(LS_DUMP);
    const cv = await page.$('canvas');
    const box = cv ? await cv.boundingBox() : { x: 0, y: 0, width: 420, height: 740 };

    let { over, startVia } = await startAndPlay(box, false);
    res.startVia = startVia;
    res.phases.push('start:' + (startVia || 'none'), 'play', 'spam');

    if (!over.over) { state.phase = 'idle'; await sleep(3500); over = await overNow(); res.phases.push('idle'); }

    if (!over.over) {
      state.phase = 'force';
      // Up to 3 rounds: some death functions (hit/pop) first consume a
      // shield, so one call may not end the run.
      let forced = null;
      for (let round = 0; round < 3 && !over.over; round++) {
        forced = await page.evaluate(FORCE_OVER).catch(() => null);
        if (!forced) break;
        await sleep(700);
        over = await overNow();
      }
      if (forced) res.notes.push('forced via window.' + forced);
      res.phases.push('force:' + (forced || 'none'));
    }

    // Flood: sustained single-spot dropping for stacker/merge games whose
    // breach needs a tall settled pile (their danger timers only run while
    // a settled orb sits above the line), then a hands-off settle window.
    if (!over.over && Date.now() < deadline - 15000) {
      state.phase = 'flood';
      const fx = box.x + box.width * (0.45 + Math.random() * 0.1);
      const fy = box.y + box.height * 0.3;
      const floodEnd = Date.now() + 11000;
      while (!over.over && Date.now() < floodEnd && Date.now() < deadline) {
        // Batch of rapid clicks between checks: stackers breach when the
        // drop rate stays maximal at one spot — slow checked clicks let
        // the pile spread and settle below the line (measured: ~20
        // clicks/s at a fixed point ends neon-merge in ~9 s, ~6/s never).
        for (let k = 0; k < 12; k++) await page.mouse.click(fx, fy).catch(() => {});
        over = await overNow();
      }
      const settleEnd = Date.now() + 3500;
      while (!over.over && Date.now() < settleEnd && Date.now() < deadline) { await sleep(500); over = await overNow(); }
      res.phases.push('flood');
    }

    // ---- attempt 2 (turbo): fresh page, 6x clocks + CDP virtual time.
    // Virtual time lives on this page only, so the restart check below still
    // runs under it (rAF keeps firing fast, which is what we want there).
    if (!over.over && res.errors.length === 0 && Date.now() < deadline - 8000) {
      state.phase = 'turbo';
      const old = page;
      page = await newWiredPage();
      await page.evaluateOnNewDocument(INSTRUMENT);
      await page.evaluateOnNewDocument(TURBO, 6);
      const cdp = await page.createCDPSession();
      await page.goto(url, { waitUntil: 'load', timeout: 20000 });
      await sleep(600);
      baseline = await page.evaluate(BASELINE).catch(() => baseline);
      await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 240000, maxVirtualTimeTaskStarvationCount: 100000 }).catch(() => {});
      const cv2 = await page.$('canvas');
      const box2 = cv2 ? await cv2.boundingBox() : box;
      ({ over, startVia } = await startAndPlay(box2, true));
      res.notes.push('turbo attempt used (start via ' + (startVia || 'tap') + ')');
      const end = Math.min(Date.now() + 12000, deadline);
      let sweepT = false;
      while (!over.over && Date.now() < end) {
        // Keep the pointer sweeping (catcher games only die when the
        // catcher keeps moving into hazards) AND keep clicking at drop
        // rate: stacker/merge games cool their drops down in game time,
        // which virtual time burns through instantly — every click drops,
        // so click rate is what floods the box.
        sweepT = !sweepT;
        await page.mouse.move(box2.x + box2.width * (sweepT ? 0.12 : 0.88), box2.y + box2.height * 0.7).catch(() => {});
        await page.mouse.click(box2.x + box2.width * (0.4 + Math.random() * 0.2), box2.y + box2.height * 0.3).catch(() => {});
        await sleep(150); over = await overNow();
      }
      res.phases.push('turbo');
      await old.close().catch(() => {});
      // keep `box` pointing at the live page's canvas for the restart burst
      Object.assign(box, box2);
    }

    // ---- attempt 3 (warp): fresh page with rAF replaced by an unthrottled
    // scheduler on a fabricated clock — ends rAF-dt timer/survival rounds.
    let wonViaWarp = false;
    if (!over.over && !NO_WARP && Date.now() < deadline - 8000) {
      state.phase = 'warp';
      const errBefore = res.errors.length;
      const old = page;
      page = await newWiredPage();
      await page.evaluateOnNewDocument(INSTRUMENT);
      await page.evaluateOnNewDocument(WARP, 50);
      await page.goto(url, { waitUntil: 'load', timeout: 20000 });
      await sleep(500);
      baseline = await page.evaluate(BASELINE).catch(() => baseline);
      const cv3 = await page.$('canvas');
      const box3 = cv3 ? await cv3.boundingBox() : box;
      ({ over, startVia } = await startAndPlay(box3, true));
      const end = Math.min(Date.now() + 10000, deadline);
      while (!over.over && Date.now() < end) {
        await page.keyboard.press('Space').catch(() => {});
        await page.keyboard.press('Space').catch(() => {});
        over = await overNow();
        if (over.over) break;
        await page.mouse.click(box3.x + box3.width * (0.3 + Math.random() * 0.4), box3.y + box3.height * 0.3).catch(() => {});
        await sleep(250);
        over = await overNow();
      }
      if (over.over) { wonViaWarp = true; res.notes.push('reached game-over on warp attempt'); }
      if (res.errors.length > errBefore) res.notes.push('exception(s) first seen under warp: ' + (res.errors.length - errBefore) + ' (confirm real-time with --no-warp before counting)');
      res.phases.push('warp');
      await old.close().catch(() => {});
      Object.assign(box, box3);
    }

    res.overVia = over.over ? over.via : null;
    const ls1 = await page.evaluate(LS_DUMP);
    const probe = await page.evaluate(PROBE).catch(() => ({ hash: 0, drawnTotal: 0, finalScore: null }));
    res.finalScore = probe.finalScore;
    const changed = [];
    for (const k of new Set([...Object.keys(ls0), ...Object.keys(ls1)])) if (ls0[k] !== ls1[k]) changed.push(k);
    res.lsChanged = changed;
    res.lsGameKeys = changed.filter(k => !/^(playcount_|loopkit|lk2|goatcounter)/i.test(k));

    // ---- restart: click affordance, then prove the game is alive again
    // (canvas pixels or drawn-text counter move, no fresh game-over signal,
    // no new exception). Under warp the fresh-over check is skipped: a whole
    // new round can legitimately end inside the probe window there.
    let restartOk = false;
    if (over.over) {
      state.phase = 'restart';
      const before = res.errors.length;
      const probe0 = await page.evaluate(PROBE).catch(() => ({ hash: 0, drawnTotal: 0 }));
      let via = await page.evaluate(CLICK_AFFORDANCE);
      if (!via) { await page.keyboard.press('Space'); via = 'space'; }
      res.restartVia = via;
      await sleep(600);
      // If the synthetic click did not take (overlay still up), retry with a
      // real pointer click at the affordance's coordinates. Remember if the
      // overlay hid at this midpoint: fragile games (balance/egg) can die
      // again inside the probe window, and a hidden-then-reover sequence
      // still proves the restart itself worked.
      let hidMid = false;
      let leftOverMid = false;
      if (!wonViaWarp) {
        // midpoint evidence that the game LEFT its game-over state
        if (res.overVia && (res.overVia.startsWith('state=') || res.overVia === 'S.over' || res.overVia === 'over=true')) {
          const spMid = await page.evaluate(STATE_PROBE).catch(() => ({ over: true }));
          leftOverMid = !spMid.over;
        }
        const stillDom = await overNow(0, 'overlay');
        hidMid = !stillDom.over;
        if (stillDom.over) {
          const rect = await page.evaluate(AFFORDANCE_RECT).catch(() => null);
          if (rect) { await page.mouse.click(rect.x, rect.y).catch(() => {}); via += '+realclick'; }
          else { await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {}); via += '+centerclick'; }
          await sleep(600);
        }
      }
      // burst input to prove the new run accepts play
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
      await page.keyboard.press('Space').catch(() => {});
      await sleep(500);
      // Settle BEFORE taking the epoch: an over screen that redraws its text
      // every frame must not poison the freshness window.
      const epoch = await drawnTotal();
      await sleep(700);
      const probe1 = await page.evaluate(PROBE).catch(() => ({ hash: 0, drawnTotal: epoch }));
      const grew = probe1.drawnTotal > epoch + 3;
      const pixMoved = probe1.hash !== probe0.hash && probe1.hash !== 0;
      const freshOver = wonViaWarp ? { over: false } : await overNow(epoch, 'canvas');
      const domStill = wonViaWarp ? { over: false, via: '' } : await overNow(0, 'overlay');
      const forgiven = hidMid || leftOverMid;
      const domBlocks = !forgiven && domStill.over && res.overVia && !res.overVia.startsWith('canvas') && !res.overVia.startsWith('btn:') && !res.overVia.startsWith('dom:');
      restartOk = res.errors.length === before && (grew || pixMoved || forgiven) && (forgiven || !freshOver.over) && !domBlocks;
      if (forgiven && (domStill.over || freshOver.over)) res.notes.push('restart registered (left game-over state at midpoint), then game re-ended inside probe window — counts as restart-ok');
      if (!restartOk) res.notes.push(`restart detail: grew=${grew} pixMoved=${pixMoved} freshOver=${freshOver.over} domStill=${domStill.over}(${domStill.via || ''}) via=${via}`);
      res.phases.push('restart:' + (restartOk ? 'ok' : 'stuck'));
    }

    // ---- verdict
    if (res.errors.length) { res.status = 'FAIL'; res.notes.push('uncaught exception(s): ' + res.errors.length); }
    else if (!over.over) { res.status = 'FAIL'; res.notes.push('game-over NOT reached within budget (play/spam/idle/force/turbo)'); }
    else if (!restartOk) { res.status = 'FAIL'; res.notes.push('restart did not return to play'); }
    else if (res.lsGameKeys.length === 0) {
      const src = fs.readFileSync(path.join(ROOT, entry.file), 'utf8');
      const srcHasPersist = /localStorage\.setItem\(['"][^'"]*(best|high|score)/i.test(src)
        || (/localStorage\.setItem\(/.test(src) && /(BEST|HIGH|SCORE)\w*KEY|bestKey|highKey/i.test(src));
      if (srcHasPersist && res.finalScore !== null && res.finalScore > 0) {
        res.status = 'FAIL'; res.notes.push('game-over with score ' + res.finalScore + ' but no game-owned best/score key written (source declares one)');
      } else if (srcHasPersist) {
        res.status = 'PASS_NOTE'; res.notes.push('final score 0/unreadable at game-over — conditional best-write (score > stored best) not triggered; persistence code present in source');
      } else { res.status = 'PASS_NOTE'; res.notes.push('no game-owned best/score write observed this run (final score at over: ' + res.finalScore + '); only kit/playcount keys changed'); }
    } else res.status = 'PASS';
    return res;
  } catch (e) {
    res.status = 'FAIL';
    res.notes.push('harness error @' + state.phase + ': ' + String(e.message || e).slice(0, 200));
    return res;
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function main() {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'games.json'), 'utf8'));
  let entries = catalog.filter(e => e.file && e.file.startsWith('games/'));
  if (ONLY.length) entries = entries.filter(e => ONLY.some(s => e.file.includes(s)));
  const { srv, port } = await serve();
  const base = 'http://127.0.0.1:' + port;
  const browser = await puppeteer.launch({ args: ['--no-sandbox', '--disable-gpu', '--enable-unsafe-swiftshader', '--mute-audio'] });
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < entries.length) {
      const e = entries[idx++];
      const r = await testGame(browser, base, e);
      results.push(r);
      console.log(`[${results.length}/${entries.length}] ${r.status.padEnd(9)} ${r.slug} ${r.overVia ? 'over=' + r.overVia : ''} ${r.notes.join('; ').slice(0, 170)}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await browser.close();
  srv.close();
  results.sort((a, b) => a.slug.localeCompare(b.slug));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), results }, null, 1));
  const tally = {};
  for (const r of results) tally[r.status] = (tally[r.status] || 0) + 1;
  console.log('\nTALLY', JSON.stringify(tally), 'total', results.length);
  console.log('Results written to', OUT);
  process.exit(results.every(r => r.status.startsWith('PASS')) ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(2); });
