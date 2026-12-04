'use strict';
// Reception bot server. Node 18+, no dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const L = require('./logic');
const { PRESETS } = require('./presets');
const { buildPrompt } = require('./prompt');

function loadEnvFile() {
  try {
    fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (e) { /* no .env file */ }
}

const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

class Store {
  constructor(dir) {
    this.dir = dir; this.q = Promise.resolve();
    this.cfgFile = path.join(dir, 'config.json'); this.bkFile = path.join(dir, 'bookings.json');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.cfgFile)) fs.writeFileSync(this.cfgFile, JSON.stringify(Store.defaultConfig(), null, 2));
    if (!fs.existsSync(this.bkFile)) fs.writeFileSync(this.bkFile, '[]');
    this.config = JSON.parse(fs.readFileSync(this.cfgFile, 'utf8'));
    this.config.settings = L.normalizeSettings(this.config.settings, L.DEF);
    this.bookings = JSON.parse(fs.readFileSync(this.bkFile, 'utf8'));
  }
  static defaultConfig(key) {
    const p = PRESETS[key || 'clinic'];
    return {
      name: p.name, type: p.type, role: p.role, greeting: p.greeting, chips: p.chips, info: p.info,
      book: p.book, extra: p.extra, color: '#2b4acb',
      settings: L.normalizeSettings(p.defs, L.DEF)
    };
  }
  lock(fn) { const run = this.q.then(() => fn()); this.q = run.catch(() => {}); return run; }
  async atomic(file, obj) {
    const tmp = file + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(obj, null, 2));
    await fs.promises.rename(tmp, file);
  }
  saveConfig() { return this.atomic(this.cfgFile, this.config); }
  saveBookings() { return this.atomic(this.bkFile, this.bookings); }
}

