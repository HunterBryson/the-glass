// The glass: a see-through layer over each of your screens that you and your AI both draw on.
// Clicks pass through to whatever is underneath, except on the puck or while his pen is on.
// Odie drives it over HTTP on 127.0.0.1:7931 (tools/glass.js is the friendly way in).
// One window per screen: Windows keeps a window to one display, so one big window loses the second screen.
const { app, BrowserWindow, screen, ipcMain, desktopCapturer, nativeImage, globalShortcut } = require('electron');
const { shell } = require('electron');
// Nothing ever opens or navigates inside the glass. A web link in a card goes to his real browser.
app.on('web-contents-created', (_e, c) => {
  c.setWindowOpenHandler(({ url }) => { if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url).catch(() => {}); return { action: 'deny' }; });
  c.on('will-navigate', (e, url) => { if (url === c.getURL()) return; e.preventDefault(); if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url).catch(() => {}); });
});
// The glass sits over everything and is never focused, so Windows can count it as covered and Chromium stops painting
// and slows its timers (my cursor stayed parked on his words, Nov 7). Keep it live.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
// The Den's address lives in this glass's own config.json (tools/fit.mjs writes them), so they work under any AI app. A real environment setting still wins.
try { const c = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); if (c.denUrl && !process.env.GLASS_DEN_URL) process.env.GLASS_DEN_URL = c.denUrl; } catch {}

const PORT = Number(process.env.GLASS_PORT) || 7931;
// Two parts are wired to our own setup and stay off unless you point them somewhere (see README, "Optional parts"):
// GLASS_DEN_URL: a workspace that takes dropped marks (the buttons call it the Den).
// GLASS_EAR_DIR: a local speech-to-text folder with .venv and dump_transcribe.py (ours was the Ear). Windows dictation (Win+H) works in the note box without it.
const DEN_ON = !!process.env.GLASS_DEN_URL, EAR_ON = !!process.env.GLASS_EAR_DIR;
const hideOff = w => w && !w.isDestroyed() && w.webContents.executeJavaScript(`for (const id of [${[!DEN_ON && "'den'", !DEN_ON && "'t-den'", !EAR_ON && "'mic'"].filter(Boolean).join(',')}]) document.getElementById(id)?.remove();`).catch(() => {});
// The AI's name on its cards, the puck and the note box (GLASS_NAME). Ours is Odie.
const AI_NAME = process.env.GLASS_NAME || 'Claude';
const DATA = path.join(__dirname, 'data');
const SHOTS = path.join(DATA, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
// Screenshots older than three days go, so his disk doesn't fill (his sends keep their words in events.jsonl).
try { const cut = Date.now() - 3 * 864e5; for (const f of fs.readdirSync(SHOTS)) { const p = path.join(SHOTS, f); if (fs.statSync(p).mtimeMs < cut) fs.unlinkSync(p); } } catch {}

if (!app.requestSingleInstanceLock()) app.quit();

// A trail, so a freeze or crash can be read afterwards.
const trail = m => fs.appendFile(path.join(DATA, 'glass.log'), `${new Date().toISOString()} ${m}\n`, () => {});
process.on('uncaughtException', e => trail('main error: ' + (e.stack || e)));
trail('glass starting');

let panes = []; // { win, d (display), primary }
let restoredOnce = false;
let active = null; // the pane my cursor is on
let puck = null, mode = 'off';
// Test switches, so a freeze can be pinned to one part.
const LEVEL = process.env.GLASS_LEVEL || 'screen-saver'; // screen-saver | floating | none
// The puck folded into the bubble (his pick, Nov 13: "Can we fold it into the bubble completely here?"). GLASS_PUCK=1 brings it back.
const WITH_PUCK = process.env.GLASS_PUCK === '1';
function toMirror(ch, v) { try { if (mirror && !mirror.isDestroyed()) mirror.webContents.send(ch, v); } catch {} }
const FOCUSABLE = process.env.GLASS_FOCUSABLE === '1';
const top = w => { if (LEVEL === 'none') w.setAlwaysOnTop(false); else w.setAlwaysOnTop(true, LEVEL); };
const PUCK = { w: 64, closed: 64, open: 760, right: 16, bottom: 70 };
const events = [];
let seq = 0;
const BOOT_ID = Date.now().toString(36) + '-' + process.pid; // new every start: seq numbers only mean something inside one boot
const waiters = [];

function log(e) {
  e.n = ++seq; e.at = new Date().toISOString();
  events.push(e); if (events.length > 500) events.shift();
  fs.appendFile(path.join(DATA, 'events.jsonl'), JSON.stringify(e) + '\n', () => {});
  // Wake only who was waiting before this event. (Draining in a loop let a waiter re-queue itself forever: the day-one freeze.)
  if (e.who === 'hunter' && e.op === 'send' && !e.error) {
    unread.push(e);
    // A send starts the AI's turn without a chat message, so the bubble hears it here: their words, or "look with me".
    const words = (e.marks || []).map(m => m.note || m.text || '').filter(Boolean).join(' · ');
    try { mirrorSet({ state: 'working', fresh: true, doing: 'Looking at what you sent', asked: words || (e.look ? 'Look at this with me' : 'Your marks on the glass') }); } catch {}
  }
  waiters.splice(0).forEach(w => w());
  linkSay(true);
}

// Delivery: a send stays unread until a chat of mine takes it, so nothing he sends is skipped (Nov 7).
// delivered.json holds the time of the last send I received; it outlives restarts (seq doesn't).
const DELIVERED = path.join(DATA, 'delivered.json');
let delivered;
try { delivered = JSON.parse(fs.readFileSync(DELIVERED, 'utf8')).at; } catch { delivered = new Date().toISOString(); fs.writeFileSync(DELIVERED, JSON.stringify({ at: delivered })); }
let unread = [];
try {
  unread = fs.readFileSync(path.join(DATA, 'events.jsonl'), 'utf8').split(String.fromCharCode(10)).filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(e => e && e.who === 'hunter' && e.op === 'send' && !e.error && e.at > delivered);
} catch {}
let lastAck = 0;
function ack(at) {
  if (at && at > delivered) { delivered = at; fs.writeFile(DELIVERED, JSON.stringify({ at: delivered }), () => {}); }
  unread = unread.filter(e => e.at > delivered); lastAck = Date.now(); linkSay(true);
}

// Am I connected? on: a watch of mine is waiting. busy: no watch, but I took a send in the last 15 minutes
// (I'm reading or answering). off: nobody is listening. The puck shows it, so he can see it at a glance.
let lastWaiting = 0, lastLink = '';
const link = () => waiters.length > 0 || Date.now() - lastWaiting < 20000 ? 'on' : Date.now() - lastAck < 15 * 60000 ? 'busy' : 'off';
function linkSay(force) {
  const s = { state: link(), unread: unread.length }, k = JSON.stringify(s);
  if (!force && k === lastLink) return;
  lastLink = k;
  if (puck && !puck.isDestroyed()) { puck.webContents.send('link', s); sizePuck(); }
  toMirror('link', s);
}
setInterval(() => linkSay(false), 2000);

function displaysInfo() {
  const p = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map(d => ({ id: d.id, primary: d.id === p.id, bounds: d.bounds, scale: d.scaleFactor }));
}

function build() {
  panes.forEach(p => { if (!p.win.isDestroyed()) p.win.destroy(); });
  const prim = screen.getPrimaryDisplay();
  panes = screen.getAllDisplays().map(d => {
    const win = new BrowserWindow({
      ...d.bounds, transparent: true, frame: false, resizable: false, movable: false, hasShadow: false, show: false,
      skipTaskbar: true, focusable: FOCUSABLE, alwaysOnTop: LEVEL !== 'none', fullscreenable: false, backgroundColor: '#00000000',
      // The glass is never the focused window, so Chromium would slow its timers; it needs them on time (my cursor's fade).
      webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
    });
    top(win);
    // Clicks pass through, but the glass feels the mouse go by, so it can catch it over a note he wants to grab.
    // (The day-one freeze was my waiter loop, proven Nov 7, not this.)
    win.setIgnoreMouseEvents(true, { forward: true });
    // Visible to his own screenshots (Snipping Tool, Win+Shift+S): it hides only for the instant I take a clean read.
    win.setContentProtection(false);
    win.webContents.on('did-finish-load', () => win.webContents.send('style', style));
    win.loadFile(path.join(__dirname, 'glass.html'), { query: { ai: AI_NAME } });
    const pane = { win, d, primary: d.id === prim.id };
    win.webContents.on('did-finish-load', () => {
      win.setBounds(d.bounds); win.showInactive();
      win.webContents.send('setup', { origin: { x: d.bounds.x, y: d.bounds.y }, size: { width: d.bounds.width, height: d.bounds.height } });
      if (puck && !puck.isDestroyed()) puck.moveTop();
    });
    watchWin(win, `glass ${pane.primary ? 'main' : 'second'}`);
    return pane;
  });
  active = panes.find(p => p.primary) || panes[0];
  if (WITH_PUCK) buildPuck(prim);
  // Once every screen's glass has loaded the first time, put back what was on it.
  if (!restoredOnce) Promise.all(panes.map(p => new Promise(r => p.win.webContents.once('did-finish-load', r))))
    .then(() => new Promise(r => setTimeout(r, 400))).then(() => { if (!restoredOnce) { restoredOnce = true; restoreScene(); } });
}

function watchWin(win, name) {
  win.on('unresponsive', () => trail(`${name} stopped responding`));
  win.on('responsive', () => trail(`${name} responding again`));
  win.webContents.on('render-process-gone', (_e, d) => trail(`${name} renderer gone: ${d.reason}`));
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) trail(`${name} console: ${msg}`); });
}

// He drags the puck to where he's working (his ask, Nov 9: "Sometimes I dont wanna click the keybinds so i want to
// drag the puck over to where im working"). The face sits in the window's bottom-right corner, so the drag moves that
// corner; the window still grows up and left from it when the tools open. The spot is kept in data/puck.json.
const PUCK_AT = path.join(DATA, 'puck.json');
let puckOff = { dx: 0, dy: 0 };
try { const s = JSON.parse(fs.readFileSync(PUCK_AT, 'utf8')); if (Number.isFinite(s.dx) && Number.isFinite(s.dy)) puckOff = s; } catch {}
function puckBounds(prim, open) {
  const h = open ? PUCK.open : PUCK.closed, b = prim.workArea;
  const wide = lastLink && JSON.parse(lastLink).state !== 'on' || unread.length > 0;
  const w = open ? 260 : wide ? 340 : PUCK.w;
  let ax = b.x + b.width - PUCK.right + puckOff.dx, ay = b.y + b.height - PUCK.bottom + 40 + puckOff.dy;
  // Keep the face on a screen. The face never moves when the tools open: with no room above, they open below it;
  // with no room to the left, they open to its right (the puck page flips to match).
  const d = screen.getDisplayNearestPoint({ x: Math.round(ax - 30), y: Math.round(ay - 30) }).bounds;
  ax = Math.min(Math.max(ax, d.x + PUCK.w), d.x + d.width); ay = Math.min(Math.max(ay, d.y + PUCK.closed), d.y + d.height);
  const below = ay - h < d.y, lefty = ax - w < d.x;
  const flip = (below ? 'below ' : '') + (lefty ? 'lefty' : '');
  if (flip !== puckFlip) { puckFlip = flip; if (puck && !puck.isDestroyed()) puck.webContents.send('flip', flip); }
  return { x: Math.round(lefty ? ax - PUCK.w : ax - w), y: Math.round(below ? ay - PUCK.closed : ay - h), width: w, height: h };
}
let puckFlip = '';
// The page's own mouse numbers lag while its window moves under them (the puck drifted up and away on Nov 9),
// so the drag follows the real cursor from Windows, 60 times a second, until he lets go.
let puckGrab = null, puckTick = null;
ipcMain.on('puck-drag', (_e, k, px, py) => {
  const follow = () => { if (!puckGrab) return; const c = screen.getCursorScreenPoint(); puckOff = { dx: puckGrab.dx + c.x - puckGrab.x, dy: puckGrab.dy + c.y - puckGrab.y }; sizePuck(); };
  if (k === 'start') { const c = Number.isFinite(px) ? { x: Math.round(px), y: Math.round(py) } : screen.getCursorScreenPoint(); puckGrab = { x: c.x, y: c.y, dx: puckOff.dx, dy: puckOff.dy }; clearInterval(puckTick); puckTick = setInterval(follow, 16); sizePuck(); return; }
  if (k === 'end' && puckGrab) { follow(); clearInterval(puckTick); puckGrab = null; fs.writeFile(PUCK_AT, JSON.stringify(puckOff), () => {}); sizePuck(); }
});

