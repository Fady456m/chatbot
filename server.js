'use strict';
// Multi-client reception bot server. Node 18+, no dependencies.
// Owner panel (/owner) manages many clients; each client has its own bot, settings, bookings and panel (/c/<id>/admin).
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
const ID_RE = /^[a-z0-9][a-z0-9-]{2,29}$/;
const MSG_PER_CONV = 15; // hard message cap = conversation cap x 15 (stops abuse that never starts a "new" chat)
const PLANS = {
  basic: { label: 'أساسي', day: 40, month: 500 },
  pro: { label: 'محترف', day: 120, month: 1500 },
  premium: { label: 'مميز', day: 300, month: 4000 },
  custom: { label: 'مخصص', day: 100, month: 1000 }
};

function makeLock() {
  let q = Promise.resolve();
  return (fn) => { const run = q.then(() => fn()); q = run.catch(() => {}); return run; };
}
async function atomic(file, obj) {
  const tmp = file + '.tmp';
  await fs.promises.writeFile(tmp, JSON.stringify(obj, null, 2));
  await fs.promises.rename(tmp, file);
}

/* ---------- per-client data (config + bookings) ---------- */
class Store {
  constructor(dir, initialConfig) {
    this.dir = dir; this.lock = makeLock();
    this.cfgFile = path.join(dir, 'config.json'); this.bkFile = path.join(dir, 'bookings.json');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.cfgFile)) fs.writeFileSync(this.cfgFile, JSON.stringify(initialConfig || Store.defaultConfig(), null, 2));
    if (!fs.existsSync(this.bkFile)) fs.writeFileSync(this.bkFile, '[]');
    this.config = JSON.parse(fs.readFileSync(this.cfgFile, 'utf8'));
    this.config.settings = L.normalizeSettings(this.config.settings, L.DEF);
    this.bookings = JSON.parse(fs.readFileSync(this.bkFile, 'utf8'));
  }
  static defaultConfig(key, name) {
    const p = PRESETS[key] || PRESETS.clinic;
    return {
      name: name || p.name, type: p.type, role: p.role, greeting: p.greeting, chips: p.chips, info: p.info,
      book: p.book, extra: p.extra, color: '#2b4acb', settings: L.normalizeSettings(p.defs, L.DEF)
    };
  }
  saveConfig() { return atomic(this.cfgFile, this.config); }
  saveBookings() { return atomic(this.bkFile, this.bookings); }
}

/* ---------- registry of clients ---------- */
class Registry {
  constructor(dir) {
    this.dir = dir; this.lock = makeLock(); this.file = path.join(dir, 'clients.json');
    fs.mkdirSync(dir, { recursive: true });
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : { paused: false, clients: {} };
    if (!this.data.clients) this.data.clients = {};
  }
  save() { return this.lock(() => atomic(this.file, this.data)); }
}

const hashPw = (pw, salt) => { salt = salt || crypto.randomBytes(16).toString('hex'); return { passSalt: salt, passHash: crypto.scryptSync(String(pw), salt, 32).toString('hex') }; };
const checkPw = (pw, c) => { try { return crypto.timingSafeEqual(crypto.scryptSync(String(pw), c.passSalt, 32), Buffer.from(c.passHash, 'hex')); } catch (e) { return false; } };
const genPassword = () => { const a = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 12; i++) s += a[crypto.randomInt(a.length)]; return s; };
const cleanOrigins = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((s) => String(s).trim().replace(/\/$/, '')).filter((s) => /^https?:\/\/(\*\.)?[a-z0-9.-]+(:\d{1,5})?$/i.test(s)).slice(0, 10);
const intIn = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