function createApp(env) {
  env = env || process.env;
  const GKEY = env.GEMINI_API_KEY || '';
  const KEY = env.ANTHROPIC_API_KEY, ADMIN = env.ADMIN_PASSWORD || '';
  if (!KEY && !GKEY) throw new Error('ANTHROPIC_API_KEY is required (or GEMINI_API_KEY for the free option)');
  if (ADMIN.length < 8) throw new Error('ADMIN_PASSWORD is required (8 characters or more)');
  const BASE = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
  const MODEL = env.MODEL || (GKEY && !KEY ? 'gemini-2.5-flash' : 'claude-sonnet-5-5');
  const GBASE = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const ORIGINS = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const MAX_DAY = parseInt(env.MAX_CHATS_PER_DAY || '500', 10);
  const CHAT_LIMIT = parseInt(env.CHAT_LIMIT_PER_10MIN || '30', 10);
  const store = new Store(env.DATA_DIR || path.join(__dirname, 'data'));
  const PUB = path.join(__dirname, 'public');
  const hits = new Map(), tokens = new Map();
  let day = { date: '', n: 0 };

  const ipOf = (req) => (env.TRUST_PROXY === '1' ? (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress) : req.socket.remoteAddress) || 'x';
  function allow(key, limit, ms) {
    const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < ms);
    if (arr.length >= limit) { hits.set(key, arr); return false; }
    arr.push(now); hits.set(key, arr); return true;
  }
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 900000)) hits.delete(k); for (const [k, v] of tokens) if (v < now) tokens.delete(k); }, 600000).unref();

  function cors(req, res) {
    const o = req.headers.origin;
    if (o && ORIGINS.includes(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization'); res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS'); }
  }
  function sec(res, admin) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const fa = admin ? "'none'" : (["'self'"].concat(ORIGINS)).join(' ');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors " + fa);
  }
  const json = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b); };
  const readBody = (req, max) => new Promise((ok, no) => {
    let n = 0, big = false; const ch = [];
    req.on('data', (c) => { n += c.length; if (n > max) { big = true; ch.length = 0; } else if (!big) ch.push(c); });
    req.on('end', () => {
      if (big) return no(Object.assign(new Error('big'), { code: 413 }));
      try { ok(ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : {}); } catch (e) { no(Object.assign(new Error('bad json'), { code: 400 })); }
    });
    req.on('error', no);
  });
  const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
  const authed = (req) => { const m = String(req.headers.authorization || '').match(/^Bearer (\w+)$/); const e = m && tokens.get(m[1]); return !!(e && e > Date.now()); };

  async function callClaude(prompt) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 30000);
    try {
      if (GKEY && !KEY) {
        const g = await fetch(GBASE + '/v1beta/models/' + MODEL + ':generateContent', {
          method: 'POST', signal: ctl.signal,
          headers: { 'x-goog-api-key': GKEY, 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 1000, temperature: 0.3 } })
        });
        if (!g.ok) throw new Error('gemini_' + g.status + ' ' + (await g.text()).slice(0, 200));
        const gj = await g.json();
        const parts = gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts;
        return (parts || []).map((x) => x.text || '').join('');
      }
      const r = await fetch(BASE + '/v1/messages', {
        method: 'POST', signal: ctl.signal,
        headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, max_tokens: 700, messages: [{ role: 'user', content: prompt }] })
      });
      if (!r.ok) throw new Error('claude_' + r.status);
      const j = await r.json();
      return (j.content && j.content[0] && j.content[0].text) || '';
    } finally { clearTimeout(t); }
  }
  const parseOut = (t) => { try { const m = String(t).match(/\{[\s\S]*\}/); return JSON.parse(m ? m[0] : t); } catch (e) { return null; } };
  const newId = () => 'b' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const mkRec = (o, extra) => Object.assign({
    id: newId(), ts: Date.now(), name: str(o.name, 80), phone: str(L.latin(o.phone), 30), service: str(o.service, 120),
    date: str(L.latin(o.date), 10), time: L.normT(o.time), notes: str(o.notes, 300)
  }, extra);

  /* ---------- public ---------- */
  async function chat(req, res) {
    if (!allow('chat:' + ipOf(req), CHAT_LIMIT, 600000)) return json(res, 429, { reply: 'الرسايل كتير. استنى شوية وجرب تاني.' });
    const body = await readBody(req, 20000);
    let msgs = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    msgs = msgs.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').map((m) => ({ role: m.role, content: str(m.content, 500) }));
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user' || !msgs[msgs.length - 1].content) return json(res, 400, { error: 'bad_messages' });
    const now0 = L.cairoNow();
    if (day.date !== now0.date) day = { date: now0.date, n: 0 };
    if (day.n >= MAX_DAY) return json(res, 429, { reply: 'الخدمة مشغولة النهاردة. كلمنا على التليفون وهنساعدك.' });
    day.n++;
    const cfg = store.config;
    const transcript = msgs.map((m) => (m.role === 'user' ? 'العميل: ' : 'الموظف: ') + m.content).join('\n');
    const prompt = buildPrompt(cfg, L.engine(cfg.settings, store.bookings, now0), now0, transcript);
    let out;
    try { out = parseOut(await callClaude(prompt)); } catch (e) { console.error('AI ERROR:', e.message); return json(res, 502, { reply: 'معلش حصلت مشكلة. جرب تاني بعد شوية.' }); }
    if (!out || typeof out.reply !== 'string') out = { reply: 'لحظة من فضلك، الفريق هيرد عليك قريب.', action: 'handoff' };
    let act = String(out.action || 'none'), shown = str(out.reply, 800);
    await store.lock(async () => {
      const S = cfg.settings, eng = L.engine(S, store.bookings, L.cairoNow());
      let rec = null;
      if (act === 'book' || act === 'waitlist') {
        const phoneDigits = L.latin(out.phone).replace(/\D/g, '');
        if (!str(out.name, 80) || phoneDigits.length < 8) { shown = 'محتاج اسم حضرتك ورقم الموبايل عشان أسجل الطلب.'; act = 'none'; }
        else {
          const v = eng.validate(out);
          if (v.ok) {
            if (act === 'waitlist') shown = S.auto ? 'تمام، الميعاد متاح فعلاً وحجزته لحضرتك.' : 'تمام، الميعاد متاح فعلاً وسجلت طلب الحجز، والفريق هيأكده معاك.';
            rec = mkRec(out, { kind: 'book', status: S.auto ? 'confirmed' : 'pending' });
          } else if (act === 'waitlist' && v.code === 'full' && S.wait) rec = mkRec(out, { kind: 'book', status: 'waitlist' });
          else { shown = v.msg; act = 'none'; }
        }
      } else if (act === 'handoff') {
        rec = mkRec(out, { kind: 'handoff', status: 'pending' }); rec.reply = shown; rec.name = rec.name || 'محادثة محتاجة متابعة';
      }
      if (rec) { if (store.bookings.length > 20000) store.bookings.shift(); store.bookings.push(rec); await store.saveBookings(); }
    });
    json(res, 200, { reply: shown, action: act });
  }

  /* ---------- admin ---------- */
  const cleanCfg = (c) => ({ name: c.name, type: c.type, role: c.role, greeting: c.greeting, chips: c.chips, info: c.info, book: c.book, extra: c.extra, color: c.color, settings: c.settings });

  async function admin(req, res, url) {
    const p = url.pathname;
    if (p === '/api/admin/login' && req.method === 'POST') {
      if (!allow('login:' + ipOf(req), 10, 900000)) return json(res, 429, { error: 'too_many' });
      const b = await readBody(req, 2000);
      if (!safeEq(b.password || '', ADMIN)) return json(res, 401, { error: 'wrong_password' });
      const tk = crypto.randomBytes(24).toString('hex'); tokens.set(tk, Date.now() + 12 * 3600 * 1000);
      return json(res, 200, { token: tk });
    }
    if (!authed(req)) return json(res, 401, { error: 'unauthorized' });
    if (p === '/api/admin/data' && req.method === 'GET') return json(res, 200, { config: cleanCfg(store.config), bookings: store.bookings.filter((b) => b.status !== 'cancelled'), presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, Object.assign({ label: v.label }, v, { defs: v.defs })])) });
    if (p === '/api/admin/schedule' && req.method === 'GET') {
      const ds = L.isDate(url.searchParams.get('date')) ? url.searchParams.get('date') : L.cairoNow().date;
      return json(res, 200, L.engine(store.config.settings, store.bookings, L.cairoNow()).schedule(ds));
    }
    if (p === '/api/admin/config' && req.method === 'PUT') {
      const b = await readBody(req, 30000);
      return store.lock(async () => {
        const c = store.config;
        if ('name' in b) c.name = str(b.name, 80) || c.name;
        if ('type' in b) c.type = str(b.type, 60) || c.type;
        if ('role' in b) c.role = str(b.role, 60) || c.role;
        if ('greeting' in b) c.greeting = str(b.greeting, 300) || c.greeting;
        if ('chips' in b && Array.isArray(b.chips)) c.chips = b.chips.map((x) => str(x, 60)).filter(Boolean).slice(0, 6);
        ['info', 'extra', 'book'].forEach((k) => { if (k in b) c[k] = String(b[k] || '').replace(/\u0000/g, '').slice(0, k === 'info' ? 3000 : 800); });
        if ('color' in b && /^#[0-9a-fA-F]{6}$/.test(b.color)) c.color = b.color;
        if ('settings' in b) c.settings = L.normalizeSettings(b.settings, c.settings);
        await store.saveConfig(); json(res, 200, { ok: true, config: cleanCfg(c) });
      });
    }
    if (p === '/api/admin/bookings' && req.method === 'POST') {
      const b = await readBody(req, 4000);
      return store.lock(async () => {
        const S = store.config.settings, eng = L.engine(S, store.bookings, L.cairoNow());
        if (!str(b.name, 80) || L.latin(b.phone).replace(/\D/g, '').length < 8) return json(res, 400, { error: 'محتاج الاسم ورقم موبايل صحيح.' });
        const v = eng.validate(b);
        if (!v.ok) return json(res, 409, { error: v.msg, code: v.code });
        const rec = mkRec(b, { kind: 'book', status: 'confirmed', manual: true });
        store.bookings.push(rec); await store.saveBookings(); json(res, 200, { ok: true, booking: rec });
      });
    }
    if (p === '/api/admin/export.csv' && req.method === 'GET') {
      const cell = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
      const rows = [['وقت التسجيل', 'الاسم', 'الموبايل', 'الطلب', 'التاريخ', 'الساعة', 'الحالة', 'النوع', 'ملاحظات']].concat(store.bookings.map((b) => [new Date(b.ts).toISOString(), b.name, b.phone, b.service, b.date, b.time, b.status, b.kind, b.notes || b.reply || '']));
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="bookings.csv"' });
      return res.end('\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n'));
    }
    const m = p.match(/^\/api\/admin\/bookings\/(\w+)\/(confirm|cancel|promote)$/);
    if (m && req.method === 'POST') {
      return store.lock(async () => {
        const rec = store.bookings.find((x) => x.id === m[1]);
        if (!rec) return json(res, 404, { error: 'not_found' });
        const S = store.config.settings;
        if (m[2] === 'confirm') rec.status = 'confirmed';
        else if (m[2] === 'cancel') rec.status = 'cancelled';
        else {
          const eng = L.engine(S, store.bookings, L.cairoNow());
          if (rec.status !== 'waitlist' || eng.slotsFor(rec.date).indexOf(rec.time) < 0 || !eng.slotFree(rec.date, rec.time)) return json(res, 409, { error: 'الميعاد لسه ممتلئ.' });
          rec.status = S.auto ? 'confirmed' : 'pending';
        }
        await store.saveBookings(); json(res, 200, { ok: true, booking: rec });
      });
    }
    json(res, 404, { error: 'not_found' });
  }
  
  /* ---------- static ---------- */
  const FILES = { '/': 'index.html', '/admin': 'admin.html', '/widget.js': 'widget.js' };
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
  function serve(req, res, p) {
    const f = FILES[p]; if (!f) return json(res, 404, { error: 'not_found' });
    fs.readFile(path.join(PUB, f), (err, buf) => {
      if (err) return json(res, 404, { error: 'not_found' });
      sec(res, f === 'admin.html');
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)], 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      cors(req, res);
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/api/public' && req.method === 'GET') {
        const c = store.config; return json(res, 200, { name: c.name, greeting: c.greeting, chips: c.chips, color: c.color });
      }
      if (url.pathname === '/api/chat' && req.method === 'POST') return await chat(req, res);
      if (url.pathname.startsWith('/api/admin/')) return await admin(req, res, url);
      if (url.pathname === '/health') return json(res, 200, { ok: true });
      if (req.method === 'GET') return serve(req, res, url.pathname);
      json(res, 404, { error: 'not_found' });
    } catch (e) {
      if (!res.headersSent) json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.code === 413 ? 'too_big' : (e.code === 400 ? 'bad_json' : 'server_error') });
    }
  });
  return { server, store };
}

module.exports = { createApp };

if (require.main === module) {
  loadEnvFile();
  let app;
  try { app = createApp(process.env); } catch (e) { console.error('\n[!] ' + e.message + '\n    انسخ .env.example إلى .env واملا القيم، أو ضعها كـ Environment Variables.\n'); process.exit(1); }
  const port = parseInt(process.env.PORT || '3000', 10);
  app.server.listen(port, () => console.log('Reception bot running on http://localhost:' + port + '  (admin: /admin)'));
}