function buildPuck(prim) {
  if (puck && !puck.isDestroyed()) puck.destroy();
  puck = new BrowserWindow({
    ...puckBounds(prim, false), transparent: true, frame: false, resizable: false, movable: false, hasShadow: false, show: false,
    skipTaskbar: true, focusable: FOCUSABLE, alwaysOnTop: LEVEL !== 'none', fullscreenable: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  top(puck);
  puck.setContentProtection(false);
  puck.webContents.on('did-finish-load', () => puck && !puck.isDestroyed() && puck.webContents.send('style', style));
  puck.loadFile(path.join(__dirname, 'puck.html'), { query: { ai: AI_NAME } }).then(() => hideOff(puck));
  puck.webContents.on('did-finish-load', () => { puck.webContents.send('flip', puckFlip); puck.showInactive(); puck.moveTop(); linkSay(true); });
  watchWin(puck, 'puck');
}

const paneOf = wc => panes.find(p => p.win.webContents === wc);

// His marks gather here and reach me only when he presses send.
let pending = [];
// A Keep counts as something waiting for ➤ too, so ➤ lights up after a Keep even when no new mark is up (Nov 7: "I cant submit a turn").
let keptWaiting = 0;
const puckSay = () => { if (puck && !puck.isDestroyed()) puck.webContents.send('pending', pending.length + keptWaiting); toMirror('pending', pending.length + keptWaiting); };

// His pen's color and size. A color is a meaning, so his mark says what he thinks before his words do.
let style = { color: 'blue', size: 1, step: 1 };
const sayStyle = () => { for (const p of panes) p.win.webContents.send('style', style); if (puck && !puck.isDestroyed()) puck.webContents.send('style', style); toMirror('style', style); };
ipcMain.on('style', (_e, s) => { style = { ...style, ...s }; sayStyle(); sayLegend(); });
// Areas he hid: painted out of every picture the glass takes, so they never reach me (screen pixels).
let hides = [];
const meets = (a, b) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
// Paint every hidden area that falls on this display into a picture of it (bounds = that picture's screen rectangle).
function paintHides(img, bounds, list = hides) {
  const W = img.getSize().width, H = img.getSize().height, sx = W / bounds.width, sy = H / bounds.height;
  const mine = list.map(h => h.box || h).filter(b => meets(b, { x1: bounds.x, y1: bounds.y, x2: bounds.x + bounds.width, y2: bounds.y + bounds.height }));
  if (!mine.length) return img;
  const buf = img.toBitmap();
  for (const b of mine) {
    const x1 = Math.max(0, Math.floor((b.x1 - bounds.x) * sx)), x2 = Math.min(W, Math.ceil((b.x2 - bounds.x) * sx)), y1 = Math.max(0, Math.floor((b.y1 - bounds.y) * sy)), y2 = Math.min(H, Math.ceil((b.y2 - bounds.y) * sy));
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) { const k = (y * W + x) * 4; buf[k] = 0x18; buf[k + 1] = 0x14; buf[k + 2] = 0x12; buf[k + 3] = 255; }
  }
  return nativeImage.createFromBitmap(buf, { width: W, height: H });
}
// A new hidden area also goes into every picture already saved, so nothing from before it was drawn is left to open.
function paintSaved(box) {
  const ds = screen.getAllDisplays(), prim = screen.getPrimaryDisplay();
  for (const f of fs.readdirSync(SHOTS)) {
    if (!f.endsWith('.png')) continue;
    const p = path.join(SHOTS, f), m = f.match(/-(main|second)(-clean)?\.png$/);
    // Anything that isn't a whole-screen picture (crops, test frames) can't be mapped back to the screen, so it goes.
    if (!m) { fs.unlink(p, () => {}); continue; }
    const d = m[1] === 'main' ? prim : ds.find(x => x.id !== prim.id); if (!d || !meets(box, { x1: d.bounds.x, y1: d.bounds.y, x2: d.bounds.x + d.bounds.width, y2: d.bounds.y + d.bounds.height })) continue;
    try { fs.writeFileSync(p, paintHides(nativeImage.createFromPath(p), d.bounds, [box]).toPNG()); } catch (e) { trail('paint saved failed: ' + e); }
  }
}
function setMode(m) {
  mode = ['pen', 'box', 'ellipse', 'arrow', 'hl', 'step', 'hide', 'note'].includes(m) ? m : 'off'; caught.clear();
  for (const p of panes) {
    // Never make the glass focusable: on Windows that costs it its see-through (it went dark over his whole screen).
    p.win.setIgnoreMouseEvents(mode === 'off', { forward: true });
    p.win.webContents.send('mode', mode);
  }
  if (puck && !puck.isDestroyed()) { puck.webContents.send('mode', mode); puck.moveTop(); }
  toMirror('mode', mode);
  sayLegend();
  log({ who: 'hunter', op: 'mode', mode });
}

// His keys (Nov 7 night, after the mouse app wouldn't keep a bind: "give me a keybind I can use on my keyboard easily").
// Left hand only: thumb on Alt, fingers on the keys beside it. Heard system-wide without the glass taking focus.
// Pressing a tool's key again turns it off. Picked to dodge Firefox's Alt menus (F E V S B T H), Chrome's Alt+D
// and NVIDIA's Alt+Z.
// Second layout, from his first real use: "alt+5 is impossible to it. alt +4 is unreliable. Alt + 1-3 is alright even
// thoguht its a stretch." So the tools sit on the home row under his fingers. These take over Chrome's Alt+D and
// Firefox's Alt+F/Alt+S menus everywhere; Ctrl+L still reaches the address bar. Alt+Z stays NVIDIA's.
const KEYS = { 'Alt+A': 'note', 'Alt+R': 'pen', 'Alt+S': 'box', 'Alt+D': 'ellipse', 'Alt+F': 'hl', 'Alt+V': 'arrow',
  'Alt+X': 'off', 'Alt+C': 'color', 'Alt+W': 'undo', 'Alt+Q': 'send', 'Alt+E': 'clear', 'Alt+K': 'legend' };
// His ask the same night: "where is my key to clear the glass? ... I need to have this keybind box up all the time".
// Clear is Alt+E. The key list stays up by the puck (drag it anywhere; it remembers), and Alt+K hides or
// shows it. It lights the tool that's on and shows the pen's color, so it's also how he sees what a key just did.
const KEY_NAMES = { note: 'text box', pen: 'pen', box: 'box', ellipse: 'circle', hl: 'highlighter', arrow: 'arrow', off: 'tool off',
  color: 'color', undo: 'undo', send: 'send ➤ · nothing marked = look with me', clear: 'clear glass', legend: 'keep this list up' };
const SWATCH = { blue: '#6cc6ff', red: '#ff5a5a', green: '#3fb950', yellow: '#ffe14d' };
let legend = null, legendOn = false; // false: it shows with the puck (hover); Alt+K keeps it up
function legendHtml() {
  const rows = Object.entries(KEYS).map(([k, a]) => `<div class="r" data-a="${a}"><b>${k.replace('Alt+', '')}</b><span>${KEY_NAMES[a]}${a === 'color' ? ' <i id="sw"></i>' : ''}</span></div>`).join('');
  return `<!doctype html><meta charset="utf-8"><style>
    html,body{margin:0;background:transparent;font-family:"Segoe UI",system-ui,sans-serif;user-select:none;overflow:hidden}
    .box{margin:6px;padding:10px 12px 8px;background:rgba(21,23,28,.94);border:2px solid #f5a524;border-radius:12px;color:#f4f4f2;
      box-shadow:0 0 0 3px rgba(0,0,0,.7),0 0 18px rgba(245,165,36,.3)}
    .h{font:700 12px/1 "Segoe UI";letter-spacing:.07em;text-transform:uppercase;color:#f5a524;margin:0 0 8px}
    .r{display:flex;align-items:center;gap:10px;padding:3px 4px;border-radius:6px;font-size:16px}
    .r b{display:inline-block;min-width:26px;text-align:center;padding:2px 0;border-radius:5px;background:#2a2e36;font-weight:700}
    .r.on{background:rgba(245,165,36,.22)} .r.on b{background:#f5a524;color:#15171c}
    #sw{display:inline-block;width:12px;height:12px;border-radius:50%;margin-left:4px;vertical-align:-1px}
  </style><div class="box"><div class="h">Hold Alt +</div>${rows}</div><script>
    window.show=(mode,color)=>{document.querySelectorAll('.r').forEach(r=>r.classList.toggle('on',r.dataset.a===mode));
      const s=document.getElementById('sw'); if(s) s.style.background=color;};
  </script>`;
}
function sayLegend() { if (legend && !legend.isDestroyed()) legend.webContents.executeJavaScript(`show(${JSON.stringify(mode)}, ${JSON.stringify(SWATCH[style.color] || SWATCH.blue)})`).catch(() => {}); }
// He drags it wherever he wants (his catch: "why can i not move this around buddy?"), and it stays there next time.
const LEGEND_AT = path.join(DATA, 'legend.json');
function buildLegend() {
  const b = screen.getPrimaryDisplay().workArea, w = 250, h = 52 + Object.keys(KEYS).length * 31;
  let at = { x: b.x + b.width - w - 300, y: b.y + b.height - h - 10 };
  try { const s = JSON.parse(fs.readFileSync(LEGEND_AT, 'utf8')); if (screen.getAllDisplays().some(d => s.x >= d.bounds.x - w / 2 && s.x < d.bounds.x + d.bounds.width - w / 2 && s.y >= d.bounds.y && s.y < d.bounds.y + d.bounds.height - 40)) at = s; } catch {}
  legend = new BrowserWindow({ ...at, width: w, height: h, transparent: true, frame: false,
    resizable: false, movable: false, hasShadow: false, skipTaskbar: true, focusable: false, show: false, backgroundColor: '#00000000' });
  top(legend);
  // It is as tall as its rows really are (the send row wraps; the old guess cut the last key off, Nov 13).
  legend.webContents.on('did-finish-load', async () => {
    try { const hh = await legend.webContents.executeJavaScript('document.querySelector(".box").getBoundingClientRect().height'); if (hh > 50) legend.setBounds({ ...legend.getBounds(), height: Math.ceil(hh) + 14 }); } catch {}
    sayLegend(); placeLegend();
  });
  legend.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(legendHtml()));
}
// One thing with the puck (his ask, Nov 13: "wrap both of these into the same thing so there are not two boxes... it can
// collapse on itself when its not in use but I can easily pull it up again... by hovering the puck"). The list sits
// against the puck's tools, shows while the puck is open under his hand, and goes away with it. Alt+K keeps it up.
function placeLegend() {
  if (legend && !legend.isDestroyed() && !WITH_PUCK) return placeLegendByMirror();
  if (!legend || legend.isDestroyed() || !puck || puck.isDestroyed()) return;
  const want = !puckGrab && (legendOn || puckOpen);
  if (!want) { if (legend.isVisible()) legend.hide(); return; }
  const pb = puckBounds(screen.getPrimaryDisplay(), true), lb = legend.getBounds();
  const lefty = puckFlip.includes('lefty'), below = puckFlip.includes('below');
  const d = screen.getDisplayNearestPoint({ x: pb.x + (lefty ? 30 : pb.width - 30), y: pb.y + (below ? 30 : pb.height - 30) }).workArea;
  let x = lefty ? pb.x + 66 : pb.x + pb.width - 66 - lb.width, y = below ? pb.y : pb.y + pb.height - lb.height;
  x = Math.min(Math.max(x, d.x), d.x + d.width - lb.width); y = Math.min(Math.max(y, d.y), d.y + d.height - lb.height);
  legend.setBounds({ x: Math.round(x), y: Math.round(y), width: lb.width, height: lb.height });
  if (!legend.isVisible()) legend.showInactive();
  if (!puck.isDestroyed()) puck.moveTop();
}
function placeLegendByMirror() {
  if (!legendOn || !mirror || mirror.isDestroyed() || !mirror.isVisible() || mirrorGrab) { if (legend.isVisible()) legend.hide(); return; }
  const mb = mirror.getBounds(), lb = legend.getBounds(), d = screen.getDisplayNearestPoint({ x: mb.x + mb.width / 2, y: mb.y + mb.height / 2 }).workArea;
  const right = mb.x + mb.width / 2 < d.x + d.width / 2; // open toward the middle of the screen
  let x = right ? mb.x + mb.width - 6 : mb.x - lb.width + 6, y = mb.y + mb.height / 2 < d.y + d.height / 2 ? mb.y + 10 : mb.y + mb.height - lb.height - 10;
  x = Math.min(Math.max(x, d.x), d.x + d.width - lb.width); y = Math.min(Math.max(y, d.y), d.y + d.height - lb.height);
  legend.setBounds({ x: Math.round(x), y: Math.round(y), width: lb.width, height: lb.height });
  if (!legend.isVisible()) legend.showInactive();
}
ipcMain.on('legend-toggle', () => { legendOn = !legendOn; placeLegend(); toMirror('legend', legendOn); });
setInterval(() => { if (!WITH_PUCK && legendOn) placeLegend(); }, 400);
app.whenReady().then(buildLegend);

