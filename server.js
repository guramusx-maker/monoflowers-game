// Monoflowers — „ყვავილების დუქანი": თამაში + საჩუქრის კოდების სერვერი (დამოკიდებულებების გარეშე)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.CODE_SECRET || ADMIN_PASSWORD || 'dev-secret';
const DAY_SECONDS = +process.env.DAY_SECONDS || 90;           // თამაშის ერთი დღის ხანგრძლივობა
const MIN_FACTOR = 0.9;            // რეალური დროის მინიმუმი, რომ კოდი გაიცეს
const PRIZES = [{ days: 3, pct: 5 }, { days: 5, pct: 10 }, { days: 7, pct: 15 }];
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'codes.json');
let db = { runs: {}, codes: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { /* ახალი ბაზა */ }
db.runs = db.runs || {}; db.codes = db.codes || {};
function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}

function sign(body) {
  const h = crypto.createHmac('sha256', SECRET).update(body).digest();
  return ALPHA[h[0] % 32] + ALPHA[h[1] % 32];
}
function newCode(pct) {
  for (;;) {
    let r = '';
    const b = crypto.randomBytes(5);
    for (const x of b) r += ALPHA[x % 32];
    const body = `MONO${pct}-${r}`, code = body + sign(body);
    if (!db.codes[code]) return code;
  }
}
function norm(c) {
  return String(c || '').toUpperCase().replace(/\s+/g, '')
    .replace(/^M0N0|^MON0|^M0NO/, 'MONO').replace(/^MONO(5|10|15)(?!-)/, 'MONO$1-').slice(0, 40);
}

// მარტივი შეზღუდვა IP-ზე
const hits = new Map();
function limited(ip, key, max, windowMs) {
  const k = key + ':' + ip, now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  return arr.length > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, a] of hits) if (!a.some(t => now - t < 3600e3)) hits.delete(k);
  let changed = false;
  for (const [id, r] of Object.entries(db.runs)) if (now - r.start > 48 * 3600e3) { delete db.runs[id]; changed = true; }
  if (changed) save();
}, 600e3).unref();

const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};
function readBody(req) {
  return new Promise((ok, bad) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 10000) { bad(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { bad(e); } });
    req.on('error', bad);
  });
}
function isAdmin(req) {
  if (!ADMIN_PASSWORD) return false;
  const got = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''));
  const want = Buffer.from(ADMIN_PASSWORD);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
const ipOf = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const pub = c => ({ code: c.code, pct: c.pct, issuedAt: c.issuedAt, redeemedAt: c.redeemedAt || null, note: c.note || '' });

const STATIC = {
  '/': 'index.html', '/index.html': 'index.html',
  '/admin': 'admin.html', '/admin/': 'admin.html', '/admin.html': 'admin.html'
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname, ip = ipOf(req);

  if (req.method === 'GET' && STATIC[p]) {
    const file = path.join(__dirname, 'public', STATIC[p]);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    return fs.createReadStream(file).pipe(res);
  }
  if (p === '/health') return send(res, 200, { ok: true });

  // თამაშის დაწყება
  if (req.method === 'POST' && p === '/api/run') {
    if (limited(ip, 'run', 40, 3600e3)) return send(res, 429, { error: 'too_many' });
    const id = crypto.randomBytes(12).toString('hex');
    db.runs[id] = { start: Date.now(), ip, pct: 0, code: null };
    save();
    return send(res, 200, { runId: id });
  }
  // საჩუქრის მიღება
  if (req.method === 'POST' && p === '/api/claim') {
    if (limited(ip, 'claim', 30, 3600e3)) return send(res, 429, { error: 'too_many' });
    const b = await readBody(req);
    const run = db.runs[String(b.runId || '')];
    const days = Math.floor(Number(b.days) || 0);
    if (!run) return send(res, 400, { error: 'no_run' });
    const tier = PRIZES.filter(t => t.days <= days).pop();
    if (!tier) return send(res, 400, { error: 'no_prize' });
    if (Date.now() - run.start < days * DAY_SECONDS * 1000 * MIN_FACTOR) return send(res, 400, { error: 'too_fast' });
    if (run.pct >= tier.pct && run.code) return send(res, 200, { code: run.code, pct: run.pct });
    const code = newCode(tier.pct);
    db.codes[code] = { code, pct: tier.pct, issuedAt: new Date().toISOString(), redeemedAt: null, note: '', ip, runId: String(b.runId) };
    run.pct = tier.pct; run.code = code;
    save();
    return send(res, 200, { code, pct: tier.pct });
  }

  // ადმინი
  if (p.startsWith('/api/admin/')) {
    if (!ADMIN_PASSWORD) return send(res, 503, { error: 'no_password_set' });
    if (limited(ip, 'admin', 300, 600e3)) return send(res, 429, { error: 'too_many' });
    if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET' && p === '/api/admin/codes') {
      const list = Object.values(db.codes).sort((a, b) => (b.issuedAt > a.issuedAt ? 1 : -1)).map(pub);
      return send(res, 200, { codes: list });
    }
    const b = req.method === 'POST' ? await readBody(req) : {};
    const code = norm(b.code), c = db.codes[code];
    if (req.method === 'POST' && p === '/api/admin/check') {
      if (!c) return send(res, 200, { code, status: 'unknown' });
      return send(res, 200, { ...pub(c), status: c.redeemedAt ? 'redeemed' : 'issued' });
    }
    if (req.method === 'POST' && p === '/api/admin/redeem') {
      if (!c) return send(res, 404, { error: 'unknown' });
      if (c.redeemedAt) return send(res, 409, { ...pub(c), status: 'redeemed' });
      c.redeemedAt = new Date().toISOString(); c.note = String(b.note || '').slice(0, 200);
      save();
      return send(res, 200, { ...pub(c), status: 'redeemed' });
    }
    if (req.method === 'POST' && p === '/api/admin/unredeem') {
      if (!c) return send(res, 404, { error: 'unknown' });
      c.redeemedAt = null; c.note = '';
      save();
      return send(res, 200, { ...pub(c), status: 'issued' });
    }
  }
  send(res, 404, { error: 'not_found' });
}

http.createServer((req, res) => {
  handle(req, res).catch(e => { console.error(e); if (!res.headersSent) send(res, 400, { error: 'bad_request' }); });
}).listen(PORT, () => console.log(`Monoflowers game on :${PORT}, data in ${DATA_DIR}${ADMIN_PASSWORD ? '' : ' (ADMIN_PASSWORD not set — admin disabled)'}`));