function createApp(env) {
  env = env || process.env;
  const GKEY = env.GEMINI_API_KEY || '';
  const KEY = env.ANTHROPIC_API_KEY, OWNER = env.ADMIN_PASSWORD || '';
  if (!KEY && !GKEY) throw new Error('ANTHROPIC_API_KEY is required (or GEMINI_API_KEY for the free option)');
  if (OWNER.length < 8) throw new Error('ADMIN_PASSWORD is required (8 characters or more)');
  const BASE = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
  const MODEL = env.MODEL || (GKEY && !KEY ? 'gemini-2.5-flash' : 'claude-sonnet-5-5');
  const GBASE = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const ORIGINS = cleanOrigins(env.ALLOWED_ORIGINS || '');
  const MAX_DAY = parseInt(env.MAX_CHATS_PER_DAY || '5000', 10);
  const CHAT_LIMIT = parseInt(env.CHAT_LIMIT_PER_10MIN || '30', 10);
  const WA_TOKEN = env.WA_TOKEN || '', WA_PHONE = env.WA_PHONE_ID || '', WA_TEMPLATE = env.WA_TEMPLATE || 'booking_alert', WA_LANG = env.WA_LANG || 'ar';
  const WA_BASE = (env.WA_BASE_URL || 'https://graph.facebook.com/v21.0').replace(/\/$/, '');
  const TG_TOKEN = env.TELEGRAM_BOT_TOKEN || '', TG_BASE = (env.TELEGRAM_BASE_URL || 'https://api.telegram.org').replace(/\/$/, '');
  const DATA = env.DATA_DIR || path.join(__dirname, 'data');
  const reg = new Registry(DATA);
  const CLIENTS_DIR = path.join(DATA, 'clients');
  fs.mkdirSync(CLIENTS_DIR, { recursive: true });
  const stores = new Map();
  const PUB = path.join(__dirname, 'public');
  const hits = new Map(), tokens = new Map();
  let gday = { date: '', n: 0 };

  const ipOf = (req) => (env.TRUST_PROXY === '1' ? (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress) : req.socket.remoteAddress) || 'x';
  function allow(key, limit, ms) {
    const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < ms);
    if (arr.length >= limit) { hits.set(key, arr); return false; }
    arr.push(now); hits.set(key, arr); return true;
  }
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 900000)) hits.delete(k); for (const [k, v] of tokens) if (v.exp < now) tokens.delete(k); }, 600000).unref();

  const getStore = (id) => {
    if (!reg.data.clients[id]) return null;
    let s = stores.get(id);
    if (!s) { s = new Store(path.join(CLIENTS_DIR, id)); stores.set(id, s); }
    return s;
  };
  const statusOf = (c, today) => (!c.active ? 'suspended' : (c.expiresAt && today > c.expiresAt ? 'expired' : 'active'));
  const usageOf = (c, date) => (c.usage && c.usage[date]) || { conv: 0, msg: 0, in: 0, out: 0 };
  function monthOf(c, ym) {
    const t = { conv: 0, msg: 0, in: 0, out: 0 };
    Object.keys(c.usage || {}).forEach((k) => { if (k.slice(0, 7) === ym) { const u = c.usage[k]; t.conv += u.conv || 0; t.msg += u.msg || 0; t.in += u.in || 0; t.out += u.out || 0; } });
    return t;
  }
  const pubClient = (c) => { const o = Object.assign({}, c); delete o.passHash; delete o.passSalt; delete o.usage; return o; };
  const purgeTokens = (id) => { for (const [k, v] of tokens) if (v.role === 'client' && v.id === id) tokens.delete(k); };
  const newToken = (role, id, hours) => { const tk = crypto.randomBytes(24).toString('hex'); tokens.set(tk, { role, id, exp: Date.now() + hours * 3600 * 1000 }); return tk; };
  const authOf = (req) => { const m = String(req.headers.authorization || '').match(/^Bearer (\w+)$/); const t = m && tokens.get(m[1]); return t && t.exp > Date.now() ? t : null; };

  function sec(res, opts) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const fa = opts && opts.ancestors ? ["'self'"].concat(ORIGINS, opts.ancestors).join(' ') : "'none'";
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

  async function callClaude(prompt) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 30000);
    try {
      if (GKEY && !KEY) {
        const g = await fetch(GBASE + '/v1beta/models/' + MODEL + ':generateContent', {
          method: 'POST', signal: ctl.signal,
          headers: { 'x-goog-api-key': GKEY, 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 1000, temperature: 0.3 } })
        });
        if (!g.ok) throw new Error('gemini_' + g.status);
        const gj = await g.json(), parts = gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts, um = gj.usageMetadata || {};
        return { text: (parts || []).map((x) => x.text || '').join(''), in: um.promptTokenCount || 0, out: um.candidatesTokenCount || 0 };
      }
      const r = await fetch(BASE + '/v1/messages', {
        method: 'POST', signal: ctl.signal,
        headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, max_tokens: 700, messages: [{ role: 'user', content: prompt }] })
      });
      if (!r.ok) throw new Error('claude_' + r.status);
      const j = await r.json();
      return { text: (j.content && j.content[0] && j.content[0].text) || '', in: (j.usage && j.usage.input_tokens) || 0, out: (j.usage && j.usage.output_tokens) || 0 };
    } finally { clearTimeout(t); }
  }
  const parseOut = (t) => { try { const m = String(t).match(/\{[\s\S]*\}/); return JSON.parse(m ? m[0] : t); } catch (e) { return null; } };
  const newId = () => 'b' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const mkRec = (o, extra) => Object.assign({
    id: newId(), ts: Date.now(), name: str(o.name, 80), phone: str(L.latin(o.phone), 30), service: str(o.service, 120),
    date: str(L.latin(o.date), 10), time: L.normT(o.time), notes: str(o.notes, 300)
  }, extra);

  /* ---------- reception notifications (WhatsApp Cloud API template + Telegram) ---------- */
  const normWa = (v) => { let d = L.latin(v).replace(/\D/g, ''); if (/^0\d{10}$/.test(d)) d = '20' + d.slice(1); return /^\d{10,15}$/.test(d) ? d : ''; };
  const normTg = (v) => (/^-?\d{5,20}$/.test(String(v || '').trim()) ? String(v).trim() : '');
  async function postJson(url, body, headers) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 10000);
    try {
      const r = await fetch(url, { method: 'POST', signal: ctl.signal, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
    } finally { clearTimeout(t); }
  }
  function alertText(rec, bizName) {
    if (rec.kind === 'handoff') return 'محادثة محتاجة متابعة في ' + bizName + ': ' + str(rec.reply, 200);
    const kind = rec.status === 'waitlist' ? 'طلب انتظار' : (rec.status === 'confirmed' ? 'حجز مؤكد' : 'طلب حجز جديد');
    return kind + ' في ' + bizName + ': ' + [rec.name, rec.phone, rec.service, [rec.date, rec.time].filter(Boolean).join(' '), rec.notes].filter(Boolean).join(' | ');
  }
  async function sendAlert(id, text) {
    const c = reg.data.clients[id], cf = (getStore(id).config.notify) || {}, jobs = [], errs = [];
    if (WA_TOKEN && WA_PHONE && cf.waTo) jobs.push(postJson(WA_BASE + '/' + WA_PHONE + '/messages', { messaging_product: 'whatsapp', to: cf.waTo, type: 'template', template: { name: WA_TEMPLATE, language: { code: WA_LANG }, components: [{ type: 'body', parameters: [{ type: 'text', text: text.replace(/[\r\n\t]+/g, ' | ').slice(0, 900) }] }] } }, { Authorization: 'Bearer ' + WA_TOKEN }).catch((e) => errs.push('واتساب: ' + e.message)));
    if (TG_TOKEN && cf.tgChat) jobs.push(postJson(TG_BASE + '/bot' + TG_TOKEN + '/sendMessage', { chat_id: cf.tgChat, text: text.slice(0, 900) }).catch((e) => errs.push('تيليجرام: ' + e.message)));
    if (!jobs.length) return { sent: 0, errors: ['مفيش قناة إشعار متظبطة'] };
    await Promise.all(jobs);
    c.notifyErr = errs.join(' / '); reg.save().catch(() => {});
    return { sent: jobs.length - errs.length, errors: errs };
  }
  const notifyRec = (id, rec) => sendAlert(id, alertText(rec, getStore(id).config.name)).catch(() => {});

  /* ---------- public chat ---------- */
  const OFF_MSG = 'الخدمة متوقفة مؤقتاً. تقدر تتواصل معانا على التليفون.';
  const BUSY_MSG = 'الخدمة مشغولة دلوقتي. كلمنا على التليفون وهنساعدك.';

  async function chat(req, res, id) {
    const c = reg.data.clients[id];
    if (!c) return json(res, 404, { reply: 'الخدمة دي مش موجودة.' });
    const now0 = L.cairoNow();
    if (reg.data.paused || statusOf(c, now0.date) !== 'active') return json(res, 403, { reply: OFF_MSG, off: true });
    if (!allow('chat:' + id + ':' + ipOf(req), CHAT_LIMIT, 600000)) return json(res, 429, { reply: 'الرسايل كتير. استنى شوية وجرب تاني.' });
    const body = await readBody(req, 20000);
    let msgs = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    msgs = msgs.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').map((m) => ({ role: m.role, content: str(m.content, 500) }));
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user' || !msgs[msgs.length - 1].content) return json(res, 400, { error: 'bad_messages' });

    // limits (checked and reserved synchronously, so concurrent requests cannot slip past)
    if (gday.date !== now0.date) gday = { date: now0.date, n: 0 };
    if (gday.n >= MAX_DAY) return json(res, 429, { reply: BUSY_MSG });
    if (!c.usage) c.usage = {};
    const ym = now0.date.slice(0, 7), u = usageOf(c, now0.date), mo = monthOf(c, ym), isNew = msgs.length === 1;
    if ((isNew && (u.conv >= c.maxChatsPerDay || mo.conv >= c.maxChatsPerMonth)) || u.msg >= c.maxChatsPerDay * MSG_PER_CONV || mo.msg >= c.maxChatsPerMonth * MSG_PER_CONV) return json(res, 429, { reply: BUSY_MSG, limit: true });
    gday.n++;
    if (!c.usage[now0.date]) {
      c.usage[now0.date] = { conv: 0, msg: 0, in: 0, out: 0 };
      Object.keys(c.usage).sort().slice(0, -120).forEach((k) => delete c.usage[k]);
    }
    const us = c.usage[now0.date]; us.msg++; if (isNew) us.conv++; c.lastChatAt = Date.now();

    const store = getStore(id), cfg = store.config;
    const transcript = msgs.map((m) => (m.role === 'user' ? 'العميل: ' : 'الموظف: ') + m.content).join('\n');
    const prompt = buildPrompt(cfg, L.engine(cfg.settings, store.bookings, now0), now0, transcript);
    let out = null, failed = false;
    try { const r = await callClaude(prompt); us.in += r.in; us.out += r.out; out = parseOut(r.text); } catch (e) { failed = true; }
    reg.save().catch(() => {});
    if (failed) return json(res, 502, { reply: 'معلش حصلت مشكلة. جرب تاني بعد شوية.' });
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
      if (rec) { if (store.bookings.length > 20000) store.bookings.shift(); store.bookings.push(rec); await store.saveBookings(); notifyRec(id, rec); }
    });
    json(res, 200, { reply: shown, action: act });
  }

  function publicInfo(res, id) {
    const c = reg.data.clients[id]; if (!c) return json(res, 404, { error: 'not_found' });
    const cfg = getStore(id).config, on = !reg.data.paused && statusOf(c, L.cairoNow().date) === 'active';
    json(res, 200, { name: cfg.name, greeting: cfg.greeting, chips: cfg.chips, color: cfg.color, active: on, notice: on ? '' : OFF_MSG });
  }

  /* ---------- client admin ---------- */
  const cleanCfg = (c) => ({ name: c.name, type: c.type, role: c.role, greeting: c.greeting, chips: c.chips, info: c.info, book: c.book, extra: c.extra, color: c.color, settings: c.settings, notify: c.notify || { waTo: '', tgChat: '' } });
  function csvFor(store) {
    const cell = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    const rows = [['وقت التسجيل', 'الاسم', 'الموبايل', 'الطلب', 'التاريخ', 'الساعة', 'الحالة', 'النوع', 'ملاحظات']].concat(store.bookings.map((b) => [new Date(b.ts).toISOString(), b.name, b.phone, b.service, b.date, b.time, b.status, b.kind, b.notes || b.reply || '']));
    return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n');
  }
  const sendCsv = (res, store, name) => { res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + name + '.csv"' }); res.end(csvFor(store)); };
  function account(id) {
    const c = reg.data.clients[id], now = L.cairoNow(), u = usageOf(c, now.date), mo = monthOf(c, now.date.slice(0, 7));
    return { id, plan: c.plan, planLabel: (PLANS[c.plan] || PLANS.custom).label, status: reg.data.paused ? 'paused' : statusOf(c, now.date), expiresAt: c.expiresAt || '', maxChatsPerDay: c.maxChatsPerDay, maxChatsPerMonth: c.maxChatsPerMonth, today: { conv: u.conv, msg: u.msg }, month: { conv: mo.conv, msg: mo.msg } };
  }

  async function clientLogin(req, res, id) {
    const c = reg.data.clients[id];
    if (!allow('login:' + id + ':' + ipOf(req), 10, 900000)) return json(res, 429, { error: 'too_many' });
    const b = await readBody(req, 2000);
    if (!c || !checkPw(b.password || '', c)) return json(res, 401, { error: 'wrong_password' });
    if (statusOf(c, L.cairoNow().date) !== 'active') return json(res, 403, { error: 'suspended' });
    json(res, 200, { token: newToken('client', id, 12) });
  }

  async function clientAdmin(req, res, url, id, sub) {
    const c = reg.data.clients[id];
    if (!c) return json(res, 404, { error: 'not_found' });
    if (sub === 'login' && req.method === 'POST') return clientLogin(req, res, id);
    const t = authOf(req);
    if (!t || !(t.role === 'owner' || (t.role === 'client' && t.id === id))) return json(res, 401, { error: 'unauthorized' });
    const isOwner = t.role === 'owner';
    if (!isOwner && statusOf(c, L.cairoNow().date) !== 'active') return json(res, 403, { error: 'suspended' });
    const store = getStore(id), p = '/' + sub;
    if (p === '/data' && req.method === 'GET') return json(res, 200, { account: account(id), asOwner: isOwner, notifyAvail: { wa: !!(WA_TOKEN && WA_PHONE), tg: !!TG_TOKEN }, notifyErr: c.notifyErr || '', config: cleanCfg(store.config), bookings: store.bookings.filter((b) => b.status !== 'cancelled'), presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, Object.assign({ label: v.label }, v, { defs: v.defs })])) });
    if (p === '/schedule' && req.method === 'GET') {
      const ds = L.isDate(url.searchParams.get('date')) ? url.searchParams.get('date') : L.cairoNow().date;
      return json(res, 200, L.engine(store.config.settings, store.bookings, L.cairoNow()).schedule(ds));
    }
    if (p === '/config' && req.method === 'PUT') {
      const b = await readBody(req, 30000);
      return store.lock(async () => {
        const cf = store.config;
        if ('name' in b) cf.name = str(b.name, 80) || cf.name;
        if ('type' in b) cf.type = str(b.type, 60) || cf.type;
        if ('role' in b) cf.role = str(b.role, 60) || cf.role;
        if ('greeting' in b) cf.greeting = str(b.greeting, 300) || cf.greeting;
        if ('chips' in b && Array.isArray(b.chips)) cf.chips = b.chips.map((x) => str(x, 60)).filter(Boolean).slice(0, 6);
        ['info', 'extra', 'book'].forEach((k) => { if (k in b) cf[k] = String(b[k] || '').replace(/\u0000/g, '').slice(0, k === 'info' ? 3000 : 800); });
        if ('color' in b && /^#[0-9a-fA-F]{6}$/.test(b.color)) cf.color = b.color;
        if ('settings' in b) cf.settings = L.normalizeSettings(b.settings, cf.settings);
        if (b.notify && typeof b.notify === 'object') cf.notify = { waTo: normWa(b.notify.waTo), tgChat: normTg(b.notify.tgChat) };
        await store.saveConfig(); json(res, 200, { ok: true, config: cleanCfg(cf) });
      });
    }
    if (p === '/notify-test' && req.method === 'POST') {
      const r = await sendAlert(id, 'رسالة تجربة من ' + store.config.name + ': الإشعارات شغالة.');
      return json(res, r.sent ? 200 : 502, r);
    }
    if (p === '/password' && req.method === 'POST') {
      if (isOwner) return json(res, 403, { error: 'استخدم إعادة تعيين كلمة السر من لوحة المالك.' });
      const b = await readBody(req, 2000);
      if (!checkPw(b.old || '', c)) return json(res, 401, { error: 'كلمة السر الحالية غلط.' });
      if (String(b.password || '').length < 8) return json(res, 400, { error: 'كلمة السر الجديدة لازم ٨ حروف على الأقل.' });
      Object.assign(c, hashPw(b.password)); purgeTokens(id); await reg.save();
      return json(res, 200, { ok: true, token: newToken('client', id, 12) });
    }
    if (p === '/bookings' && req.method === 'POST') {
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
    if (p === '/export.csv' && req.method === 'GET') return sendCsv(res, store, 'bookings-' + id);
    const m = p.match(/^\/bookings\/(\w+)\/(confirm|cancel|promote)$/);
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

  /* ---------- owner ---------- */
  function applyCaps(c, b, planChanged) {
    const pl = PLANS[c.plan] || PLANS.custom;
    if ('maxChatsPerDay' in b) c.maxChatsPerDay = intIn(b.maxChatsPerDay, 1, 100000, c.maxChatsPerDay || pl.day);
    else if (planChanged) c.maxChatsPerDay = pl.day;
    if ('maxChatsPerMonth' in b) c.maxChatsPerMonth = intIn(b.maxChatsPerMonth, 1, 1000000, c.maxChatsPerMonth || pl.month);
    else if (planChanged) c.maxChatsPerMonth = pl.month;
  }
  function applyFields(c, b) {
    if ('name' in b) c.name = str(b.name, 80) || c.name;
    if ('active' in b) c.active = !!b.active;
    if ('expiresAt' in b) c.expiresAt = L.isDate(String(b.expiresAt)) ? String(b.expiresAt) : '';
    if ('origins' in b) c.origins = cleanOrigins(b.origins);
    if ('notes' in b) c.notes = str(b.notes, 500);
    if ('contact' in b) c.contact = str(b.contact, 120);
    if ('price' in b) c.price = intIn(b.price, 0, 10000000, 0);
  }
  function overviewRow(c, now) {
    const st = getStore(c.id), u = usageOf(c, now.date), mo = monthOf(c, now.date.slice(0, 7));
    const live = st.bookings.filter((b) => b.status !== 'cancelled');
    return Object.assign(pubClient(c), {
      planLabel: (PLANS[c.plan] || PLANS.custom).label, status: statusOf(c, now.date), businessName: st.config.name,
      today: { conv: u.conv, msg: u.msg }, month: { conv: mo.conv, msg: mo.msg, in: mo.in, out: mo.out },
      counts: { total: live.length, pending: live.filter((b) => b.kind === 'book' && b.status === 'pending').length, waitlist: live.filter((b) => b.status === 'waitlist').length, handoff: live.filter((b) => b.kind === 'handoff' && b.status === 'pending').length }
    });
  }

  async function owner(req, res, url) {
    const p = url.pathname.replace(/^\/api\/owner/, '');
    if (p === '/login' && req.method === 'POST') {
      if (!allow('olog:' + ipOf(req), 10, 900000)) return json(res, 429, { error: 'too_many' });
      const b = await readBody(req, 2000);
      if (!safeEq(b.password || '', OWNER)) return json(res, 401, { error: 'wrong_password' });
      return json(res, 200, { token: newToken('owner', '', 12) });
    }
    const t = authOf(req);
    if (!t || t.role !== 'owner') return json(res, 401, { error: 'unauthorized' });
    const now = L.cairoNow();

    if (p === '/overview' && req.method === 'GET') {
      const rows = Object.values(reg.data.clients).map((c) => overviewRow(c, now)).sort((a, b) => b.createdAt - a.createdAt);
      const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
      return json(res, 200, {
        paused: !!reg.data.paused, today: now.date, clients: rows,
        totals: { clients: rows.length, active: rows.filter((r) => r.status === 'active').length, convToday: sum((r) => r.today.conv), convMonth: sum((r) => r.month.conv), tokensIn: sum((r) => r.month.in), tokensOut: sum((r) => r.month.out), monthlyRevenue: sum((r) => (r.status === 'active' ? r.price || 0 : 0)), pending: sum((r) => r.counts.pending), handoff: sum((r) => r.counts.handoff) },
        presets: Object.entries(PRESETS).map(([k, v]) => ({ key: k, label: v.label })), plans: Object.entries(PLANS).map(([k, v]) => Object.assign({ key: k }, v))
      });
    }
    if (p === '/pause' && req.method === 'POST') { const b = await readBody(req, 500); reg.data.paused = !!b.paused; await reg.save(); return json(res, 200, { ok: true, paused: reg.data.paused }); }
    if (p === '/backup' && req.method === 'GET') {
      const all = { exportedAt: new Date().toISOString(), paused: !!reg.data.paused, clients: {} };
      Object.keys(reg.data.clients).forEach((id) => { const st = getStore(id); all.clients[id] = { account: pubClient(reg.data.clients[id]), usage: reg.data.clients[id].usage || {}, config: st.config, bookings: st.bookings }; });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="backup-' + now.date + '.json"' });
      return res.end(JSON.stringify(all, null, 2));
    }
    if (p === '/clients' && req.method === 'POST') {
      const b = await readBody(req, 4000);
      let id = String(b.id || '').toLowerCase().trim();
      if (!id) id = 'c' + crypto.randomBytes(4).toString('hex');
      if (!ID_RE.test(id)) return json(res, 400, { error: 'المعرّف لازم حروف إنجليزي صغيرة وأرقام وشرطة، من ٣ لـ ٣٠ حرف.' });
      if (reg.data.clients[id]) return json(res, 409, { error: 'المعرّف ده مستخدم.' });
      const name = str(b.name, 80) || 'عميل جديد';
      let cfg;
      if (b.cloneFrom && reg.data.clients[b.cloneFrom]) { cfg = JSON.parse(JSON.stringify(getStore(b.cloneFrom).config)); cfg.name = name; } else cfg = Store.defaultConfig(PRESETS[b.preset] ? b.preset : 'clinic', name);
      const plan = PLANS[b.plan] ? b.plan : 'pro';
      let pw = String(b.password || ''); if (pw.length < 8) pw = genPassword();
      const c = Object.assign({ id, name, active: true, plan, expiresAt: '', origins: [], notes: '', contact: '', price: 0, createdAt: Date.now(), lastChatAt: 0, usage: {} }, hashPw(pw));
      applyCaps(c, b, true); applyFields(c, Object.assign({}, b, { name }));
      await store_create(id, cfg);
      reg.data.clients[id] = c; await reg.save();
      return json(res, 201, { ok: true, client: overviewRow(c, now), password: pw });
    }
    const m = p.match(/^\/clients\/([a-z0-9-]+)(\/(password|export\.csv))?$/);
    if (m) {
      const id = m[1], c = reg.data.clients[id], sub = m[3];
      if (!c) return json(res, 404, { error: 'not_found' });
      if (!sub && req.method === 'GET') { const rows = []; for (let i = 29; i >= 0; i--) { const d = L.addDays(now.date, -i); rows.push(Object.assign({ date: d }, usageOf(c, d))); } return json(res, 200, { client: overviewRow(c, now), usage: rows }); }
      if (!sub && req.method === 'PUT') {
        const b = await readBody(req, 4000);
        const before = c.plan;
        if ('plan' in b && PLANS[b.plan]) c.plan = b.plan;
        applyCaps(c, b, c.plan !== before); applyFields(c, b);
        if (!c.active) purgeTokens(id);
        await reg.save(); return json(res, 200, { ok: true, client: overviewRow(c, now) });
      }
      if (!sub && req.method === 'DELETE') {
        if (url.searchParams.get('confirm') !== id) return json(res, 400, { error: 'اكتب معرّف العميل للتأكيد.' });
        const trash = path.join(DATA, '_deleted'); fs.mkdirSync(trash, { recursive: true });
        stores.delete(id); delete reg.data.clients[id]; purgeTokens(id);
        try { await fs.promises.rename(path.join(CLIENTS_DIR, id), path.join(trash, id + '-' + Date.now())); } catch (e) { /* nothing to move */ }
        await reg.save(); return json(res, 200, { ok: true });
      }
      if (sub === 'password' && req.method === 'POST') {
        const b = await readBody(req, 1000);
        let pw = String(b.password || ''); if (pw.length < 8) pw = genPassword();
        Object.assign(c, hashPw(pw)); purgeTokens(id); await reg.save();
        return json(res, 200, { ok: true, password: pw });
      }
      if (sub === 'export.csv' && req.method === 'GET') return sendCsv(res, getStore(id), 'bookings-' + id);
    }
    json(res, 404, { error: 'not_found' });
  }
  async function store_create(id, cfg) { stores.set(id, new Store(path.join(CLIENTS_DIR, id), cfg)); }

  /* ---------- static ---------- */
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
  function serve(res, file, opts) {
    fs.readFile(path.join(PUB, file), (err, buf) => {
      if (err) return json(res, 404, { error: 'not_found' });
      sec(res, opts);
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x'), p = url.pathname;
      if (p === '/health') return json(res, 200, { ok: true });
      let m;
      if ((m = p.match(/^\/api\/c\/([a-z0-9-]+)\/(public|chat)$/))) {
        if (m[2] === 'public' && req.method === 'GET') return publicInfo(res, m[1]);
        if (m[2] === 'chat' && req.method === 'POST') return await chat(req, res, m[1]);
      }
      if ((m = p.match(/^\/api\/c\/([a-z0-9-]+)\/admin\/(.+)$/))) return await clientAdmin(req, res, url, m[1], m[2]);
      if (p.startsWith('/api/owner/')) return await owner(req, res, url);
      if (req.method === 'GET') {
        if (p === '/') { res.writeHead(302, { Location: '/owner' }); return res.end(); }
        if (p === '/owner') return serve(res, 'owner.html');
        if (p === '/widget.js') return serve(res, 'widget.js');
        if ((m = p.match(/^\/c\/([a-z0-9-]+)\/admin$/))) return serve(res, 'admin.html');
        if ((m = p.match(/^\/c\/([a-z0-9-]+)\/?$/))) { const c = reg.data.clients[m[1]]; return serve(res, 'index.html', { ancestors: c ? (c.origins || []) : [] }); }
      }
      json(res, 404, { error: 'not_found' });
    } catch (e) {
      if (!res.headersSent) json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.code === 413 ? 'too_big' : (e.code === 400 ? 'bad_json' : 'server_error') });
    }
  });
  return { server, registry: reg };
}

module.exports = { createApp };

if (require.main === module) {
  loadEnvFile();
  let app;
  try { app = createApp(process.env); } catch (e) { console.error('\n[!] ' + e.message + '\n    انسخ .env.example إلى .env واملا القيم، أو ضعها كـ Environment Variables.\n'); process.exit(1); }
  const port = parseInt(process.env.PORT || '3000', 10);
  app.server.listen(port, () => console.log('Reception bot running on http://localhost:' + port + '  (owner panel: /owner)'));
}