// Windows can stack ordinary windows above ours even though ours are flagged always-on-top (seen Nov 11: other apps sat
// over the glass and the puck). So every few seconds the glass puts its windows back on top: the panes first (see-through),
// then the key list, the puck and the typing box over them.
// The talking bubble: the AI's face and what it's saying, with the person's tools along its bottom. Its state comes from
// the hooks and tools/mirror.js (POST /mirror), and the AI can bring it to the person (POST /mirror/come).
let mirror = null, mirrorGrab = null, mirrorTick = null, mirrorGlide = null, mstate = null;
function retop() {
  if (LEVEL === 'none' || mirrorGrab) return; // never mid-drag: re-stacking windows takes the mouse from the bubble, and his let-go is lost
  const ws =[...panes.map(p => p.win), mirror, legend, puck, noteWin];
  for (const w of ws) { if (!w || w.isDestroyed() || !w.isVisible()) continue; try { w.setAlwaysOnTop(true, LEVEL); w.moveTop(); } catch {} }
}
setInterval(retop, 3000);
const MIRROR_AT = path.join(DATA, 'mirror.json'), MIRROR_STATE = path.join(DATA, 'mirror-state.json');
// His size for my card (Nov 29): he drags its corner; the card keeps his width, and his height when the reply is open.
const MIRROR_USIZE = path.join(DATA, 'mirror-usize.json');
let mirrorRez = null, mirrorRezTick = null;
const mirrorUsize = () => { try { const s = JSON.parse(fs.readFileSync(MIRROR_USIZE, 'utf8')); return s && s.w ? s : null; } catch { return null; } };
try { mstate = JSON.parse(fs.readFileSync(MIRROR_STATE, 'utf8')); if (mstate) delete mstate.sid; } catch {} // a saved card belongs to no chat: the glass may start after his first message, so the next chat to speak claims it (Nov 14: a done was dropped)
function buildMirror() {
  const b = screen.getPrimaryDisplay().workArea;
  let at = { x: b.x + b.width - 480, y: b.y + b.height - 430 };
  try { const s = JSON.parse(fs.readFileSync(MIRROR_AT, 'utf8')); if (screen.getAllDisplays().some(d => s.x >= d.bounds.x - 40 && s.x < d.bounds.x + d.bounds.width - 60 && s.y >= d.bounds.y - 10 && s.y < d.bounds.y + d.bounds.height - 60)) at = s; } catch {}
  mirror = new BrowserWindow({ ...at, width: 460, height: 120, transparent: true, frame: false, resizable: false, movable: true, hasShadow: false,
    skipTaskbar: true, focusable: false, show: false, backgroundColor: '#00000000', webPreferences: { preload: path.join(__dirname, 'mirror-preload.js') } });
  top(mirror);
  let face = '';
  try { face = 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, 'odie.png')).toString('base64'); } catch {}
  mirror.webContents.on('console-message', (_e, level, msg) => { if (level >= 2 || /^GRIP/.test(msg)) trail('mirror console: ' + msg); });
  const page = fs.readFileSync(path.join(__dirname, 'mirror.ui'), 'utf8').replace('{{FACE}}', face).replaceAll('{{NAME}}', AI_NAME.replace(/[<>&"]/g, ''));
  mirror.webContents.on('did-finish-load', () => { if (!mirrorRects.length) mirror.setIgnoreMouseEvents(true, { forward: true }); mirror.showInactive(); mirrorPush();
    toMirror('tools', { on: !WITH_PUCK, ai: AI_NAME, den: DEN_ON }); toMirror('style', style); toMirror('mode', mode); toMirror('pending', pending.length + keptWaiting); toMirror('legend', legendOn); toMirror('lock', mirrorLocked); toMirror('usize', mirrorUsize()); linkSay(true); });
  mirror.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
}
const mirrorJs = js => { if (mirror && !mirror.isDestroyed()) mirror.webContents.executeJavaScript(js).catch(() => {}); };
const mirrorPush = () => mirrorJs(`feed(${JSON.stringify(mstate)})`);
// working = his message is in and I'm on it; done = my turn ended (`said` is my reply). `plan`/`step`/`say` are the parts
// of the job, which one I'm on, and what I'm doing in my own words. A new message from him (`fresh`) keeps an unfinished plan.
// `sid` is the chat a hook speaks for: the chat he last messaged owns the bubble, so a second open chat can't talk over it.
// `since` is when this turn started, so "Working · 3 min" survives a glass restart.
function mirrorSet(b = {}) {
  const prev = mstate, one = s => String(s ?? '').replace(/\s+/g, ' ').trim(), clip = (s, n) => String(s ?? '').slice(0, n);
  if (!b.fresh && b.sid && prev?.sid && b.sid !== prev.sid) return prev;
  const state = b.state === 'done' ? 'done' : 'working';
  const p = { state, at: new Date().toISOString() };
  const carry = !b.fresh && (prev?.state === 'working' || (state === 'done' && prev?.state !== 'done'));
  p.sid = b.fresh ? b.sid || undefined : prev?.sid || b.sid || undefined;
  p.since = carry && prev?.since ? prev.since : p.at;
  p.asked = b.asked != null ? clip(one(b.asked), 300) || undefined : (carry || state === 'done' ? prev?.asked : undefined);
  p.doing = clip(one(b.doing), 200) || (carry && state === 'working' ? prev?.doing : '') || (state === 'done' ? 'Done' : 'Working');
  // A plan is the job, not the turn: it carries across his new messages (same chat) until I finish it or set a new one.
  const keepPlan = carry || (prev?.plan && (!b.sid || !prev?.sid || b.sid === prev.sid) && (prev.step || 1) <= prev.plan.length);
  p.plan = Array.isArray(b.plan) ? b.plan.map(s => clip(one(s), 80)).filter(Boolean).slice(0, 8) : (keepPlan ? prev?.plan : undefined);
  p.step = b.step != null ? Number(b.step) || null : (keepPlan ? prev?.step : undefined);
  p.say = b.say != null ? clip(one(b.say), 200) || undefined : (carry && state === 'working' ? prev?.say : undefined);
  if (state === 'done') p.said = clip(b.said, 12000).trim() || undefined; // a turn ending isn't the plan ending
  // A peek is a small picture of what I'm looking at right now (a screenshot, a picture I made), his favorite part:
  // "I could see that you're looking at a screenshot of the screen to see what you're looking at" (Nov 13 dump).
  // Shrunk here to a data URL so the bubble page never touches his files. It lasts the turn, replaced by the next one.
  if (b.peek && /\.(png|jpe?g|webp)$/i.test(b.peek)) {
    try { const im = nativeImage.createFromPath(String(b.peek)); if (!im.isEmpty()) { const s = im.getSize(); p.peek = im.resize(s.width / s.height > 1.6 ? { width: 300 } : { height: 180 }).toDataURL(); p.peekName = path.basename(String(b.peek)); } } catch {}
  } else if (carry && state === 'working' && prev?.peek && !b.fresh) { p.peek = prev.peek; p.peekName = prev.peekName; }
  mstate = p; fs.writeFile(MIRROR_STATE, JSON.stringify(p), () => {}); mirrorPush();
  return p;
}
// Bring the bubble to him: onto the window he's using (its top-right corner, inside), beside his cursor, or a spot.
// It glides there so he sees me arrive, and opens up if it was folded.
// Locked (his button on the card): it stays where he put it. No following, and `come` leaves it alone.
const MIRROR_LOCK = path.join(DATA, 'mirror-lock.json');
let mirrorLocked = false;
try { mirrorLocked = !!JSON.parse(fs.readFileSync(MIRROR_LOCK, 'utf8')).locked; } catch {}
ipcMain.on('mirror-lock', (_e, on) => { mirrorLocked = !!on; clearInterval(mirrorGlide); fs.writeFile(MIRROR_LOCK, JSON.stringify({ locked: mirrorLocked }), () => {}); toMirror('lock', mirrorLocked); });
async function mirrorCome(where = 'front', x, y) {
  if (!mirror || mirror.isDestroyed()) return null;
  if (mirrorLocked) { const [lx, ly] = mirror.getPosition(); return { x: lx, y: ly, locked: true }; }
  mirrorCorner = null;
  mirrorJs('arrive()'); // open up first, so it lands at its full size and doesn't grow off the edge after
  await new Promise(r => setTimeout(r, 90));
  const [w, h] = mirror.getSize(), c = screen.getCursorScreenPoint();
  let to;
  if (where === 'spot' && Number.isFinite(x) && Number.isFinite(y)) to = { x, y };
  else if (where === 'cursor') to = { x: c.x + 28, y: c.y + 20 };
  else {
    const { fg, w: list } = await windowsOnce();
    const f = list.find(r => r[0] === fg) || list[0];
    to = f ? { x: f[3] - w - 28, y: f[2] + 64 } : { x: c.x + 28, y: c.y + 20 };
  }
  const wa = screen.getDisplayNearestPoint({ x: Math.round(to.x + w / 2), y: Math.round(to.y + 20) }).workArea;
  to = { x: Math.round(Math.max(wa.x, Math.min(to.x, wa.x + wa.width - w))), y: Math.round(Math.max(wa.y, Math.min(to.y, wa.y + wa.height - h))) };
  const [fx, fy] = mirror.getPosition(), t0 = Date.now(), ms = 420;
  clearInterval(mirrorGlide);
  await new Promise(done => { mirrorGlide = setInterval(() => {
    const k = Math.min(1, (Date.now() - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    if (mirror && !mirror.isDestroyed()) mirror.setPosition(Math.round(fx + (to.x - fx) * e), Math.round(fy + (to.y - fy) * e));
    if (k >= 1) { clearInterval(mirrorGlide); done(); }
  }, 16); });
  fs.writeFile(MIRROR_AT, JSON.stringify(to), () => {});
  return to;
}
// I follow him across screens (his dump, Nov 13: "it just gets lost in the shuffle... you never really move it around").
// When the window in front of him lands on the other screen while I'm working (or just finished), I glide over to the
// same spot on that screen, keeping where he put me. Not after he dragged me in the last 30 s, never while he holds me,
// and I don't unfold if he folded me. Off switch: GLASS_FOLLOW=0.
let mirrorDragAt = 0, mirrorFollowT = null;
// The corner the card is snapped to ('tl'|'tr'|'bl'|'br'), kept with its spot in mirror.json. null = wherever he put it.
const SNAP = process.env.GLASS_SNAP !== '0', SNAP_M = 14;
let mirrorCorner = null;
try { const s0 = JSON.parse(fs.readFileSync(path.join(DATA, 'mirror.json'), 'utf8')); mirrorCorner = s0.corner || null; } catch {}
function cornerSpot(wa, w, h, c) {
  const p = { x: c[1] === 'l' ? wa.x + SNAP_M : wa.x + wa.width - w - SNAP_M, y: c[0] === 't' ? wa.y + SNAP_M : wa.y + wa.height - h - SNAP_M };
  return p;
}
function mirrorGlideTo(to, ms = 380) {
  if (!mirror || mirror.isDestroyed()) return;
  const [fx, fy] = mirror.getPosition(), t0 = Date.now(); clearInterval(mirrorGlide);
  mirrorGlide = setInterval(() => {
    if (!mirror || mirror.isDestroyed() || mirrorGrab) return clearInterval(mirrorGlide);
    const k = Math.min(1, (Date.now() - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    mirror.setPosition(Math.round(fx + (to.x - fx) * e), Math.round(fy + (to.y - fy) * e));
    if (k >= 1) { clearInterval(mirrorGlide); fs.writeFile(MIRROR_AT, JSON.stringify({ x: to.x, y: to.y, corner: mirrorCorner }), () => {}); retop(); }
  }, 8);
}
function mirrorFollowSoon() {
  if (process.env.GLASS_FOLLOW === '0') return;
  clearTimeout(mirrorFollowT); mirrorFollowT = setTimeout(mirrorFollow, 650);
}
async function mirrorFollow() {
  if (mirrorLocked) return;
  if (!mirror || mirror.isDestroyed() || !mirror.isVisible() || mirrorGrab || Date.now() - mirrorDragAt < 30e3) return;
  const age = mstate ? Date.now() - new Date(mstate.at) : Infinity;
  if (!mstate || !(mstate.state === 'working' ? age < 15 * 60e3 : age < 10 * 60e3)) return;
  if (!front.title || SNIP.test(front.app) || /^(electron|homebase-glass)/i.test(front.app)) return;
  let f;
  try { const { fg, w: list } = await windowsOnce(); f = list.find(r => r[0] === fg); } catch { return; }
  if (!f) return;
  const [bx, by] = mirror.getPosition(), [w, h] = mirror.getSize();
  const from = screen.getDisplayNearestPoint({ x: bx + 40, y: by + 40 });
  const to = screen.getDisplayNearestPoint({ x: Math.round((f[1] + f[3]) / 2), y: Math.round((f[2] + f[4]) / 2) });
  if (to.id === from.id) return;
  const a = from.workArea, b = to.workArea;
  if (SNAP && mirrorCorner) return mirrorGlideTo(cornerSpot(b, w, h, mirrorCorner), 520);
  const tx = Math.round(b.x + Math.max(0, Math.min(b.width - w, bx - a.x))), ty = Math.round(b.y + Math.max(0, Math.min(b.height - h, by - a.y)));
  const t0 = Date.now(), ms = 520; clearInterval(mirrorGlide);
  mirrorGlide = setInterval(() => {
    if (!mirror || mirror.isDestroyed() || mirrorGrab) return clearInterval(mirrorGlide);
    const k = Math.min(1, (Date.now() - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    mirror.setPosition(Math.round(bx + (tx - bx) * e), Math.round(by + (ty - by) * e));
    if (k >= 1) { clearInterval(mirrorGlide); fs.writeFile(MIRROR_AT, JSON.stringify({ x: tx, y: ty }), () => {}); retop(); }
  }, 8);
}
let mirrorPendingSize = null;
ipcMain.on('mirror-size', (_e, w, h) => {
  if (mirrorGrab) { mirrorPendingSize = [w, h]; return; }
  if (!mirror || mirror.isDestroyed()) return;
  const [x, y] = mirror.getPosition(), wa = screen.getDisplayNearestPoint({ x, y }).workArea;
  w = Math.max(80, Math.min(Math.round(w), wa.width - 40)); h = Math.max(80, Math.min(Math.round(h), wa.height));
  if (mirrorRez) return mirror.setBounds({ x, y, width: w, height: h }); // while he drags the corner, the top left stays put
  if (SNAP && mirrorCorner) { clearInterval(mirrorGlide); const c = cornerSpot(wa, w, h, mirrorCorner); return mirror.setBounds({ ...c, width: w, height: h }); }
  mirror.setBounds({ x: Math.max(wa.x, Math.min(x, wa.x + wa.width - w)), y: Math.max(wa.y, Math.min(y, wa.y + wa.height - h)), width: w, height: h });
});
// Clicks pass through everywhere except my face and the bubble: the window is a rectangle, but the see-through
// corners around them shouldn't swallow his clicks on whatever is underneath.
// (Like the glass's notes, it checks his real cursor 20 times a second: synthetic and fast moves never reach a see-through page.)
let mirrorRects = [], mirrorCatching = false;
// The window is cut to the shape of my face and the bubble (a little room for the glow), so Windows itself sends clicks
// inside to me and everything else through. The cursor polling below missed 'Read all' (Nov 10, twice on his screen).
ipcMain.on('mirror-rects', (_e, r) => { mirrorRects = Array.isArray(r) ? r : [];
  if (!mirror || mirror.isDestroyed() || !mirrorRects.length) return; const P = 10;
  // setShape takes real pixels on Windows, not the page's units: at 150% an unscaled shape covered only two thirds of the card,
  // and his clicks on the corner grip and Send fell through to the window behind (Nov 29, the new 4K screens).
  const k = process.platform === 'win32' ? screen.getDisplayMatching(mirror.getBounds()).scaleFactor : 1, R = v => Math.round(v * k);
  try { mirror.setShape(mirrorRects.map(([l, t, rr, b]) => ({ x: R(Math.max(0, l - P)), y: R(Math.max(0, t - P)), width: R(rr - l + 2 * P), height: R(b - t + 2 * P) }))); mirror.setIgnoreMouseEvents(false); mirrorCatching = true; } catch (e) { trail('mirror shape: ' + e); } });
setInterval(() => {
  if (!mirror || mirror.isDestroyed() || !mirror.isVisible()) return;
  let on = !!mirrorGrab;
  if (!on) { const c = screen.getCursorScreenPoint(), [x, y] = mirror.getPosition(); on = mirrorRects.some(([l, t, r, b]) => c.x >= x + l && c.x < x + r && c.y >= y + t && c.y < y + b); }
  if (mirrorRects.length) return; // shaped: Windows does it
  if (on !== mirrorCatching) { mirrorCatching = on; mirror.setIgnoreMouseEvents(!on, { forward: true }); }
}, 50);
ipcMain.on('mirror-resize', (_e, k, w0, h0) => {
  const want = (p) => ({ w: Math.max(420, mirrorRez.w + p.x - mirrorRez.x), h: Math.max(240, mirrorRez.h + p.y - mirrorRez.y) });
  if (k === 'start') { const c = screen.getCursorScreenPoint(); mirrorRez = { x: c.x, y: c.y, w: w0, h: h0 }; clearInterval(mirrorGlide); clearInterval(mirrorRezTick);
    mirrorRezTick = setInterval(() => { if (!mirrorRez) return clearInterval(mirrorRezTick); toMirror('usize', want(screen.getCursorScreenPoint())); }, 16); return; }
  if (k === 'end' && mirrorRez) { clearInterval(mirrorRezTick); const s = want(screen.getCursorScreenPoint());
    mirrorRez = null; toMirror('usize', s); fs.writeFile(MIRROR_USIZE, JSON.stringify(s), () => {}); }
});
ipcMain.on('mirror-drag', (_e, k) => {
  if (!mirror || mirror.isDestroyed()) return;
  const follow = () => { if (!mirrorGrab) return; const c = screen.getCursorScreenPoint(); mirror.setPosition(mirrorGrab.wx + c.x - mirrorGrab.x, mirrorGrab.wy + c.y - mirrorGrab.y); };
  if (k === 'start') { clearInterval(mirrorGlide); const [wx, wy] = mirror.getPosition(), c = screen.getCursorScreenPoint(); mirrorGrab = { x: c.x, y: c.y, wx, wy }; clearInterval(mirrorTick); mirrorTick = setInterval(follow, 8); return; }
  if (k === 'end' && mirrorGrab) { follow(); clearInterval(mirrorTick); mirrorGrab = null; mirrorDragAt = Date.now();
    const [w, h] = mirrorPendingSize || mirror.getSize(); mirrorPendingSize = null;
    let [x, y] = mirror.getPosition(); const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    x = Math.max(wa.x - 10, Math.min(x, wa.x + wa.width - w + 10)); y = Math.max(wa.y - 10, Math.min(y, wa.y + wa.height - h + 10));
    mirror.setBounds({ x, y, width: w, height: h });
    if (SNAP) { mirrorCorner = (y + h / 2 < wa.y + wa.height / 2 ? 't' : 'b') + (x + w / 2 < wa.x + wa.width / 2 ? 'l' : 'r'); mirrorGlideTo(cornerSpot(wa, w, h, mirrorCorner)); }
    else fs.writeFile(MIRROR_AT, JSON.stringify({ x, y }), () => {}); }
});
app.whenReady().then(buildMirror);
function key(a) {
  if (a === 'color') { const c = ['blue', 'red', 'green', 'yellow']; style = { ...style, color: c[(c.indexOf(style.color) + 1) % c.length] }; sayStyle(); }
  else if (a === 'undo' || a === 'send' || a === 'clear') ipcMain.emit(a, {});
  else if (a === 'legend') { legendOn = !legendOn; placeLegend(); toMirror('legend', legendOn); }
  else setMode(a === 'off' || mode === a ? 'off' : a);
  sayLegend(); log({ who: 'hunter', op: 'key', does: a });
}
app.whenReady().then(() => { for (const [k, a] of Object.entries(KEYS)) if (!globalShortcut.register(k, () => key(a))) trail(`key taken: ${k}`); });
app.on('will-quit', () => globalShortcut.unregisterAll());

// A note gets its own small window at the click, so the keyboard never touches the glass.
// A tied note opens beside his mark (outside it, so nothing gets covered) and travels with it.
let noteWin = null, noteAt = null;
// The note box's true size, kept here and never read back from Windows: at 150% every move rounds the window a pixel
// bigger, so a box moved by its old size grew without end while he dragged it or it followed a window (his catch, Dec 2).
let noteWH = { w: 0, h: 0 };
const noteMoveTo = (x, y) => noteWin && !noteWin.isDestroyed() && noteWin.setBounds({ x: Math.round(x), y: Math.round(y), width: noteWH.w, height: noteWH.h });
// pad: the clear edge around the box that holds its glow and name plate. OUT: how far the window reaches past the 8 px edge
// that the tail and the landing spot of his words are measured from.
const NOTE = { w: 420, h: 236, gap: 34, pad: 26 }, OUT = NOTE.pad - 8;
function closeNote() { if (noteWin && !noteWin.isDestroyed()) noteWin.destroy(); noteWin = null; }
// The dashed line from his mark to the box, live while he types or drags the box.
function draftLine(w) {
  if (!noteAt || !noteAt.tie || !w || w.isDestroyed() || w !== noteWin) return;
  const p = panes[noteAt.pane]; if (!p) return; const o = p.d.bounds, b = w.getBounds();
  run(p, { op: 'draft', id: noteAt.tie.id, rect: { x1: b.x + OUT - o.x, y1: b.y + OUT - o.y, x2: b.x + b.width - OUT - o.x, y2: b.y + b.height - OUT - o.y } }).catch(() => {});
}
let noteGrab = null;
ipcMain.on('note-drag', (_e, k, x, y) => {
  if (!noteWin || noteWin.isDestroyed()) return;
  // Screen coordinates from the page are in DIPs, same as window bounds at scale 1.
  if (k === 'start') { const b = noteWin.getBounds(); noteGrab = { ox: x - b.x, oy: y - b.y }; return; }
  if (!noteGrab) return;
  noteMoveTo(x - noteGrab.ox, y - noteGrab.oy);
  if (k === 'end') noteGrab = null;
});
ipcMain.on('note-size', (_e, h) => {
  if (!noteWin || noteWin.isDestroyed()) return;
  // Never past the edge of his screen: near the bottom, the box grows upward instead.
  const b = noteWin.getBounds(), d = screen.getDisplayMatching(b).workArea; h = Math.round(h);
  let y = b.y; if (y + h > d.y + d.height - 8) y = Math.max(d.y + 8, d.y + d.height - 8 - h);
  noteWH.h = h; noteWin.setBounds({ x: b.x, y, width: noteWH.w, height: h });
});

function openNote(paneIdx, x, y, tie) {
  const p = panes[paneIdx]; if (!p) return;
  const b = p.d.bounds, { w, h, gap } = NOTE;
  let nx = x - OUT, ny = y - OUT, side = 'free';
  if (tie) {
    const bx = tie.box; side = 'right'; nx = bx.x2 + gap - OUT; ny = bx.y1 - 6 - OUT;
    if (nx + w > b.x + b.width - 10) { side = 'left'; nx = bx.x1 - gap - w + OUT; }
    if (nx < b.x + 10) { side = 'below'; nx = Math.max(b.x + 10, bx.x1 - OUT); ny = bx.y2 + gap - OUT; }
  }
  nx = Math.max(b.x + 10, Math.min(nx, b.x + b.width - w - 10)); ny = Math.max(b.y + 10, Math.min(ny, b.y + b.height - h - 10));
  noteAt = { pane: paneIdx, screen: p.primary ? 'main' : 'second', x: nx, y: ny, tie, side };
  noteWH = { w, h };
  noteWin = new BrowserWindow({
    x: nx, y: ny, width: w, height: h,
    transparent: true, frame: false, resizable: false, movable: true, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  noteWin.setAlwaysOnTop(true, 'screen-saver');
  if (tie) { const w = noteWin, line = () => draftLine(w); w.on('move', line); w.on('resize', line); w.once('show', line); }
  noteWin.setContentProtection(false);
  const nw = noteWin; nw.webContents.once('did-finish-load', () => hideOff(nw));
  noteWin.loadFile(path.join(__dirname, 'note.html'), { query: { tie: tie ? '1' : '0', color: (tie && tie.color) || 'blue', ai: AI_NAME } });
  noteWin.once('ready-to-show', () => { noteWin.show(); noteWin.focus(); });
  watchWin(noteWin, 'note');
}

async function commitNote(text) {
  const at = noteAt; noteAt = null;
  // His words land where the box is now, so if he dragged it somewhere, that's where the note stays.
  if (at && noteWin && !noteWin.isDestroyed()) { const b = noteWin.getBounds(); at.x = b.x + OUT; at.y = b.y + OUT; }
  closeNote();
  if (!at || !panes[at.pane]) return;
  const o = panes[at.pane].d.bounds;
  if (at.steer != null) {
    // A steer is a note like any other: it stays on my card and waits with his marks until he presses ➤.
    // Emptied while editing: the steer is taken back.
    if (!text) { const had = pending.some(m => m.op === 'steer' && m.gid === at.steer);
      if (had) { pending = pending.filter(m => !(m.op === 'steer' && m.gid === at.steer)); puckSay(); await run(panes[at.pane], { op: 'unsteer', id: at.steer % 1000 }).catch(() => {}); }
      return; }
    const meta = proposals.get(at.steer) || {}, id = at.steer % 1000;
    pending = pending.filter(m => !(m.op === 'steer' && m.gid === at.steer)); // a new steer replaces his last one
    pending.push({ pane: at.pane, screen: at.screen, op: 'steer', id, gid: at.steer, text, file: meta.file || null, ver: meta.old != null ? { old: meta.old, new: meta.new } : null, kept: !!meta.kept }); puckSay();
    await run(panes[at.pane], { op: 'steercard', id, text }).catch(() => {});
    log({ who: 'hunter', screen: at.screen, op: 'steer', id: at.steer, text });
    return;
  }
  if (at.tie) {
    if (!text) { await run(panes[at.pane], { op: 'draft', id: at.tie.id, rect: null }); return; }
    const mark = pending.find(m => m.pane === at.pane && m.id === at.tie.id);
    if (!mark) return;
    mark.note = text;
    await run(panes[at.pane], { op: 'tienote', id: at.tie.id, text, color: mark.color, card: { x: at.x - o.x, y: at.y - o.y } });
    log({ who: 'hunter', screen: at.screen, op: 'tie', of: mark.op, id: mark.gid, text });
    return { pane: at.pane, id: at.tie.id };
  }
  if (!text) return;
  const id = await run(panes[at.pane], { op: 'hisnote', x: at.x - o.x, y: at.y - o.y, text });
  const gid = at.pane * 1000 + id;
  pending.push({ pane: at.pane, screen: at.screen, op: 'note', id, gid, text, x: at.x, y: at.y }); puckSay();
  log({ who: 'hunter', screen: at.screen, op: 'note', id: gid, text, x: at.x, y: at.y });
  return { pane: at.pane, id };
}

// If a note box is open when he moves on, keep whatever he typed in it.
async function finishNote() {
  if (!noteWin || noteWin.isDestroyed()) { noteWin = null; return; }
  let text = '';
  try { text = (await noteWin.webContents.executeJavaScript("document.getElementById('t').value")).trim(); } catch {}
  await commitNote(text);
}

ipcMain.on('note-at', async (e, x, y) => { await finishNote(); const p = paneOf(e.sender); if (p) openNote(panes.indexOf(p), x, y, null); });
ipcMain.on('note-done', (_e, text) => commitNote(text));
// ⤓ in his note box: keep his words on the mark, and send the mark to the Den.
ipcMain.on('note-den', async (_e, text) => {
  const r = await commitNote(text);
  if (!r) return;
  try { const n = await markToDen(r.pane, r.id, text); await run(panes[r.pane], { op: 'status', id: r.id, state: 'done', text: `in the Den · #${n}` }); }
  catch (err) { trail('den drop failed: ' + err); await run(panes[r.pane], { op: 'status', id: r.id, state: 'you', text: "didn't reach the Den" }).catch(() => {}); }
});

ipcMain.on('mode', (_e, m) => setMode(m));
ipcMain.on('catch', () => {}); // the cursor check below decides
// Notes are grabbable anytime: the glass knows where its notes are, checks where his cursor is 20 times a second
// (just reading its position, nothing hooked), and catches clicks only while the cursor is over a note.
const cardRects = new Map(), caught = new Set();
ipcMain.on('card-rects', (e, rects) => {
  const p = paneOf(e.sender); if (!p) return; const o = p.d.bounds;
  cardRects.set(panes.indexOf(p), rects.map(r => ({ x1: r.x1 + o.x, y1: r.y1 + o.y, x2: r.x2 + o.x, y2: r.y2 + o.y })));
});
// While his Snipping Tool is up, the glass lets go of the mouse everywhere, so a snip can be dragged across my cards
// (Nov 7 night: "I hit keep and I cant screenshot it"). A small helper reports which app is in front.
let snipping = false, front = { app: '', title: '', at: 0 };
const SNIP = /^(ScreenClippingHost|SnippingTool|ScreenSketch)$/i;
function watchFront() {
  const ps = require('child_process').spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'tools', 'foreground.ps1')], { windowsHide: true });
  let buf = '';
  ps.stdout.on('data', d => { buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop();
    for (const ln of lines) { const [name, ...t] = ln.split('\t'); front = { app: name.trim(), title: t.join(' ').trim(), at: Date.now() };
      setTimeout(retop, 60); setTimeout(retop, 400); mirrorFollowSoon();
      const on = SNIP.test(name.trim()); if (on === snipping) continue; snipping = on;
      if (on) { caught.clear(); for (const p of panes) if (!p.win.isDestroyed()) p.win.setIgnoreMouseEvents(true, { forward: true }); }
      else if (mode !== 'off') for (const p of panes) if (!p.win.isDestroyed()) p.win.setIgnoreMouseEvents(false); } });
  ps.on('exit', () => { snipping = false; setTimeout(watchFront, 5000); });
  app.on('before-quit', () => { try { ps.kill(); } catch {} });
}
app.whenReady().then(watchFront);
setInterval(() => {
  if (snipping || mode !== 'off' || !panes.length || wheelHeld()) return;
  const c = screen.getCursorScreenPoint();
  panes.forEach((p, i) => {
    const over = (cardRects.get(i) || []).some(r => c.x >= r.x1 && c.x <= r.x2 && c.y >= r.y1 && c.y <= r.y2);
    if (over === caught.has(i) || p.win.isDestroyed()) return;
    if (over) caught.add(i); else caught.delete(i);
    p.win.setIgnoreMouseEvents(!over, { forward: true });
  });
}, 50);
// A wheel on the glass goes back to his page: the glass lets go, and stays let-go until wheelUntil (a deadline each wheel
// tick pushes forward). Nothing re-captures the mouse before that deadline, so a long scroll is one release, not a loop.
let wheelT = null, wheelUntil = 0;
const WHEEL_HOLD = 700;
const wheelHeld = () => Date.now() < wheelUntil;
function wheelRestore() {
  wheelT = null;
  if (wheelHeld()) { wheelT = setTimeout(wheelRestore, wheelUntil - Date.now() + 5); return; }
  if (snipping) return;
  if (mode !== 'off') for (const p of panes) if (!p.win.isDestroyed()) p.win.setIgnoreMouseEvents(false);
}
ipcMain.on('pass-wheel', () => {
  const first = !wheelHeld();
  wheelUntil = Date.now() + WHEEL_HOLD;
  if (first) { caught.clear(); for (const p of panes) if (!p.win.isDestroyed()) p.win.setIgnoreMouseEvents(true, { forward: true }); }
  if (!wheelT) wheelT = setTimeout(wheelRestore, WHEEL_HOLD + 5);
});
let puckOpen = false;
// While he drags, the puck is just the face, so it stays under his cursor.
const sizePuck = () => { if (puck && !puck.isDestroyed()) puck.setBounds(puckBounds(screen.getPrimaryDisplay(), !puckGrab && (puckOpen || mode !== 'off' || pending.length > 0))); placeLegend(); };
ipcMain.on('puck-open', (_e, on) => { puckOpen = on; sizePuck(); });
ipcMain.on('clear', async () => { for (const p of panes) await run(p, { op: 'clear', who: 'all' }); tracked.clear(); pending = []; hides = []; style.step = 1; sayStyle(); puckSay(); log({ who: 'hunter', op: 'clear' }); });
let penNoteT = null;
ipcMain.on('his', async (e, ev) => {
  const p = paneOf(e.sender), screenName = p && !p.primary ? 'second' : 'main', paneIdx = panes.indexOf(p);
  if (ev.op === 'penmore') {
    // Another stroke of the same mark: grow it, and give him a moment more before the note box opens.
    const m = pending.find(x => x.pane === paneIdx && x.id === ev.id); if (!m) return;
    m.box = ev.box; m.points = (m.points || []).concat(ev.points || []);
    if (penNoteT) { clearTimeout(penNoteT); penNoteT = setTimeout(() => { penNoteT = null; openNote(paneIdx, 0, 0, { id: ev.id, box: m.box, color: m.color }); }, 900); }
    return;
  }
  if (penNoteT) { clearTimeout(penNoteT); penNoteT = null; }
  await finishNote();
  const gid = paneIdx * 1000 + ev.id;
  if (ev.op === 'hide') { hides.push({ pane: paneIdx, id: ev.id, box: ev.box }); setImmediate(() => paintSaved(ev.box)); log({ who: 'hunter', screen: screenName, ...ev, id: gid }); return; }
  if (ev.kind === 'step') { style.step = (ev.n || style.step) + 1; sayStyle(); }
  pending.push({ pane: paneIdx, screen: screenName, ...ev, gid }); puckSay();
  log({ who: 'hunter', screen: screenName, ...ev, id: gid });
  // Every circle or ? gets a note box beside it; Esc or simply drawing on skips it.
  if (ev.op === 'pen' || ev.op === 'ask') {
    // An arrow's words go by its point, where he's pointing to.
    const box = ev.op === 'ask' ? { x1: ev.x - 17, y1: ev.y - 17, x2: ev.x + 17, y2: ev.y + 17 }
      : ev.kind === 'arrow' ? { x1: ev.to[0] - 14, y1: ev.to[1] - 14, x2: ev.to[0] + 14, y2: ev.to[1] + 14 } : ev.box;
    // A pen stroke waits a moment for the next one, so a word gets one note box, not one per letter.
    if (ev.kind === 'pen') penNoteT = setTimeout(() => { penNoteT = null; const m = pending.find(x => x.pane === paneIdx && x.id === ev.id); if (m) openNote(paneIdx, 0, 0, { id: ev.id, box: m.box, color: m.color }); }, 900);
    else openNote(paneIdx, 0, 0, { id: ev.id, box, color: ev.color });
  }
});
// He removed a note with its ✕: if it was still waiting for ➤, it doesn't go.
ipcMain.on('removed', (e, localId) => { const p = paneOf(e.sender); if (!p) return; const i = panes.indexOf(p);
  pending = pending.filter(m => !(m.pane === i && (m.id === localId || m.gid === i * 1000 + localId))); puckSay();
  hides = hides.filter(h => !(h.pane === i && h.id === localId)); log({ who: 'hunter', op: 'remove', id: i * 1000 + localId }); });
ipcMain.on('undo', async () => {
  if (noteWin) { const at = noteAt; noteAt = null; closeNote(); if (at && at.tie && panes[at.pane]) await run(panes[at.pane], { op: 'draft', id: at.tie.id, rect: null }); }
  const last = pending.pop(); puckSay();
  if (last && last.op === 'steer' && panes[last.pane]) await run(panes[last.pane], { op: 'unsteer', id: last.id });
  else if (last && panes[last.pane]) await run(panes[last.pane], { op: 'clear', id: last.id });
  log({ who: 'hunter', op: 'undo', of: last && last.op });
});
// ---- Looking with him (Nov 10) ----
// ➤ with nothing marked means "look at what I'm looking at": I get the window in front of him, cut out, with its words.
// And I can take the same look myself (glass.js look) when he's working with me. Either way a soft amber frame
// shows around the window for a moment, so he always knows when I looked.
async function lookAt() {
  const ws = await windowsOnce(), c = screen.getCursorScreenPoint();
  const w = (ws.w || []).find(x => x[0] === ws.fg) || winAt(c.x, c.y, ws.w || []);
  const d = w ? screen.getDisplayNearestPoint({ x: Math.round((w[1] + w[3]) / 2), y: Math.round((w[2] + w[4]) / 2) }) : screen.getDisplayNearestPoint(c);
  const p = panes.find(x => x.d.id === d.id) || active, o = p.d.bounds;
  const r = w ? { x1: Math.max(w[1], o.x), y1: Math.max(w[2], o.y), x2: Math.min(w[3], o.x + o.width), y2: Math.min(w[4], o.y + o.height) } : { x1: o.x, y1: o.y, x2: o.x + o.width, y2: o.y + o.height };
  const [s] = await shotNow(p.primary ? 'main' : 'second', '-clean');
  run(p, { op: 'looking', x1: r.x1 - o.x, y1: r.y1 - o.y, x2: r.x2 - o.x, y2: r.y2 - o.y }).catch(() => {});
  const img = nativeImage.createFromPath(s.file), crop = img.crop({ x: r.x1 - o.x, y: r.y1 - o.y, width: Math.max(4, r.x2 - r.x1), height: Math.max(4, r.y2 - r.y1) });
  const file = s.file.replace('-clean.png', '-look.png'); fs.writeFileSync(file, crop.toPNG());
  const [wh] = await whereIs([[Math.round((r.x1 + r.x2) / 2), Math.round((r.y1 + r.y2) / 2)]]);
  const hid = hides.some(h => meets(h.box, r));
  return { app: wh?.app || null, title: hid ? '(withheld: a hidden area is in this window)' : (wh?.title || null), rect: r, crop: file, screen: p.primary ? 'main' : 'second', clean: [{ file: s.file, screen: p.primary ? 'main' : 'second', bounds: o }] };
}
ipcMain.on('send', async () => {
  await finishNote();
  setMode('off');
  // His one send (Nov 17: "they get sent on the card's send"): what he put on the Den since his last ➤ rides along.
  // The Den answers sent: 0 when nothing waits, so this is quiet unless he dropped, pasted or added something.
  if (DEN && process.env.GLASS_DEN !== '0') fetch(DEN + '/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) }).catch(() => {});
  if (!pending.length && !keptWaiting) {
    try { const l = await lookAt(); log({ who: 'hunter', op: 'send', marks: [], look: { app: l.app, title: l.title, rect: l.rect, crop: l.crop, screen: l.screen }, shots: [], clean: l.clean }); }
    catch (err) { log({ who: 'hunter', op: 'send', error: String(err) }); }
    return;
  }
  try {
    if (puck && !puck.isDestroyed()) puck.hide();
    await new Promise(r => setTimeout(r, 150));
    const screens = [...new Set(pending.map(m => m.screen))];
    const which = screens.length === 1 ? screens[0] : 'all';
    const clean = await shot(which, true);
    const shots = await shot(which);
    // What he's looking at under each mark: the app and window, so I know what it is.
    const pts = pending.map(m => m.kind === 'arrow' ? m.to.map(Math.round) : m.box ? [Math.round((m.box.x1 + m.box.x2) / 2), Math.round((m.box.y1 + m.box.y2) / 2)] : [Math.round(m.x), Math.round(m.y)]);
    const wins = await whereIs(pts);
    // A window that holds a hidden area keeps its title to itself: titles can carry what he hid (an email subject, a file name).
    pending.forEach((m, i) => { const w = wins[i]; if (!w) return; m.app = w.app;
      const win = w.x2 > w.x1 ? { x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 } : null;
      m.title = (!win || hides.some(h => meets(h.box, win))) && hides.length ? '(withheld: a hidden area is in this window)' : w.title; });
    const marks = pending.map(({ pane, ...m }) => m);
    // What he just sent stays bright on the glass; older rounds step back.
    for (const [i, p] of panes.entries()) run(p, { op: 'sent', ids: pending.filter(m => m.pane === i).map(m => m.id) }).catch(() => {});
    pending = []; keptWaiting = 0; puckSay(); style.step = 1; sayStyle();
    log({ who: 'hunter', op: 'send', marks, shots: shots.map(s => s.file), clean: clean.map(s => ({ file: s.file, screen: s.screen, bounds: s.bounds })) });
  } catch (err) { log({ who: 'hunter', op: 'send', error: String(err) }); }
  finally { if (puck && !puck.isDestroyed()) { puck.showInactive(); puck.moveTop(); } }
});
ipcMain.on('drop', async (_e, title) => {
  try {
    if (puck && !puck.isDestroyed()) puck.hide();
    await new Promise(r => setTimeout(r, 150));
    const r = await dropToDen(title || 'From the glass', 'primary');
    log({ who: 'hunter', op: 'drop', ...r });
  } catch (err) { log({ who: 'hunter', op: 'drop', error: String(err) }); }
  finally { if (puck && !puck.isDestroyed()) { puck.showInactive(); puck.moveTop(); } }
});

// ---- Marks stay with what they're on ----
// While marks are up, the glass takes a small grey look at each screen (the glass itself is hidden from that look),
// finds the patch that was under each mark, and moves the whole group (mark, his words, my answer) with it.
// It never pauses for his tools or his note box. It looks fast while the screen is moving and slows when it's still.
// A mark only jumps when the match is clear; marks on the same page agree on a scroll, so a mark over plain space
// moves with the page instead of latching onto something that only looks alike. Gone off screen, it hides until it's back.
const FAST_MS = 70, IDLE_MS = 250, LOOK_W = Number(process.env.GLASS_LOOK_W || 1920), GOOD = 10, OK = 22;
const tracked = new Map(); // `${pane}:${id}` -> { pane, id, patch, pw, ph, px, py, dx, dy, fx, fy, shown, still, weak, miss }
let tracking = false, shooting = false, tick = 0, lastChange = 0;
const lastSig = new Map();
let DEBUG_FRAMES = 6;

function protect(on) {
  for (const w of [...panes.map(p => p.win), puck, noteWin, legend, mirror]) if (w && !w.isDestroyed()) w.setContentProtection(on); // the key list too (it showed up in my reads, Nov 10)
}

let lookN = 0, lookMs = 0;
async function look() {
  const t0 = Date.now(); try { return await lookNow(); } finally { lookMs += Date.now() - t0; if (++lookN % 50 === 0) { trail(`look avg ${(lookMs / 50).toFixed(0)} ms`); lookMs = 0; } }
}
async function lookNow() {
  protect(true); let sources; try { sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: LOOK_W, height: Math.round(LOOK_W * 9 / 16) } }); } finally { protect(false); }
  for (const src of sources) { const d = screen.getAllDisplays().find(x => String(x.id) === String(src.display_id)); if (d && hides.length) src.thumbnail = paintHides(src.thumbnail, d.bounds); }
  const out = new Map();
  screen.getAllDisplays().forEach((d, i) => {
    const src = sources.find(s => String(s.display_id) === String(d.id)) || sources[i]; if (!src) return;
    const { width: w, height: h } = src.thumbnail.getSize(), bgra = src.thumbnail.toBitmap(), g = new Uint8Array(w * h);
    for (let k = 0, j = 0; k < g.length; k++, j += 4) g[k] = (bgra[j] * 29 + bgra[j + 1] * 150 + bgra[j + 2] * 77) >> 8;
    out.set(d.id, { w, h, g, s: w / d.bounds.width });
  });
  return out;
}

async function track(pane, id, r) {
  if (process.env.GLASS_TRACK !== '1') return; // parked Nov 7 at his word: scroll-following isn't the angle
  const p = panes[pane]; if (!p || !r) return;
  let L; try { L = (await look()).get(p.d.id); } catch (e) { trail('look failed: ' + e); return; }
  if (!L) return;
  const pad = 30, s = L.s, MW = Math.round(320 * s), MH = Math.round(150 * s);
  let x1 = Math.max(0, Math.round((r.x1 - pad) * s)), y1 = Math.max(0, Math.round((r.y1 - pad) * s));
  let x2 = Math.min(L.w, Math.round((r.x2 + pad) * s)), y2 = Math.min(L.h, Math.round((r.y2 + pad) * s));
  if (x2 - x1 > MW) { const c = (x1 + x2) >> 1; x1 = c - MW / 2; x2 = c + MW / 2; }
  if (y2 - y1 > MH) { const c = (y1 + y2) >> 1; y1 = Math.max(0, c - MH / 2); y2 = y1 + MH; }
  const pw = x2 - x1, ph = y2 - y1; if (pw < 8 || ph < 8) return;
  const patch = new Uint8Array(pw * ph); let sum = 0, sq = 0;
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) { const v = L.g[(y1 + y) * L.w + x1 + x]; patch[y * pw + x] = v; sum += v; sq += v * v; }
  const n = pw * ph, sd = Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2));
  // Plain space can't be found again by itself: fully plain stays put, nearly plain only moves with the page.
  // Debug: keep the patch and the screen it came from, to study a bad track afterwards.
  try { const D = path.join(DATA, 'debug'); fs.mkdirSync(D, { recursive: true });
    fs.writeFileSync(path.join(D, `p${pane}-${id}.pgm`), Buffer.concat([Buffer.from(`P5 ${pw} ${ph} 255
`), Buffer.from(patch)]));
    fs.writeFileSync(path.join(D, `p${pane}-${id}-screen.pgm`), Buffer.concat([Buffer.from(`P5 ${L.w} ${L.h} 255
`), Buffer.from(L.g)]));
    trail(`track #${pane}:${id} patch ${pw}x${ph} at ${x1},${y1} sd ${sd.toFixed(1)}`); } catch {}
  tracked.set(`${pane}:${id}`, { pane, id, patch, pw, ph, px: x1, py: y1, dx: 0, dy: 0, fx: 0, fy: 0, shown: true, still: sd < 6, weak: sd < 14, miss: 0 });
  lastChange = Date.now();
  if (!tracking) trackLoop();
}

// Mean difference of the patch placed at (ox, oy); gives up early once it can't beat `limit`.
function diff(L, t, ox, oy, step, limit = 999) {
  const cols = Math.ceil(t.pw / step), rows = Math.ceil(t.ph / step), budget = limit * cols * rows;
  let s = 0;
  for (let y = 0; y < t.ph; y += step) {
    const row = (oy + y) * L.w + ox, prow = y * t.pw;
    for (let x = 0; x < t.pw; x += step) s += Math.abs(L.g[row + x] - t.patch[prow + x]);
    if (s > budget) return 999;
  }
  return s / (cols * rows);
}
const inb = (L, t, x, y) => x >= 0 && y >= 0 && x + t.pw <= L.w && y + t.ph <= L.h;

function refine(L, t, at) {
  let fine = { d: 999 };
  for (let x = at.x - 3; x <= at.x + 3; x++) for (let y = at.y - 3; y <= at.y + 3; y++) if (inb(L, t, x, y)) { const d = diff(L, t, x, y, 1, fine.d); if (d < fine.d) fine = { d, x, y }; }
  return fine;
}

// Where is this mark's patch now? { x, y, sure } or null.
function find(L, t) {
  const cx = t.px + t.dx, cy = t.py + t.dy;
  if (inb(L, t, cx, cy) && diff(L, t, cx, cy, 2) < GOOD) return { x: cx, y: cy, sure: true };
  if (t.weak) return null; // nearly plain: only the page's scroll moves it
  // Scrolling: the same column, every height. Keep the best and the best elsewhere, to know if the match is clear.
  let best = { d: 999, y: -99 }, second = { d: 999 };
  if (inb(L, t, cx, 0)) for (let y = 0; y + t.ph <= L.h; y += 2) {
    const d = diff(L, t, cx, y, 2, second.d);
    if (d < best.d) { if (Math.abs(y - best.y) > 8) second = best; best = { d, x: cx, y }; }
    else if (d < second.d && Math.abs(y - best.y) > 8) second = { d, x: cx, y };
  }
  if (best.d <= OK * 1.3) {
    const f = refine(L, t, best);
    // A clear winner moves the mark. A close call only counts if it's near-perfect (or the page's scroll agrees, below).
    if (f.d < GOOD || (f.d <= OK && second.d - f.d > 6)) return { x: f.x, y: f.y, sure: true, d: +f.d.toFixed(1), d2: +second.d.toFixed(1), via: 'col' };
    if (f.d <= OK) return { x: f.x, y: f.y, sure: false, d: +f.d.toFixed(1), d2: +second.d.toFixed(1), via: 'col' };
  }
  // A window that moved sideways: only once the mark has gone missing, a slower look everywhere, and only a near-perfect match.
  if (t.shown || tick % 4) return null;
  best = { d: 999 };
  for (let x = 0; x + t.pw <= L.w; x += 12) for (let y = 0; y + t.ph <= L.h; y += 12) { const d = diff(L, t, x, y, 4, best.d); if (d < best.d) best = { d, x, y }; }
  if (best.d > OK) return null;
  let f = { d: 999 };
  for (let x = best.x - 6; x <= best.x + 6; x++) for (let y = best.y - 6; y <= best.y + 6; y++) if (inb(L, t, x, y)) { const d = diff(L, t, x, y, 2, f.d); if (d < f.d) f = { d, x, y }; }
  return f.d < GOOD ? { x: f.x, y: f.y, sure: true, d: +f.d.toFixed(1), via: 'coarse' } : null;
}

function moveMark(m, dx, dy, shown, s = 1) {
  if (!m.base) m.base = { box: m.box && { ...m.box }, x: m.x, y: m.y };
  if (m.base.box) { const b = m.base.box, cx = (b.x1 + b.x2) / 2 + dx, cy = (b.y1 + b.y2) / 2 + dy, hw = (b.x2 - b.x1) / 2 * s, hh = (b.y2 - b.y1) / 2 * s; m.box = { x1: cx - hw, y1: cy - hh, x2: cx + hw, y2: cy + hh }; }
  if (m.base.x != null) { m.x = m.base.x + dx; m.y = m.base.y + dy; }
  if (shown) delete m.offscreen; else m.offscreen = true;
}

const sigOf = L => { let h = 0; for (let k = 0; k < L.g.length; k += 157) h = (h * 31 + L.g[k]) | 0; return h; };
const median = a => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };

async function trackLoop() {
  tracking = true;
  while (tracked.size) {
    await new Promise(r => setTimeout(r, Date.now() - lastChange < 2500 ? FAST_MS : IDLE_MS));
    if (shooting) continue; // only while I take a picture
    tick++;
    let L; try { L = await look(); } catch (e) { trail('look failed: ' + e); continue; }
    const byPane = new Map();
    for (const t of tracked.values()) { if (!byPane.has(t.pane)) byPane.set(t.pane, []); byPane.get(t.pane).push(t); }
    for (const [pi, ts] of byPane) {
      const p = panes[pi], S = p && L.get(p.d.id); if (!S || p.win.isDestroyed()) continue;
      const sig = sigOf(S); if (lastSig.get(pi) === sig) continue; // nothing on this screen changed
      lastSig.set(pi, sig); lastChange = Date.now();
      const found = new Map(), moves = [];
      for (const t of ts) {
        if (t.still) continue;
        const f = find(S, t); found.set(t, f);
        if (f && f.sure) moves.push(f.y - t.py - t.dy);
      }
      // The page's scroll, agreed by the marks that matched clearly.
      const page = moves.length ? median(moves) : null;
      for (const t of ts) {
        if (t.still) continue;
        let f = found.get(t);
        if ((!f || !f.sure) && page !== null && page !== 0) {
          const x = t.px + t.dx, y = t.py + t.dy + page;
          if (inb(S, t, x, y) && diff(S, t, x, y, 2) < OK) f = { x, y, sure: true };
        }
        if (f && !f.sure) f = null; // a close call alone never moves a mark
        let dx = t.dx, dy = t.dy, shown = t.shown;
        if (f) { dx = f.x - t.px; dy = f.y - t.py; shown = true; t.miss = 0; }
        else if (!t.weak) { t.miss++; if (t.miss >= 3) shown = false; }
        if (shown === t.shown && dx === t.dx && dy === t.dy) continue;
        t.shown = shown; t.dx = dx; t.dy = dy;
        trail(`move #${t.pane}:${t.id} -> ${dx},${dy} shown ${shown} f ${f ? JSON.stringify(f) : 'none'} page ${page}`);
        if (DEBUG_FRAMES-- > 0) fs.writeFile(path.join(DATA, 'debug', `f${tick}.pgm`), Buffer.concat([Buffer.from(`P5 ${S.w} ${S.h} 255
`), Buffer.from(S.g)]), () => {});
        const fx = Math.round(dx / S.s), fy = Math.round(dy / S.s), mx = fx - t.fx, my = fy - t.fy; t.fx = fx; t.fy = fy;
        p.win.webContents.send('shift', { id: t.id, dx: fx, dy: fy, shown });
        for (const m of pending) if (m.pane === t.pane && m.id === t.id) moveMark(m, fx, fy, shown);
        // His open note box rides along with the mark it's tied to.
        if ((mx || my) && noteWin && !noteWin.isDestroyed() && noteAt && noteAt.tie && noteAt.pane === t.pane && noteAt.tie.id === t.id) {
          const b = noteWin.getBounds(); noteMoveTo(b.x + mx, b.y + my);
        }
      }
    }
  }
  tracking = false;
}

// ---- Marks live on their window (Nov 10) ----
// Every mark, note and answer belongs to the window it was drawn on. When that window moves, the whole thread rides
// along; when he switches apps, minimizes it, or another window covers the spot, the thread hides, and it comes back
// with the window. Drawn on the bare desktop, it stays put. tools/windows.ps1 reports the windows, top to bottom,
// only when they change; it runs only while something is on the glass. Scrolling inside the window is followed too:
// tools/scroll.ps1 watches the columns each thread sits in, in the window in front of him, and reports how far they moved.
const ANCHOR = process.env.GLASS_ANCHOR !== '0';
const anchors = new Map(); // `${pane}:${id}` -> { pane, id, pt (screen), hwnd, r0 (window x1,y1 when anchored), dx, dy, shown }
let winList = [], winFg = 0, winProc = null;
const winAt = (x, y, list = winList) => list.find(w => x >= w[1] && x < w[3] && y >= w[2] && y < w[4]) || null;
// windows.ps1 speaks real pixels; marks are in Windows' scaled ones. Unconverted at 150%, a mark hung on the wrong window and hid or drifted.
const dipWins = list => (list || []).map(w => { try { const r = screen.screenToDipRect(null, { x: w[1], y: w[2], width: w[3] - w[1], height: w[4] - w[2] }); return [w[0], Math.round(r.x), Math.round(r.y), Math.round(r.x + r.width), Math.round(r.y + r.height)]; } catch { return w; } });
const scaleAt = (x, y) => screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) }).scaleFactor || 1;
function startWins() {
  if (winProc || !ANCHOR) return;
  winProc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'tools', 'windows.ps1'), '-skipPid', String(process.pid)], { windowsHide: true });
  let buf = '';
  winProc.stdout.on('data', d => { buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop(); const l = lines.filter(Boolean).pop(); if (!l) return;
    try { const j = JSON.parse(l); winList = dipWins(j.w); winFg = j.fg; reanchor(); } catch {} });
  const me = winProc; me.on('exit', () => { if (winProc === me) winProc = null; if (anchors.size) setTimeout(startWins, 2000); });
}
function stopWinsIfIdle() { if (!anchors.size && winProc) { const p = winProc; winProc = null; winList = []; try { p.kill(); } catch {} } }
app.on('before-quit', () => { try { winProc && winProc.kill(); } catch {} });
// One look at the windows right now, for a moment when the watcher isn't running.
function windowsOnce() {
  if (winProc && winList.length) return Promise.resolve({ fg: winFg, w: winList });
  return new Promise(resolve => {
    const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'tools', 'windows.ps1'), '-skipPid', String(process.pid), '-once'], { windowsHide: true });
    let o = ''; ps.stdout.on('data', d => o += d);
    const t = setTimeout(() => { ps.kill(); resolve({ fg: 0, w: [] }); }, 5000);
    ps.on('close', () => { clearTimeout(t); try { const j = JSON.parse(o.trim().split(/\r?\n/).pop()); resolve({ ...j, w: dipWins(j.w) }); } catch { resolve({ fg: 0, w: [] }); } });
  });
}
function anchor(pane, id, r, keep) {
  if (!ANCHOR) return; const p = panes[pane]; if (!p || !r) return; const o = p.d.bounds;
  const pt = { x: o.x + (r.x1 + r.x2) / 2, y: o.y + (r.y1 + r.y2) / 2 };
  anchors.set(`${pane}:${id}`, { pane, id, pt, bx: [o.x + r.x1, o.x + r.x2], by: [o.y + r.y1, o.y + r.y2], hwnd: keep ? keep.hwnd : null, r0: keep ? keep.r0 : null, sy: keep && keep.sy || 0, dx: 0, dy: 0, shown: true });
  startWins(); if (winList.length) reanchor();
  if (!keep) denTie(`${pane}:${id}`, pt);
}
// ---- den tie (Nov 14): a mark over the Den rides the words under it. The Den says where they are; no pictures, no guessing. ----
const DEN = process.env.GLASS_DEN_API || (process.env.GLASS_DEN_URL ? process.env.GLASS_DEN_URL.replace(/\/$/, '') + '/api/den' : ''); // no Den set, no Den calls
function denTie(key, pt) {
  if (!DEN || process.env.GLASS_DEN_TIE === '0') return;
  fetch(DEN + '/tie', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, port: PORT, x: Math.round(pt.x), y: Math.round(pt.y) }), signal: AbortSignal.timeout(2500) }).catch(() => {});
}
// The Den's report: where each tied mark's words are now, in screen pixels, and whether they are in view.
// My window hands (win, go) speak real pixels; the glass speaks Windows' scaled ones. A request marked px is translated at the door,
// per screen, so it holds at 150% and with two screens at different scales.
function fromPx(c) {
  const at = (x, y) => screen.screenToDipPoint({ x: Math.round(x), y: Math.round(y) }), o = { ...c }; delete o.px;
  if (c.x1 != null && c.x2 != null) {
    const a = at(c.x1, c.y1 ?? c.y), b = at(c.x2, c.y2 ?? c.y); o.x1 = a.x; o.x2 = b.x;
    if (c.y1 != null) { o.y1 = a.y; o.y2 = b.y; } else if (c.y != null) o.y = a.y;
  } else if (c.x != null && c.y != null) {
    const a = at(c.x, c.y); o.x = a.x; o.y = a.y;
    for (const k of ['r', 'rx', 'ry']) if (c[k] != null) o[k] = Math.round(c[k] / screen.getDisplayNearestPoint(a).scaleFactor);
  }
  if (Array.isArray(c.avoid)) o.avoid = c.avoid.map(fromPx);
  return o;
}
function denPos(list) {
  const drop = [];
  for (const m of list || []) { const a = anchors.get(String(m.key)); if (!a) { drop.push(m.key); continue; } a.den = { x: m.x, y: m.y, shown: !!m.shown, s: m.s || 1 }; }
  reanchor(); return drop;
}
// A thread whose window closed used to stay hidden on the glass until a clear (still counted, still saved, never seen).
// Now: once its window is really gone (not just minimized), the thread moves to data/scene-closed.json and leaves the glass.
// `glass.js scene` still lists it under "kept aside".
function checkClosed(a) {
  a.checking = true;
  const ps = `Add-Type -Name W -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsWindow(System.IntPtr h);'; [U.W]::IsWindow([System.IntPtr]${a.hwnd})`;
  execFile('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 10000 }, async (err, out) => {
    a.checking = false;
    if (err || String(out).trim() !== 'False' || !anchors.has(`${a.pane}:${a.id}`)) return;
    a.missSince = 0;
    const p = panes[a.pane]; if (!p || p.win.isDestroyed()) return;
    try {
      const g = (await run(p, { op: 'scene' })).find(x => x.id === a.id);
      if (g) { let old = []; try { old = JSON.parse(fs.readFileSync(SCENE_CLOSED, 'utf8')).items || []; } catch {}
        const item = { ...g, pane: a.pane, screen: p.primary ? 'main' : 'second', win: { hwnd: a.hwnd, r0: a.r0, sy: a.sy || 0 }, waiting: [] };
        fs.writeFileSync(SCENE_CLOSED, JSON.stringify({ saved: new Date().toISOString(), items: [item, ...old].slice(0, 60) }, null, 1)); }
      await run(p, { op: 'clear', id: a.id });
      anchors.delete(`${a.pane}:${a.id}`); tracked.delete(`${a.pane}:${a.id}`);
      for (let k = pending.length - 1; k >= 0; k--) if (pending[k].pane === a.pane && pending[k].id === a.id) pending.splice(k, 1);
      trail(`window closed: thread #${a.pane}:${a.id} kept aside`); log({ who: 'glass', op: 'closed', id: a.pane * 1000 + a.id }); puckSay(); stopWinsIfIdle();
    } catch (e) { trail('closed check failed: ' + e); }
  });
}
function reanchor() {
  if (snipping) return; // his snip covers the screen for a moment; nothing really moved
  for (const a of anchors.values()) {
    if (a.hwnd === null) { const w = winAt(a.pt.x, a.pt.y); a.hwnd = w ? w[0] : 0; a.r0 = w ? [w[1], w[2]] : null; }
    if (!a.hwnd && !a.den) continue; // on the bare desktop: stays put
    if (!a.hwnd) { // tied to the Den's words, and I couldn't tell which window: the Den's word is enough
      const dx = a.den.x - a.pt.x, dy = a.den.y - a.pt.y, shown = a.den.shown, s = a.den.s || 1;
      if (shown === a.shown && dx === a.dx && dy === a.dy && s === (a.s || 1)) continue;
      a.dx = dx; a.dy = dy; a.shown = shown; a.s = s; const p = panes[a.pane]; if (!p || p.win.isDestroyed()) continue;
      p.win.webContents.send('shift', { id: a.id, dx, dy, shown, s });
      for (const m of pending) if (m.pane === a.pane && m.id === a.id) moveMark(m, dx, dy, shown, s);
      continue;
    }
    const i = winList.findIndex(w => w[0] === a.hwnd);
    // Missing from the list for a few seconds: minimized, or closed. If closed, the thread is put aside, not left hidden forever.
    if (i < 0) { if (!a.missSince) { a.missSince = Date.now(); setTimeout(reanchor, 3500); } else if (Date.now() - a.missSince > 3000 && !a.checking) checkClosed(a); }
    else a.missSince = 0;
    let dx = a.dx, dy = a.dy, shown = false;
    if (i >= 0) {
      const w = winList[i]; dx = w[1] - a.r0[0]; dy = w[2] - a.r0[1] + (a.sy || 0);
      if (a.den) { dx = a.den.x - a.pt.x; dy = a.den.y - a.pt.y; }
      const x = a.pt.x + dx, y = a.pt.y + dy;
      shown = (a.den ? a.den.shown : !a.lost) && x >= w[1] && x < w[3] && y >= w[2] + 30 && y < w[4] && !winList.slice(0, i).some(u => x >= u[1] && x < u[3] && y >= u[2] && y < u[4]);
    }
    const s = a.den ? a.den.s || 1 : 1;
    if (shown === a.shown && dx === a.dx && dy === a.dy && s === (a.s || 1)) continue;
    a.s = s;
    const mx = dx - a.dx, my = dy - a.dy; a.dx = dx; a.dy = dy; a.shown = shown;
    const p = panes[a.pane]; if (!p || p.win.isDestroyed()) continue;
    p.win.webContents.send('shift', { id: a.id, dx, dy, shown, s });
    for (const m of pending) if (m.pane === a.pane && m.id === a.id) moveMark(m, dx, dy, shown, s);
    if ((mx || my) && noteWin && !noteWin.isDestroyed() && noteAt && noteAt.tie && noteAt.pane === a.pane && noteAt.tie.id === a.id) { const b = noteWin.getBounds(); noteMoveTo(b.x + mx, b.y + my); }
  }
}
// ---- Scrolling inside the window (Nov 10, his first v2 test: our chat scrolled, my underline stayed behind) ----
// tools/scroll.ps1 keeps a snapshot of the page around each thread and finds it again in the window's own picture,
// a few times a second, for the window in front of him. Found: the thread moves with it. Gone: the thread hides,
// and it comes back when its page does.
let scrollProc = null, scrollSent = '';
function scrollWatch() {
  if (!ANCHOR || process.env.GLASS_SCROLL === '0') return;
  const by = new Map(); // hwnd -> ["key:x1,x2,y1,y2"] relative to the window's visible top-left, where the mark is now
  for (const [key, a] of anchors) {
    if (a.den || !a.hwnd || !a.r0 || !a.bx || !a.by) continue; const w = winList.find(u => u[0] === a.hwnd); if (!w) continue;
    const k = scaleAt(a.pt.x, a.pt.y); // scroll.ps1 works on the window's real pixels
    let x1 = Math.round((a.bx[0] + a.dx - w[1]) * k), x2 = Math.round((a.bx[1] + a.dx - w[1]) * k); if (x2 - x1 < 40) { x1 -= 30; x2 += 30; }
    const y1 = Math.round((a.by[0] + a.dy - w[2]) * k), y2 = Math.round((a.by[1] + a.dy - w[2]) * k);
    if (!by.has(a.hwnd)) by.set(a.hwnd, []); by.get(a.hwnd).push(`${key.replace(':', '_')}:${x1},${x2},${y1},${y2}`);
  }
  if (!by.size) { if (scrollProc) { try { scrollProc.kill(); } catch {} scrollProc = null; scrollSent = ''; } return; }
  // Send only when the set of threads changes; the helper moves its own boxes as it finds them.
  const ids = [...by].map(([h, l]) => `${h} ${l.map(e => e.split(':')[0]).join(',')}`).join('|');
  if (!scrollProc && Date.now() - (scrollWatch.spawned || 0) < 10000) return; // it just died: wait before starting another
  if (!scrollProc) {
    scrollWatch.spawned = Date.now();
    scrollProc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'tools', 'scroll.ps1')], { windowsHide: true, env: { ...process.env, SCROLL_DEBUG: process.env.GLASS_SCROLL_DEBUG || '', SCROLL_SNAP: process.env.GLASS_SCROLL_SNAP || '' } });
    scrollProc.stderr.on('data', d => trail('scroll err: ' + String(d).slice(0, 300)));
    let buf = ''; scrollSent = '';
    scrollProc.stdout.on('data', d => { buf += d; const ls = buf.split(/\r?\n/); buf = ls.pop(); for (const l of ls) { try { onScroll(JSON.parse(l)); } catch { if (l.trim()) trail('scroll out: ' + l.slice(0, 200)); } } });
    const me = scrollProc; me.on('exit', () => { if (scrollProc === me) { scrollProc = null; scrollSent = ''; } });
  }
  if (ids === scrollSent) return;
  const was = new Set(scrollSent.split('|').filter(Boolean).map(l => l.split(' ')[0]));
  for (const [h, l] of by) { scrollProc.stdin.write(`${h} ${l.join(';')}\n`); was.delete(String(h)); }
  for (const h of was) scrollProc.stdin.write(h + '\n'); // a window with no threads left
  scrollSent = ids;
}
function onScroll(m) {
  const a = anchors.get(String(m.k).replace('_', ':')); if (!a || a.hwnd !== m.h) return;
  if (m.lost) { if (!a.lost) { a.lost = true; a.forceShift = true; reanchor(); } return; }
  a.sy = (a.sy || 0) + (m.dy || 0) / scaleAt(a.pt.x, a.pt.y); if (a.lost) { a.lost = false; a.forceShift = true; } reanchor();
}
setInterval(scrollWatch, 700);
app.on('before-quit', () => { try { scrollProc && scrollProc.kill(); } catch {} });
ipcMain.on('track', (e, id, r) => { const p = paneOf(e.sender); if (!p) return; const i = panes.indexOf(p); anchor(i, id, r, restoreKeep.get(`${i}:${id}`)); restoreKeep.delete(`${i}:${id}`); track(i, id, r); });
ipcMain.on('untrack', (e, ids) => { const p = paneOf(e.sender); if (!p) return; for (const id of ids) { tracked.delete(`${panes.indexOf(p)}:${id}`); anchors.delete(`${panes.indexOf(p)}:${id}`); } stopWinsIfIdle(); });

// ---- The glass never forgets (Nov 10) ----
// What's on it is saved every couple of seconds when it changes (data/scene.json): his marks and words, my answers and
// my own marks, the pills, which window each lives on, and what was still waiting for ➤. When the glass starts, it puts
// back everything whose window is still open, with the same numbers, so a crash or a restart loses nothing.
// Things whose window closed (a reboot) are kept in data/scene-closed.json, and glass.js scene shows them.
const SCENE = path.join(DATA, 'scene.json'), SCENE_CLOSED = path.join(DATA, 'scene-closed.json');
const restoreKeep = new Map(); // `${pane}:${id}` -> { hwnd, r0 } for a thread being put back
let lastScene = '', restoring = false, sceneBack = false;
async function sceneNow() {
  const all = [];
  for (const [i, p] of panes.entries()) {
    if (p.win.isDestroyed()) continue;
    const gs = await run(p, { op: 'scene' }).catch(() => []);
    for (const g of gs) { const a = anchors.get(`${i}:${g.id}`); all.push({ ...g, pane: i, screen: p.primary ? 'main' : 'second',
      win: a && a.hwnd ? { hwnd: a.hwnd, r0: a.r0, sy: a.sy || 0 } : null, waiting: pending.filter(m => m.pane === i && m.id === g.id).map(({ pane, ...m }) => m) }); }
  }
  return all;
}
setInterval(async () => {
  // Never save before the put-back has run: a slow start used to save an empty glass over the real one (Nov 10).
  if (restoring || !restoredOnce || !sceneBack || !panes.length) return;
  try { const s = await sceneNow(), props = [...proposals].filter(([, m]) => m.raw && !m.kept).map(([gid, m]) => ({ gid, ...m })), k = JSON.stringify([s, props]); if (k === lastScene) return; lastScene = k;
    fs.writeFile(SCENE, JSON.stringify({ saved: new Date().toISOString(), items: s, proposals: props }, null, 1), () => {}); } catch (e) { trail('scene save failed: ' + e); }
}, 2000);
async function restoreScene() {
  try { await restoreSceneNow(); } finally { sceneBack = true; }
}
async function restoreSceneNow() {
  if (process.env.GLASS_NORESTORE === '1') return;
  let saved; try { saved = JSON.parse(fs.readFileSync(SCENE, 'utf8')); } catch { return; }
  const items = saved.items || []; if (!items.length) return;
  restoring = true;
  try {
    const now = await windowsOnce(), alive = new Set((now.w || []).map(w => w[0])), closed = [];
    let back = 0;
    for (const g of items) {
      const p = panes[g.pane] || panes.find(x => (x.primary ? 'main' : 'second') === g.screen); if (!p) continue;
      const i = panes.indexOf(p);
      if (g.win && !alive.has(g.win.hwnd)) { closed.push(g); continue; }
      if (g.win) restoreKeep.set(`${i}:${g.id}`, { hwnd: g.win.hwnd, r0: g.win.r0, sy: g.win.sy || 0 });
      try {
        const id = await run(p, { op: 'putback', g });
        if (!id) { restoreKeep.delete(`${i}:${g.id}`); continue; }
        for (const m of g.waiting || []) pending.push({ ...m, pane: i });
        if (g.hide) hides.push({ pane: i, id: g.id, box: g.hide });
        back++;
      } catch (e) { trail('put back failed: ' + e); }
    }
    if (closed.length) { let old = []; try { old = JSON.parse(fs.readFileSync(SCENE_CLOSED, 'utf8')).items || []; } catch {}
      fs.writeFileSync(SCENE_CLOSED, JSON.stringify({ saved: saved.saved, items: [...closed, ...old].slice(0, 60) }, null, 1)); }
    // My versions waiting for his Keep come back too, beside the same marks (Nov 10: a restart used to drop them).
    for (const pr of saved.proposals || []) {
      try { const id = await doCmd(JSON.parse(JSON.stringify(pr.raw))); proposals.set(id, { file: pr.file, old: pr.old, new: pr.new, raw: pr.raw }); }
      catch (e) { trail('put back version failed: ' + e); }
    }
    puckSay(); trail(`put back ${back} of ${items.length}${closed.length ? `, ${closed.length} whose window closed kept aside` : ''}`);
    log({ who: 'glass', op: 'restored', back, of: items.length, closed: closed.length });
  } finally { restoring = false; }
}

// ---- Talk instead of type: his voice in a note box goes through the Ear (local, his own model) ----
const EAR = process.env.GLASS_EAR_DIR || path.join(__dirname, '..', '..', 'ear');
ipcMain.handle('note-audio', async (_e, buf) => {
  const dir = path.join(DATA, 'voice'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, new Date().toISOString().replace(/[:.]/g, '-') + '.webm');
  fs.writeFileSync(file, Buffer.from(buf));
  return await new Promise(resolve => {
    const py = spawn(path.join(EAR, '.venv', 'Scripts', 'python.exe'), [path.join(EAR, 'dump_transcribe.py'), file], { cwd: EAR, windowsHide: true });
    let out = '', err = '';
    const t = setTimeout(() => { py.kill(); resolve({ error: 'The Ear took too long.' }); }, 120000);
    py.stdout.on('data', d => out += d); py.stderr.on('data', d => err += d);
    py.on('error', e => { clearTimeout(t); resolve({ error: String(e.message || e) }); });
    py.on('close', () => {
      clearTimeout(t);
      const line = out.trim().split('\n').pop();
      try { const j = JSON.parse(line); resolve(j.ok ? { text: (j.text || '').trim() } : { error: j.error || 'The Ear could not hear it.' }); }
      catch { trail('ear: ' + (err || out).slice(-400)); resolve({ error: 'The Ear did not answer.' }); }
    });
  });
});

async function shot(which = 'all', clean = false) {
  // The glass is hidden from screen captures; a picture for me shows it again, unless I want his screen clean (to read it).
  if (clean) return shotNow(which, '-clean');
  return shotNow(which);
}

async function shotNow(which = 'all', tag = '') {
  // A clean read of his screen: the glass steps out of the picture for that instant only (his catch, Nov 7: his snips came out with the glass missing).
  if (tag === '-clean') { protect(true); await new Promise(r => setTimeout(r, 60)); try { return await shotNowRaw(which, tag); } finally { protect(false); } }
  return shotNowRaw(which, tag);
}
async function shotNowRaw(which = 'all', tag = '') {
  const p = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 3840, height: 2160 } });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = [];
  screen.getAllDisplays().forEach((d, i) => {
    const isMain = d.id === p.id;
    if (which === 'main' || which === 'primary') { if (!isMain) return; }
    else if (which === 'second') { if (isMain) return; }
    const src = sources.find(s => String(s.display_id) === String(d.id)) || sources[i];
    if (!src) return;
    let img = src.thumbnail.resize({ width: d.bounds.width, height: d.bounds.height });
    // Anything he hid is painted solid before the picture is saved, so the glass never shows it to me, not even to read.
    img = paintHides(img, d.bounds);
    const file = path.join(SHOTS, `${stamp}-${isMain ? 'main' : 'second'}${tag}.png`);
    fs.writeFileSync(file, img.toPNG());
    out.push({ file, screen: isMain ? 'main' : 'second', bounds: d.bounds });
  });
  return out;
}

// The glass draws in Windows' scaled units (DIPs). The PowerShell helpers work in real pixels. These convert,
// so a laptop at 125-150% lines up the same as a desktop at 100%.
const toScreen = ([x, y]) => { try { const p = screen.dipToScreenPoint({ x, y }); return [Math.round(p.x), Math.round(p.y)]; } catch { return [x, y]; } };
const toDip = ([x, y]) => { try { const p = screen.screenToDipPoint({ x, y }); return [Math.round(p.x), Math.round(p.y)]; } catch { return [x, y]; } };
function whereIs(pts) {
  if (!pts.length) return Promise.resolve([]);
  pts = pts.map(toScreen);
  return new Promise(resolve => {
    const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'tools', 'where.ps1'), pts.map(p => p.join(',')).join(';')], { windowsHide: true });
    let o = ''; ps.stdout.on('data', d => o += d);
    const t = setTimeout(() => { ps.kill(); resolve([]); }, 4000);
    ps.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(o).map(w => { const [x1, y1] = toDip([w.x1, w.y1]), [x2, y2] = toDip([w.x2, w.y2]); return { ...w, x1, y1, x2, y2 }; })); } catch { resolve([]); } });
    ps.on('error', () => { clearTimeout(t); resolve([]); });
  });
}

// ---- A mark into the Den: a picture of exactly what he marked, its words as text, and his note ----
const HOMEBASE = process.env.GLASS_DEN_URL || '';
async function denApi(url, body) {
  const r = await fetch(HOMEBASE + '/api/den' + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Den said ${r.status}`); return j;
}
function ocrText(file) {
  return new Promise(resolve => {
    const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'tools', 'ocr.ps1'), file], { windowsHide: true });
    let o = ''; ps.stdout.on('data', d => o += d);
    const t = setTimeout(() => { ps.kill(); resolve(''); }, 15000);
    ps.on('close', () => { clearTimeout(t); try { resolve((JSON.parse(o.replace(/[\u0000-\u001f]/g, ' ')).lines || []).map(l => l.text).join('\n')); } catch { resolve(''); } });
    ps.on('error', () => { clearTimeout(t); resolve(''); });
  });
}
async function markToDen(paneIdx, id, note) {
  const p = panes[paneIdx]; if (!p) throw new Error('no such screen');
  const o = p.d.bounds, r = await run(p, { op: 'rect', id });
  if (!r) throw new Error(`no mark #${paneIdx * 1000 + id}`);
  const color = r.color || null, kind = r.kind === 'circle' ? 'circle' : r.kind === 'underline' || r.kind === 'highlight' ? 'underline' : 'box';
  if (!r.mark) { // a loose note: just his words
    const it = await denApi('/cards', { kind: 'drop', title: '', note: note || '', by: 'hunter', from: { app: 'the glass', title: 'a note', screen: p.primary ? 'main' : 'second' } });
    log({ who: 'hunter', op: 'den', id: paneIdx * 1000 + id, item: it.id }); return it.id;
  }
  // Screen pixels of the mark, and the window under it. A mark over the Den goes onto the card under it; anything else lands as a drop.
  const sx1 = Math.round(o.x + r.x1), sy1 = Math.round(o.y + r.y1), sx2 = Math.round(o.x + r.x2), sy2 = Math.round(o.y + r.y2);
  const [win] = await whereIs([[Math.round((sx1 + sx2) / 2), Math.round((sy1 + sy2) / 2)]]);
  const [s] = await shotNow(p.primary ? 'main' : 'second', '-clean');
  const pad = 8, img = nativeImage.createFromPath(s.file), size = img.getSize();
  const x = Math.max(0, Math.round(r.x1 - pad)), y = Math.max(0, Math.round(r.y1 - pad));
  const crop = img.crop({ x, y, width: Math.min(size.width - x, Math.round(r.x2 - r.x1 + pad * 2)), height: Math.min(size.height - y, Math.round(r.y2 - r.y1 + pad * 2)) });
  const file = s.file.replace('-clean.png', `-snip-${paneIdx * 1000 + id}.png`); fs.writeFileSync(file, crop.toPNG());
  const words = await ocrText(file);
  const from = { app: win?.app || null, title: win?.title || null, screen: p.primary ? 'main' : 'second' };
  const res = await denApi('/glass', { screenRect: { x1: sx1, y1: sy1, x2: sx2, y2: sy2 }, words, note: note || '', color, kind, snip: crop.toPNG().toString('base64'), from, waitMs: 3000 });
  log({ who: 'hunter', op: 'den', id: paneIdx * 1000 + id, item: res.card, placed: !!res.placed, mark: res.n || null, snip: file });
  return res.placed ? `${res.card} · mark ${res.n}` : res.card;
}

// ---- My versions: he taps Keep and it's written into the real file, or Drop and it's gone ----
const proposals = new Map(); // gid -> { file, old, new }
// ✎ Steer on my version: a note box under it; his words come straight to me, no ➤ needed.
// ✕ on his steer: just that steer is taken back, it won't go with ➤, and the thread stays.
ipcMain.on('unsteer', (e, localId) => { const p = paneOf(e.sender); if (!p) return; const i = panes.indexOf(p);
  pending = pending.filter(m => !(m.op === 'steer' && m.gid === i * 1000 + localId)); puckSay();
  log({ who: 'hunter', op: 'unsteer', id: i * 1000 + localId }); });
ipcMain.on('steer', async (e, localId, at, prev) => {
  const p = paneOf(e.sender); if (!p) return; await finishNote();
  const i = panes.indexOf(p), o = p.d.bounds;
  openNote(i, at.x + o.x, at.y + o.y, null);
  noteAt.steer = i * 1000 + localId; noteAt.x = at.x + o.x; noteAt.y = at.y + o.y;
  {
    const W = Math.max(NOTE.w - 2 * OUT, at.w || 0), Hh = NOTE.h - 2 * OUT, wa0 = p.d.workArea || p.d.bounds, all = cardRects.get(i) || [];
    const ax = at.x + o.x, ay = at.y + o.y, cr = all.find(r => ax + 6 >= r.x1 && ax + 6 <= r.x2 && Math.abs(r.y2 - (ay - 8)) < 10);
    if (cr) {
      const fits = (x, y) => x >= wa0.x + 8 && y >= wa0.y + 8 && x + W <= wa0.x + wa0.width - 8 && y + Hh <= wa0.y + wa0.height - 8 &&
        !all.some(r => r !== cr && x < r.x2 + 6 && x + W > r.x1 - 6 && y < r.y2 + 6 && y + Hh > r.y1 - 6);
      const spot = [[cr.x1 + 2, cr.y2 + 6], [cr.x2 + 8, cr.y1 + 2], [cr.x1 - 8 - W, cr.y1 + 2], [cr.x1 + 2, cr.y1 - 6 - Hh]].find(([x, y]) => fits(x, y));
      if (spot) { noteAt.x = spot[0]; noteAt.y = spot[1]; }
    }
  }
  const wa = p.d.workArea || p.d.bounds; if (noteAt.y + NOTE.h > wa.y + wa.height - 8) noteAt.y = wa.y + wa.height - 8 - NOTE.h;
  if (noteWin) { noteWH = { w: Math.max(NOTE.w, (at.w || 0) + 2 * OUT), h: NOTE.h }; noteWin.setBounds({ x: noteAt.x - OUT, y: noteAt.y - OUT, width: noteWH.w, height: noteWH.h });
    noteWin.webContents.once('did-finish-load', () => noteWin && noteWin.webContents.executeJavaScript(`(() => { const el=document.getElementById('t'); if (!el) return; el.placeholder=${JSON.stringify(proposals.has(i * 1000 + localId) ? 'Steer my version: what should change? Type or tap the mic. Enter keeps it; ✕ on it takes it back; nothing goes until ➤' : 'Reply to keep this thread going. Type or tap the mic. Enter keeps it; ✕ on it takes it back; nothing goes until ➤')}; el.value=${JSON.stringify(prev || '')}; el.dispatchEvent(new Event('input')); })();`).catch(() => {})); }
});
// Write beside the file, then rename over it: a reader never sees half a file (same as tools/glass-edit.mjs).
function atomicWriteSync(file, data) {
  const tmp = file + '.tmp';
  try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); }
  catch (err) { try { fs.unlinkSync(tmp); } catch {} throw err; }
}
ipcMain.on('proposal', async (e, localId, choice) => {
  const p = paneOf(e.sender); if (!p) return;
  const i = panes.indexOf(p), gid = i * 1000 + localId, meta = proposals.get(gid) || {};
  let ok = choice === 'keep', text = '', written = false;
  if (choice === 'keep' && meta.file) {
    try {
      // Match whatever line endings the file uses, and write it back with the same ones (Nov 9: a CRLF README missed).
      const raw = fs.readFileSync(meta.file, 'utf8'), crlf = raw.includes('\r\n'), lf = t => String(t).replace(/\r\n/g, '\n');
      const src = lf(raw), old = lf(meta.old), neu = lf(meta.new), at = src.indexOf(old), again = at < 0 ? -1 : src.indexOf(old, at + 1);
      if (at < 0) { ok = false; text = "couldn't find it in the file; I'll do it by hand"; }
      else if (again >= 0) { ok = false; text = "it's in the file twice; I'll do it by hand"; }
      else { const out = src.slice(0, at) + neu + src.slice(at + old.length); atomicWriteSync(meta.file, crlf ? out.replace(/\n/g, '\r\n') : out); written = true; text = `kept ✓ written to ${path.basename(meta.file)}`; }
    } catch (err) { ok = false; text = 'writing failed: ' + err.message; }
  } else if (choice === 'keep') text = "kept ✓ I'll make the change";
  await run(p, { op: 'proposed', id: localId, choice, ok, text }).catch(() => {});
  if (choice === 'drop') proposals.delete(gid);
  if (choice === 'keep' && proposals.has(gid)) proposals.get(gid).kept = true;
  if (choice === 'keep' && ok) for (const m of pending) if (m.op === 'steer' && m.gid === gid) { m.kept = true; m.written = written; m.ver = { old: meta.old || null, new: meta.new || null }; } // the steer keeps the version it was about
  if (choice === 'keep') { keptWaiting++; puckSay(); }
  log({ who: 'hunter', op: 'proposal', id: gid, choice, written, file: meta.file || null, note: text });
});

// ---- Watching a spot for him: read it every so often, light it up when it changes ----
const watchers = new Map(); // gid -> { ... }
const numOf = t => { const m = String(t).replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
async function startWatch(cmd) {
  let gid, rect;
  if (cmd.to != null) {
    gid = await doCmd({ op: 'watchmark', to: cmd.to, label: cmd.label });
    const i = Math.floor(gid / 1000), r = await run(panes[i], { op: 'rect', id: gid % 1000 }), o = panes[i].d.bounds;
    rect = { x1: r.x1 + o.x, y1: r.y1 + o.y, x2: r.x2 + o.x, y2: r.y2 + o.y };
  } else {
    rect = { x1: cmd.x1, y1: cmd.y1, x2: cmd.x2, y2: cmd.y2 };
    gid = await doCmd({ op: 'watchmark', ...rect, label: cmd.label });
  }
  const i = Math.floor(gid / 1000), w = { gid, pane: i, rect, label: cmd.label || '', every: Math.max(10, Number(cmd.every) || 60), above: cmd.above, below: cmd.below, last: null };
  w.last = await readSpot(w);
  w.timer = setInterval(() => checkWatch(w).catch(err => trail('watch failed: ' + err)), w.every * 1000);
  watchers.set(gid, w);
  log({ who: 'odie', op: 'watching', id: gid, label: w.label, every: w.every, now: w.last });
  return gid;
}
async function readSpot(w) {
  const p = panes[w.pane], o = p.d.bounds;
  const [s] = await shotNow(p.primary ? 'main' : 'second', '-clean');
  const img = nativeImage.createFromPath(s.file), x = Math.max(0, w.rect.x1 - o.x), y = Math.max(0, w.rect.y1 - o.y);
  // Read it at twice the size: small numbers read much better.
  const crop = img.crop({ x, y, width: Math.max(4, w.rect.x2 - w.rect.x1), height: Math.max(4, w.rect.y2 - w.rect.y1) });
  const big = crop.resize({ width: crop.getSize().width * 2, quality: 'best' });
  const f = s.file.replace('-clean.png', `-watch-${w.gid}.png`); fs.writeFileSync(f, big.toPNG());
  const text = (await ocrText(f)).replace(/\s+/g, ' ').trim();
  fs.unlink(s.file, () => {}); fs.unlink(f, () => {});
  return text;
}
async function checkWatch(w) {
  if (shooting) return;
  const p = panes[w.pane]; if (!p || !(await run(p, { op: 'rect', id: w.gid % 1000 }).catch(() => null))) { clearInterval(w.timer); watchers.delete(w.gid); return; }
  const now = await readSpot(w); if (!now || now === w.last) return;
  const a = numOf(w.last), b = numOf(now);
  let hit = true;
  if (w.above != null) hit = b != null && b > Number(w.above) && !(a != null && a > Number(w.above));
  if (w.below != null) hit = b != null && b < Number(w.below) && !(a != null && a < Number(w.below));
  const was = w.last; w.last = now;
  if (!hit) return;
  const text = `${w.label ? w.label + ' ' : ''}changed: ${was || '(nothing)'} → ${now}`;
  await run(p, { op: 'watchhit', id: w.gid % 1000, text }).catch(() => {});
  log({ who: 'glass', op: 'watch', id: w.gid, label: w.label, from: was, to: now });
}

async function dropToDen(title, which) {
  const shots = await shot(which || 'primary');
  const results = [];
  for (const s of shots) {
    const d = panes.find(p => (p.primary ? 'main' : 'second') === s.screen)?.d;
    const [win] = d ? await whereIs([[Math.round(d.bounds.x + d.bounds.width / 2), Math.round(d.bounds.y + d.bounds.height / 2)]]) : [null];
    const words = await ocrText(s.file);
    const it = await denApi('/cards', { kind: 'drop', title: title && title !== 'From the glass' ? title : '', note: '', words, by: 'hunter', data: fs.readFileSync(s.file).toString('base64'), mime: 'image/png', name: path.basename(s.file), from: { app: win?.app || null, title: win?.title || null, screen: s.screen } });
    results.push({ file: s.file, card: it.id });
  }
  return { title, results };
}

function body(req) {
  return new Promise(res => { let d = ''; req.on('data', c => d += c); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch { res({}); } }); });
}

const run = (pane, cmd) => pane.win.webContents.executeJavaScript(`window.glass.do(${JSON.stringify(cmd)})`);
// My cards stay off my own face and his tools: each pane knows where the bubble, the key list and the puck sit (Nov 10:
// a card landed on the bubble's sentence twice in his first test). Sent only when they move.
let fixedSent = [];
setInterval(() => {
  const wins = [mirror, legend, puck].filter(w => w && !w.isDestroyed() && w.isVisible()).map(w => w.getBounds());
  panes.forEach((p, i) => {
    if (!p.win || p.win.isDestroyed()) return;
    const o = p.d.bounds, r = wins.filter(b => b.x < o.x + o.width && b.x + b.width > o.x && b.y < o.y + o.height && b.y + b.height > o.y)
      .map(b => ({ x1: b.x - o.x, y1: b.y - o.y, x2: b.x + b.width - o.x, y2: b.y + b.height - o.y }));
    const s = JSON.stringify(r); if (s === fixedSent[i]) return; fixedSent[i] = s;
    p.win.webContents.executeJavaScript('window.fixedAvoid = ' + s).catch(() => {});
  });
}, 700);

async function doCmd(cmd) {
  if (cmd.op === 'den') {
    const i = Math.floor(cmd.to / 1000), n = await markToDen(i, cmd.to % 1000, cmd.note || '');
    await run(panes[i], { op: 'status', id: cmd.to % 1000, state: 'done', text: `in the Den · #${n}` }).catch(() => {});
    return n;
  }
  if ((cmd.op === 'propose' || cmd.op === 'watchmark') && cmd.to != null) {
    const i = Math.floor(cmd.to / 1000); if (!panes[i]) throw new Error(`no mark #${cmd.to}`);
    if (Array.isArray(cmd.avoid)) { const o = panes[i].d.bounds; cmd.avoid = cmd.avoid.map(r => ({ x1: r.x1 - o.x, y1: r.y1 - o.y, x2: r.x2 - o.x, y2: r.y2 - o.y })); }
    const id = await run(panes[i], { ...cmd, id: cmd.to % 1000 }); return i * 1000 + id;
  }
  if (cmd.op === 'answer' || cmd.op === 'status') {
    const i = Math.floor(cmd.to / 1000), target = panes[i]; if (!target) throw new Error(`no mark #${cmd.to}`);
    if (Array.isArray(cmd.avoid)) { const o = target.d.bounds; cmd.avoid = cmd.avoid.map(r => ({ x1: r.x1 - o.x, y1: r.y1 - o.y, x2: r.x2 - o.x, y2: r.y2 - o.y })); }
    if (target !== active) { await run(active, { op: 'hide' }); const f = active.d.bounds, o = target.d.bounds; cmd.enter = f.x < o.x ? 'left' : 'right'; cmd.x = o.width / 2; cmd.y = o.height / 2; active = target; }
    const id = await run(target, { ...cmd, id: cmd.to % 1000 });
    return i * 1000 + id;
  }
  // Every pane hears clear/list; drawing goes to the screen the mark starts on.
  if (cmd.op === 'clear') { if (!cmd.id && (cmd.who === 'all' || cmd.who === 'hunter')) hides = []; let n = 0; for (const p of panes) n += await run(p, cmd); return n; }
  if (cmd.op === 'list' || cmd.op === 'scene') { const all = []; for (const p of panes) all.push(...(await run(p, cmd))); return all; }
  if (cmd.op === 'say' || cmd.op === 'hide') return run(active, cmd);
  const ax = cmd.x ?? cmd.x1 ?? (cmd.points && cmd.points[0][0]), ay = cmd.y ?? cmd.y1 ?? (cmd.points && cmd.points[0][1]);
  const target = panes.find(p => ax >= p.d.bounds.x && ax < p.d.bounds.x + p.d.bounds.width && ay >= p.d.bounds.y && ay < p.d.bounds.y + p.d.bounds.height) || active;
  const o = target.d.bounds;
  if (cmd.op === 'flash') { // Pick's frame: my cursor stays where it is, and the other screen's frame comes off
    for (const p of panes) if (p !== target) run(p, { op: 'flash' }).catch(() => {});
    return run(target, { ...cmd, x1: cmd.x1 - o.x, y1: cmd.y1 - o.y, x2: cmd.x2 - o.x, y2: cmd.y2 - o.y });
  }
  ['x', 'x1', 'x2'].forEach(k => { if (typeof cmd[k] === 'number') cmd[k] -= o.x; });
  ['y', 'y1', 'y2'].forEach(k => { if (typeof cmd[k] === 'number') cmd[k] -= o.y; });
  if (Array.isArray(cmd.points)) cmd.points = cmd.points.map(([px, py]) => [px - o.x, py - o.y]);
  if (Array.isArray(cmd.avoid)) cmd.avoid = cmd.avoid.map(r => ({ x1: r.x1 - o.x, y1: r.y1 - o.y, x2: r.x2 - o.x, y2: r.y2 - o.y }));
  if (target !== active) {
    // My cursor leaves one screen and comes in from the side that faces it.
    const from = active.d.bounds;
    await run(active, { op: 'hide' });
    cmd.enter = from.x < o.x ? 'left' : from.x > o.x ? 'right' : from.y < o.y ? 'top' : 'bottom';
    active = target;
  }
  // Marks are numbered across screens: screen index * 1000 + local id.
  const id = await run(target, cmd);
  return id ? panes.indexOf(target) * 1000 + id : 0;
}

http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  // Only the AI's own commands get in. A web page in his browser can send requests to 127.0.0.1 too: browsers mark those
  // with an Origin header, and a site pretending to be 127.0.0.1 (DNS rebinding) shows its own name in Host. Both are refused,
  // so no page can draw fake notes on his screen, put up a version that writes a file on Keep, or read what he sent.
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (req.headers.origin || !['127.0.0.1', 'localhost', '[::1]'].includes(host)) { res.writeHead(403); return res.end(); }
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/state') return send(200, { ok: true, displays: displaysInfo(), seq, bootId: BOOT_ID, events: events.slice(-50), link: link(), puck: puck && !puck.isDestroyed() ? puck.getBounds() : null, card: mirror && !mirror.isDestroyed() && mirror.isVisible() ? mirror.getBounds() : null });
    if (req.method === 'GET' && url.pathname === '/wait') {
      const since = Number(url.searchParams.get('since') || seq), ms = Math.min(Number(url.searchParams.get('ms') || 60000), 3600000);
      const bootArg = url.searchParams.get('boot'); // from another boot (or a since past our seq): tell the watch to re-read /unread
      if (bootArg ? bootArg !== BOOT_ID : since > seq) return send(200, { seq, bootId: BOOT_ID, reset: true, events: [] });
      // I wake for his sends and Den drops, his Keep/Drop on my versions, and a spot I'm watching changing.
      const wakes = e => (e.who === 'hunter' && ['send', 'drop', 'proposal'].includes(e.op)) || (e.who === 'glass' && e.op === 'watch');
      const has = () => events.some(e => e.n > since && wakes(e));
      const done = () => send(200, { seq, bootId: BOOT_ID, events: events.filter(e => e.n > since && (e.who === 'hunter' || e.who === 'glass')) });
      if (has()) return done();
      res.on('close', () => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); clearTimeout(t); linkSay(true); } });
      const t = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); lastWaiting = Date.now(); done(); }, ms);
      const w = () => { if (has()) { clearTimeout(t); lastWaiting = Date.now(); done(); } else waiters.push(w); };
      waiters.push(w); linkSay(true); return;
    }
    if (req.method === 'POST' && url.pathname === '/den-pos') { const b = await body(req); if (b.px) b.list = (b.list || []).map(fromPx); return send(200, { ok: true, drop: denPos(b.list) }); }
    if (req.method === 'GET' && url.pathname === '/mirror') return send(200, { ok: true, mirror: mstate });
    if (req.method === 'GET' && url.pathname === '/mirror/hit') { const c = screen.getCursorScreenPoint(); return send(200, { ok: true, bounds: mirror && !mirror.isDestroyed() ? mirror.getBounds() : null, rects: mirrorRects, catching: mirrorCatching, cursor: c, visible: mirror && mirror.isVisible() }); }
    if (req.method === 'POST' && url.pathname === '/mirror') return send(200, { ok: true, mirror: mirrorSet(await body(req)) });
    if (req.method === 'POST' && url.pathname === '/mirror/come') { const b = await body(req); return send(200, { ok: true, at: await mirrorCome(b.where, b.x, b.y) }); }
    if (req.method === 'POST' && url.pathname === '/convert') { const b = await body(req); const f = b.to === 'screen' ? toScreen : toDip; return send(200, { ok: true, points: (b.points || []).map(f) }); }
    if (req.method === 'GET' && url.pathname === '/hides') return send(200, { ok: true, hides: hides.map(h => h.box) });
    if (req.method === 'GET' && url.pathname === '/unread') return send(200, { ok: true, bootId: BOOT_ID, delivered, link: link(), events: unread });
    if (req.method === 'POST' && url.pathname === '/ack') { const b = await body(req); ack(b.at); return send(200, { ok: true, delivered }); }
    if (req.method === 'POST' && url.pathname === '/do') {
      let cmd = await body(req); if (cmd.px) cmd = fromPx(cmd);
      if (cmd.op === 'propose') {
        const meta = { file: cmd.file, old: cmd.fileOld || cmd.old, new: cmd.new }; delete cmd.file; delete cmd.fileOld;
        meta.raw = JSON.parse(JSON.stringify(cmd)); // kept so a restart can put my version back (Nov 10)
        const id = await doCmd(cmd); proposals.set(id, meta); log({ who: 'odie', op: 'propose', id, file: meta.file || null });
        return send(200, { ok: true, id });
      }
      if (cmd.op === 'watch') { const id = await startWatch(cmd); return send(200, { ok: true, id }); }
      if (cmd.op === 'clear' && typeof cmd.id === 'number') {
        const p = panes[Math.floor(cmd.id / 1000)]; const n = p ? await run(p, { op: 'clear', id: cmd.id % 1000 }) : 0;
        return send(200, { ok: true, id: n });
      }
      const id = await doCmd(cmd);
      if (cmd.op !== 'flash') log({ who: 'odie', op: cmd.op, id });
      return send(200, { ok: true, id });
    }
    if (req.method === 'POST' && url.pathname === '/shot') { const b = await body(req); return send(200, { ok: true, shots: await shot(b.which || 'all', !!b.clean) }); }
    if (req.method === 'GET' && url.pathname === '/front') { const { powerMonitor } = require('electron'); return send(200, { ok: true, app: front.app, title: hides.length ? '(withheld: something is hidden on the glass)' : front.title, since: front.at ? Math.round((Date.now() - front.at) / 1000) : null, idle: powerMonitor.getSystemIdleTime(), on: anchors.size }); }
    if (req.method === 'POST' && url.pathname === '/look') { const l = await lookAt(); log({ who: 'odie', op: 'look', app: l.app, title: l.title }); return send(200, { ok: true, ...l }); }
    if (req.method === 'POST' && url.pathname === '/drop') { const b = await body(req); return send(200, { ok: true, ...(await dropToDen(b.title || 'From the glass', b.which)) }); }
    if (req.method === 'POST' && url.pathname === '/mode') { const b = await body(req); setMode(b.mode); return send(200, { ok: true, mode }); }
    if (req.method === 'POST' && url.pathname === '/quit') { send(200, { ok: true }); return setTimeout(() => app.quit(), 100); }
    send(404, { ok: false, error: 'not here' });
  } catch (err) { send(500, { ok: false, error: String(err && err.message || err) }); }
}).on('error', err => {
  // Another program already has this port: the windows were up with no server behind them, and glass.js stop couldn't reach them.
  // Say so where glass.js start can read it, and quit.
  trail(err.code === 'EADDRINUSE' ? `port ${PORT} is already taken by another program. Set GLASS_PORT to a free port and start again.` : 'server error: ' + err);
  try { fs.writeFileSync(path.join(DATA, 'port-taken.txt'), String(PORT)); } catch {}
  app.exit(1);
}).listen(PORT, '127.0.0.1');

// ---- Display changes (a screen plugged in or out): never let it wipe the glass ----
// BEGIN display-rebuild-guard
let rebuilding = false, rebuildTimer = null;
function writeSceneAtomic(obj) { const tmp = SCENE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj, null, 1)); fs.renameSync(tmp, SCENE); }
function onDisplaysChanged() { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(rebuildPanes, 700); } // plugging in fires several events
async function rebuildPanes() {
  if (!restoredOnce) { build(); return; } // first load still running: nothing to save yet, the first put-back will see the new panes
  if (rebuilding || restoring || !sceneBack) { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(rebuildPanes, 1000); return; }
  rebuilding = true;
  try {
    // 1. Snapshot what is on the glass NOW, before any pane is destroyed. An empty read never replaces the file on disk.
    let items = null;
    try { items = await sceneNow(); } catch (e) { trail('display change: snapshot failed: ' + e); }
    const props = [...proposals].filter(([, m]) => m.raw && !m.kept).map(([gid, m]) => ({ gid, ...m }));
    if (items && items.length) { try { writeSceneAtomic({ saved: new Date().toISOString(), items, proposals: props }); } catch (e) { trail('display change: snapshot write failed: ' + e); } }
    else trail('display change: nothing to snapshot, scene.json stays as the saver last wrote it');
    // 2. Pause the saver (it needs restoredOnce && sceneBack) and forget state tied to the old panes; the snapshot carries it all.
    restoredOnce = false; sceneBack = false; lastScene = '';
    pending = []; hides = []; anchors.clear(); proposals.clear(); restoreKeep.clear(); cardRects.clear();
    trail('display change: rebuilding ' + (items ? items.length : 0) + ' item(s) onto ' + screen.getAllDisplays().length + ' screen(s)');
    // 3. build() destroys the panes and, because restoredOnce is false, runs restoreScene() once every pane has loaded.
    //    restoreScene() reads the snapshot and ends with sceneBack = true, which un-pauses the saver.
    build();
  } catch (e) { trail('display rebuild failed: ' + (e && e.stack || e)); }
  finally { rebuilding = false; }
}
// END display-rebuild-guard

app.whenReady().then(() => {
  build();
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', onDisplaysChanged);
});
app.on('window-all-closed', () => app.quit());
app.on('child-process-gone', (_e, d) => trail(`child gone: ${d.type} ${d.reason}`));
