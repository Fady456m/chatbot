// Multi-client reception bot for Cloudflare Workers (Durable Objects).
// The Worker serves the static pages from ./public and sends every /api request to ONE Durable Object ("Store"),
// which holds every client's data and serialises all writes. Owner panel: /owner. Client panel: /c/<id>/admin.
import L from './logic.js';
import P from './presets.js';
import PR from './prompt.js';

const { PRESETS } = P;
const { buildPrompt } = PR;

const MAX_BOOKINGS = 3000;   // per client; oldest are dropped beyond this
const MAX_CLIENTS = 150;     // keeps the owner overview comfortably small
const USAGE_DAYS = 62;       // daily usage history kept per client
const MSG_PER_CONV = 15;     // hard message cap = conversation cap x 15
const ID_RE = /^[a-z0-9][a-z0-9-]{2,29}$/;
const PLANS = {
  basic: { label: 'أساسي', day: 40, month: 500 },
  pro: { label: 'محترف', day: 120, month: 1500 },
  premium: { label: 'مميز', day: 300, month: 4000 },
  custom: { label: 'مخصص', day: 100, month: 1000 }
};

const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n))).map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))); }
async function safeEq(a, b) {
  const x = await sha(a), y = await sha(b); let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
async function hashPw(pw, salt) {
  salt = salt || hex(16);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pw)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, key, 256);
  return { passSalt: salt, passHash: Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, '0')).join('') };
}
const checkPw = async (pw, c) => safeEq((await hashPw(pw, c.passSalt)).passHash, c.passHash);
const genPassword = () => {
  const a = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = '';
  while (s.length < 12) for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < 224 && s.length < 12) s += a[b % 56];
  return s;
};
const cleanOrigins = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((s) => String(s).trim().replace(/\/$/, '')).filter((s) => /^https?:\/\/(\*\.)?[a-z0-9.-]+(:\d{1,5})?$/i.test(s)).slice(0, 10);
const intIn = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const origins = (env) => cleanOrigins(env.ALLOWED_ORIGINS || '');

function secHeaders(h, ancestors, env) {
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'no-referrer');
  const fa = ancestors ? ["'self'"].concat(origins(env), ancestors).join(' ') : "'none'";
  h.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors " + fa);
}

/* ------------------------- Worker entry ------------------------- */
const TYPES = { html: 'text/html; charset=utf-8', js: 'application/javascript; charset=utf-8' };
const hubOf = (env) => env.STORE.get(env.STORE.idFromName('main'));

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    const cors = new Headers();
    const o = req.headers.get('Origin');
    if (o && origins(env).includes(o)) {
      cors.set('Access-Control-Allow-Origin', o); cors.set('Vary', 'Origin');
      cors.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      cors.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    }
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    let res, m;
    const page = async (file, ancestors) => {
      const a = await env.ASSETS.fetch(new Request(new URL('/' + file, url.origin), { method: 'GET' }));
      const h = new Headers();
      h.set('Content-Type', TYPES[file.split('.').pop()]); h.set('Cache-Control', 'no-cache');
      secHeaders(h, ancestors, env);
      return new Response(a.status === 200 ? a.body : 'not found', { status: a.status === 200 ? 200 : 404, headers: h });
    };
    const info = async (id) => (await hubOf(env).fetch(new Request('https://do/internal/client/' + id))).json();
    if (p === '/health') res = Response.json({ ok: true });
    else if (p.startsWith('/api/')) res = await hubOf(env).fetch(req);
    else if (req.method === 'GET' || req.method === 'HEAD') {
      if (p === '/') {
        const i = await info('main');   // old single-client links keep working
        res = new Response(null, { status: 302, headers: { Location: i.exists ? '/c/main' + url.search : '/owner' } });
      } else if (p === '/admin') res = new Response(null, { status: 302, headers: { Location: '/c/main/admin' } });
      else if (p === '/owner') res = await page('owner.html', null);
      else if (p === '/widget.js') res = await page('widget.js', null);
      else if ((m = p.match(/^\/c\/([a-z0-9-]+)\/admin$/))) res = await page('admin.html', null);
      else if ((m = p.match(/^\/c\/([a-z0-9-]+)\/?$/))) res = await page('index.html', (await info(m[1])).origins || []);
      else res = Response.json({ error: 'not_found' }, { status: 404 });
    } else res = Response.json({ error: 'not_found' }, { status: 404 });

    res = new Response(res.body, res);
    cors.forEach((v, k) => res.headers.set(k, v));
    return res;
  }
};

/* ------------------------- Durable Object ------------------------- */
const OFF_MSG = 'الخدمة متوقفة مؤقتاً. تقدر تتواصل معانا على التليفون.';
const BUSY_MSG = 'الخدمة مشغولة دلوقتي. كلمنا على التليفون وهنساعدك.';

export class Store {
  constructor(state, env) {
    this.state = state; this.env = env; this.hits = new Map(); this.locks = {}; this._cfg = {}; this._bk = {};
    this.tokens = {}; this.clients = {}; this.meta = { paused: false }; this.gday = { date: '', n: 0 };
    state.blockConcurrencyWhile(async () => {
      const s = state.storage;
      this.meta = (await s.get('meta')) || this.meta;
      this.tokens = (await s.get('tokens')) || {};
      this.gday = (await s.get('gday')) || this.gday;
      for (const [k, v] of await s.list({ prefix: 'cl:' })) this.clients[k.slice(3)] = v;
      // one-time migration of the old single-client data into client "main"
      const legacy = await s.get('config');
      if (legacy && !this.clients.main && !(await s.get('migrated'))) {
        const pw = String(env.ADMIN_PASSWORD || '');
        const c = Object.assign({ id: 'main', name: legacy.name || 'main', active: true, plan: 'pro', expiresAt: '', origins: origins(env), notes: 'اتنقل من النسخة القديمة', contact: '', price: 0, createdAt: Date.now(), lastChatAt: 0, usage: {}, maxChatsPerDay: PLANS.pro.day, maxChatsPerMonth: PLANS.pro.month }, await hashPw(pw.length >= 8 ? pw : genPassword()));
        this.clients.main = c;
        await s.put('cfg:main', legacy); await s.put('bk:main', (await s.get('bookings')) || []); await s.put('cl:main', c);
        await s.put('migrated', true);   // the old keys stay in place so you can roll back to the old Worker
      }
    });
  }
  static defaultConfig(key, name) {
    const p = PRESETS[key] || PRESETS.clinic;
    return { name: name || p.name, type: p.type, role: p.role, greeting: p.greeting, chips: p.chips, info: p.info, book: p.book, extra: p.extra, color: '#2b4acb', settings: L.normalizeSettings(p.defs, L.DEF) };
  }

  /* ----- helpers ----- */
  lock(id, fn) { const run = (this.locks[id] || Promise.resolve()).then(() => fn()); this.locks[id] = run.catch(() => {}); return run; }
  cfg(id) {
    return (this._cfg[id] = this._cfg[id] || this.state.storage.get('cfg:' + id).then((c) => { c = c || Store.defaultConfig(); c.settings = L.normalizeSettings(c.settings, L.DEF); return c; }));
  }
  bk(id) { return (this._bk[id] = this._bk[id] || this.state.storage.get('bk:' + id).then((b) => b || [])); }
  async saveCfg(id) { await this.state.storage.put('cfg:' + id, await this.cfg(id)); }
  async saveBk(id) {
    const b = await this.bk(id), live = b.filter((x) => x.status !== 'cancelled'), c = this.clients[id];
    c.counts = { total: live.length, pending: live.filter((x) => x.kind === 'book' && x.status === 'pending').length, waitlist: live.filter((x) => x.status === 'waitlist').length, handoff: live.filter((x) => x.kind === 'handoff' && x.status === 'pending').length };
    await this.state.storage.put({ ['bk:' + id]: b, ['cl:' + id]: c });
  }
  saveClient(id) { return this.state.storage.put('cl:' + id, this.clients[id]); }
  saveTokens() { return this.state.storage.put('tokens', this.tokens); }
  allow(key, limit, ms) {
    const now = Date.now(), arr = (this.hits.get(key) || []).filter((t) => now - t < ms);
    if (arr.length >= limit) { this.hits.set(key, arr); return false; }
    arr.push(now); this.hits.set(key, arr);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < 900000)) this.hits.delete(k);
    return true;
  }
  ip(req) { return req.headers.get('CF-Connecting-IP') || 'x'; }
  json(code, obj) { return new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }); }
  async body(req, max) {
    const t = await req.text();
    if (t.length > max) throw Object.assign(new Error('big'), { code: 413 });
    if (!t) return {};
    try { return JSON.parse(t); } catch (e) { throw Object.assign(new Error('bad json'), { code: 400 }); }
  }
  mkRec(o, extra) {
    return Object.assign({ id: 'b' + Date.now().toString(36) + hex(3), ts: Date.now(), name: str(o.name, 80), phone: str(L.latin(o.phone), 30), service: str(o.service, 120), date: str(L.latin(o.date), 10), time: L.normT(o.time), notes: str(o.notes, 300) }, extra);
  }
  cleanCfg(c) { return { name: c.name, type: c.type, role: c.role, greeting: c.greeting, chips: c.chips, info: c.info, book: c.book, extra: c.extra, color: c.color, settings: c.settings, notify: c.notify || { waTo: '', tgChat: '' } }; }
  statusOf(c, today) { return !c.active ? 'suspended' : (c.expiresAt && today > c.expiresAt ? 'expired' : 'active'); }
  usageOf(c, date) { return (c.usage && c.usage[date]) || { conv: 0, msg: 0, in: 0, out: 0 }; }
  monthOf(c, ym) {
    const t = { conv: 0, msg: 0, in: 0, out: 0 };
    Object.keys(c.usage || {}).forEach((k) => { if (k.slice(0, 7) === ym) { const u = c.usage[k]; t.conv += u.conv || 0; t.msg += u.msg || 0; t.in += u.in || 0; t.out += u.out || 0; } });
    return t;
  }
  pubClient(c) { const o = Object.assign({}, c); delete o.passHash; delete o.passSalt; delete o.usage; return o; }
  async purgeTokens(id) { for (const k of Object.keys(this.tokens)) if (this.tokens[k].role === 'client' && this.tokens[k].id === id) delete this.tokens[k]; await this.saveTokens(); }
  async newToken(role, id, hours) {
    const now = Date.now(); for (const k of Object.keys(this.tokens)) if (this.tokens[k].exp < now) delete this.tokens[k];
    const tk = hex(24); this.tokens[tk] = { role, id, exp: now + hours * 3600 * 1000 }; await this.saveTokens(); return tk;
  }
  authOf(req) {
    const m = String(req.headers.get('Authorization') || '').match(/^Bearer (\w+)$/); const t = m && this.tokens[m[1]];
    return t && t.exp > Date.now() ? t : null;
  }
  account(id) {
    const c = this.clients[id], now = L.cairoNow(), u = this.usageOf(c, now.date), mo = this.monthOf(c, now.date.slice(0, 7));
    return { id, plan: c.plan, planLabel: (PLANS[c.plan] || PLANS.custom).label, status: this.meta.paused ? 'paused' : this.statusOf(c, now.date), expiresAt: c.expiresAt || '', maxChatsPerDay: c.maxChatsPerDay, maxChatsPerMonth: c.maxChatsPerMonth, today: { conv: u.conv, msg: u.msg }, month: { conv: mo.conv, msg: mo.msg } };
  }

  /* ----- AI ----- */
  async callAI(prompt) {
    const env = this.env, ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 30000);
    const GKEY = env.GEMINI_API_KEY || '', KEY = env.ANTHROPIC_API_KEY || '';
    try {
      if (GKEY && !KEY) {
        const model = env.MODEL || 'gemini-3.5-flash-lite';
        const base = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
        const g = await fetch(base + '/v1beta/models/' + model + ':generateContent', {
          method: 'POST', signal: ctl.signal, headers: { 'x-goog-api-key': GKEY, 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 1000, temperature: 0.3 } })
        });
        if (!g.ok) throw new Error('gemini_' + g.status + ' ' + (await g.text()).slice(0, 200));
        const gj = await g.json(), parts = gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts, um = gj.usageMetadata || {};
        return { text: (parts || []).map((x) => x.text || '').join(''), in: um.promptTokenCount || 0, out: um.candidatesTokenCount || 0 };
      }
      if (!KEY) throw new Error('no_ai_key: set GEMINI_API_KEY (or ANTHROPIC_API_KEY)');
      const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
      const r = await fetch(base + '/v1/messages', {
        method: 'POST', signal: ctl.signal, headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: env.MODEL || 'claude-sonnet-5-5', max_tokens: 700, messages: [{ role: 'user', content: prompt }] })
      });
      if (!r.ok) throw new Error('claude_' + r.status);
      const j = await r.json();
      return { text: (j.content && j.content[0] && j.content[0].text) || '', in: (j.usage && j.usage.input_tokens) || 0, out: (j.usage && j.usage.output_tokens) || 0 };
    } finally { clearTimeout(t); }
  }

  /* ----- reception notifications (WhatsApp Cloud API template + Telegram) ----- */
  async postJson(url, body, headers) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 10000);
    try {
      const r = await fetch(url, { method: 'POST', signal: ctl.signal, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
    } finally { clearTimeout(t); }
  }
  alertText(rec, biz) {
    if (rec.kind === 'handoff') return 'محادثة محتاجة متابعة في ' + biz + ': ' + str(rec.reply, 200);
    const kind = rec.status === 'waitlist' ? 'طلب انتظار' : (rec.status === 'confirmed' ? 'حجز مؤكد' : 'طلب حجز جديد');
    return kind + ' في ' + biz + ': ' + [rec.name, rec.phone, rec.service, [rec.date, rec.time].filter(Boolean).join(' '), rec.notes].filter(Boolean).join(' | ');
  }
  async sendAlert(id, text) {
    const env = this.env, c = this.clients[id], cf = (await this.cfg(id)).notify || {}, jobs = [], errs = [];
    const WA_TOKEN = env.WA_TOKEN || '', WA_PHONE = env.WA_PHONE_ID || '', TG = env.TELEGRAM_BOT_TOKEN || '';
    const WA_BASE = (env.WA_BASE_URL || 'https://graph.facebook.com/v21.0').replace(/\/$/, ''), TG_BASE = (env.TELEGRAM_BASE_URL || 'https://api.telegram.org').replace(/\/$/, '');
    if (WA_TOKEN && WA_PHONE && cf.waTo) jobs.push(this.postJson(WA_BASE + '/' + WA_PHONE + '/messages', { messaging_product: 'whatsapp', to: cf.waTo, type: 'template', template: { name: env.WA_TEMPLATE || 'booking_alert', language: { code: env.WA_LANG || 'ar' }, components: [{ type: 'body', parameters: [{ type: 'text', text: text.replace(/[\r\n\t]+/g, ' | ').slice(0, 900) }] }] } }, { Authorization: 'Bearer ' + WA_TOKEN }).catch((e) => errs.push('واتساب: ' + e.message)));
    if (TG && cf.tgChat) jobs.push(this.postJson(TG_BASE + '/bot' + TG + '/sendMessage', { chat_id: cf.tgChat, text: text.slice(0, 900) }).catch((e) => errs.push('تيليجرام: ' + e.message)));
    if (!jobs.length) return { sent: 0, errors: ['مفيش قناة إشعار متظبطة'] };
    await Promise.all(jobs);
    c.notifyErr = errs.join(' / '); await this.saveClient(id);
    return { sent: jobs.length - errs.length, errors: errs };
  }
  notifyRec(id, rec, name) { const p = this.sendAlert(id, this.alertText(rec, name)).catch(() => {}); this.state.waitUntil && this.state.waitUntil(p); return p; }

  /* ----- routing ----- */
  async fetch(req) {
    try {
      const url = new URL(req.url), p = url.pathname;
      let m;
      if ((m = p.match(/^\/internal\/client\/([a-z0-9-]+)$/))) { const c = this.clients[m[1]]; return this.json(200, { exists: !!c, origins: c ? (c.origins || []) : [] }); }
      if ((m = p.match(/^\/api\/c\/([a-z0-9-]+)\/(public|chat)$/))) {
        if (m[2] === 'public' && req.method === 'GET') return await this.publicInfo(m[1]);
        if (m[2] === 'chat' && req.method === 'POST') return await this.chat(req, m[1]);
      }
      if ((m = p.match(/^\/api\/c\/([a-z0-9-]+)\/admin\/(.+)$/))) return await this.clientAdmin(req, url, m[1], m[2]);
      if (p.startsWith('/api/owner/')) return await this.owner(req, url);
      // old single-client API paths -> client "main"
      if (p === '/api/public' && req.method === 'GET') return await this.publicInfo('main');
      if (p === '/api/chat' && req.method === 'POST') return await this.chat(req, 'main');
      if ((m = p.match(/^\/api\/admin\/(.+)$/))) return await this.clientAdmin(req, url, 'main', m[1]);
      return this.json(404, { error: 'not_found' });
    } catch (e) {
      const code = e.code === 413 || e.code === 400 ? e.code : 500;
      if (code === 500) console.error('ERROR:', e && e.stack || e);
      return this.json(code, { error: e.code === 413 ? 'too_big' : (e.code === 400 ? 'bad_json' : 'server_error') });
    }
  }

  /* ---------- public ---------- */
  async publicInfo(id) {
    const c = this.clients[id]; if (!c) return this.json(404, { error: 'not_found' });
    const cf = await this.cfg(id), on = !this.meta.paused && this.statusOf(c, L.cairoNow().date) === 'active';
    return this.json(200, { name: cf.name, greeting: cf.greeting, chips: cf.chips, color: cf.color, active: on, notice: on ? '' : OFF_MSG });
  }

  async chat(req, id) {
    const env = this.env, j = (c, o) => this.json(c, o), c = this.clients[id];
    if (!c) return j(404, { reply: 'الخدمة دي مش موجودة.' });
    const now0 = L.cairoNow();
    if (this.meta.paused || this.statusOf(c, now0.date) !== 'active') return j(403, { reply: OFF_MSG, off: true });
    const CHAT_LIMIT = parseInt(env.CHAT_LIMIT_PER_10MIN || '30', 10), MAX_DAY = parseInt(env.MAX_CHATS_PER_DAY || '5000', 10);
    if (!this.allow('chat:' + id + ':' + this.ip(req), CHAT_LIMIT, 600000)) return j(429, { reply: 'الرسايل كتير. استنى شوية وجرب تاني.' });
    const body = await this.body(req, 20000);
    let msgs = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    msgs = msgs.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').map((m) => ({ role: m.role, content: str(m.content, 500) }));
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user' || !msgs[msgs.length - 1].content) return j(400, { error: 'bad_messages' });

    // limits are checked and reserved synchronously (no await in between), so concurrent requests cannot slip past
    if (this.gday.date !== now0.date) this.gday = { date: now0.date, n: 0 };
    if (this.gday.n >= MAX_DAY) return j(429, { reply: BUSY_MSG });
    if (!c.usage) c.usage = {};
    const ym = now0.date.slice(0, 7), u = this.usageOf(c, now0.date), mo = this.monthOf(c, ym), isNew = msgs.length === 1;
    if ((isNew && (u.conv >= c.maxChatsPerDay || mo.conv >= c.maxChatsPerMonth)) || u.msg >= c.maxChatsPerDay * MSG_PER_CONV || mo.msg >= c.maxChatsPerMonth * MSG_PER_CONV) return j(429, { reply: BUSY_MSG, limit: true });
    this.gday.n++;
    if (!c.usage[now0.date]) {
      c.usage[now0.date] = { conv: 0, msg: 0, in: 0, out: 0 };
      Object.keys(c.usage).sort().slice(0, -USAGE_DAYS).forEach((k) => delete c.usage[k]);
    }
    const us = c.usage[now0.date]; us.msg++; if (isNew) us.conv++; c.lastChatAt = Date.now();

    const cfg = await this.cfg(id), bookings = await this.bk(id);
    const transcript = msgs.map((m) => (m.role === 'user' ? 'العميل: ' : 'الموظف: ') + m.content).join('\n');
    const prompt = buildPrompt(cfg, L.engine(cfg.settings, bookings, now0), now0, transcript);
    let out = null, failed = false;
    try {
      const r = await this.callAI(prompt); us.in += r.in; us.out += r.out;
      try { const m = String(r.text).match(/\{[\s\S]*\}/); out = JSON.parse(m ? m[0] : r.text); } catch (e) { out = null; }
    } catch (e) { console.error('AI ERROR:', e.message); failed = true; }
    await this.state.storage.put({ ['cl:' + id]: c, gday: this.gday });
    if (failed) return j(502, { reply: 'معلش حصلت مشكلة. جرب تاني بعد شوية.' });
    if (!out || typeof out.reply !== 'string') out = { reply: 'لحظة من فضلك، الفريق هيرد عليك قريب.', action: 'handoff' };
    let act = String(out.action || 'none'), shown = str(out.reply, 800);
    await this.lock(id, async () => {
      const S = cfg.settings, eng = L.engine(S, bookings, L.cairoNow());
      let rec = null;
      if (act === 'book' || act === 'waitlist') {
        const phoneDigits = L.latin(out.phone).replace(/\D/g, '');
        if (!str(out.name, 80) || phoneDigits.length < 8) { shown = 'محتاج اسم حضرتك ورقم الموبايل عشان أسجل الطلب.'; act = 'none'; }
        else {
          const v = eng.validate(out);
          if (v.ok) {
            if (act === 'waitlist') shown = S.auto ? 'تمام، الميعاد متاح فعلاً وحجزته لحضرتك.' : 'تمام، الميعاد متاح فعلاً وسجلت طلب الحجز، والفريق هيأكده معاك.';
            rec = this.mkRec(out, { kind: 'book', status: S.auto ? 'confirmed' : 'pending' });
          } else if (act === 'waitlist' && v.code === 'full' && S.wait) rec = this.mkRec(out, { kind: 'book', status: 'waitlist' });
          else { shown = v.msg; act = 'none'; }
        }
      } else if (act === 'handoff') {
        rec = this.mkRec(out, { kind: 'handoff', status: 'pending' }); rec.reply = shown; rec.name = rec.name || 'محادثة محتاجة متابعة';
      }
      if (rec) { while (bookings.length >= MAX_BOOKINGS) bookings.shift(); bookings.push(rec); await this.saveBk(id); this.notifyRec(id, rec, cfg.name); }
    });
    return j(200, { reply: shown, action: act });
  }

  /* ---------- client admin ---------- */
  csv(bookings) {
    const cell = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    const rows = [['وقت التسجيل', 'الاسم', 'الموبايل', 'الطلب', 'التاريخ', 'الساعة', 'الحالة', 'النوع', 'ملاحظات']].concat(bookings.map((b) => [new Date(b.ts).toISOString(), b.name, b.phone, b.service, b.date, b.time, b.status, b.kind, b.notes || b.reply || '']));
    return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n');
  }
  csvResponse(bookings, name) { return new Response(this.csv(bookings), { status: 200, headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + name + '.csv"' } }); }
  normWa(v) { let d = L.latin(v).replace(/\D/g, ''); if (/^0\d{10}$/.test(d)) d = '20' + d.slice(1); return /^\d{10,15}$/.test(d) ? d : ''; }
  normTg(v) { return /^-?\d{5,20}$/.test(String(v || '').trim()) ? String(v).trim() : ''; }

  async clientAdmin(req, url, id, sub) {
    const j = (c, o) => this.json(c, o), c = this.clients[id];
    if (!c) return j(404, { error: 'not_found' });
    if (sub === 'login' && req.method === 'POST') {
      if (!this.allow('login:' + id + ':' + this.ip(req), 10, 900000)) return j(429, { error: 'too_many' });
      const b = await this.body(req, 2000);
      if (!(await checkPw(b.password || '', c))) return j(401, { error: 'wrong_password' });
      if (this.statusOf(c, L.cairoNow().date) !== 'active') return j(403, { error: 'suspended' });
      return j(200, { token: await this.newToken('client', id, 12) });
    }
    const t = this.authOf(req);
    if (!t || !(t.role === 'owner' || (t.role === 'client' && t.id === id))) return j(401, { error: 'unauthorized' });
    const isOwner = t.role === 'owner';
    if (!isOwner && this.statusOf(c, L.cairoNow().date) !== 'active') return j(403, { error: 'suspended' });
    const env = this.env, p = '/' + sub, cfg = await this.cfg(id), bookings = await this.bk(id);
    if (p === '/data' && req.method === 'GET') return j(200, { account: this.account(id), asOwner: isOwner, notifyAvail: { wa: !!(env.WA_TOKEN && env.WA_PHONE_ID), tg: !!env.TELEGRAM_BOT_TOKEN }, notifyErr: c.notifyErr || '', config: this.cleanCfg(cfg), bookings: bookings.filter((b) => b.status !== 'cancelled'), presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, Object.assign({ label: v.label }, v, { defs: v.defs })])) });
    if (p === '/schedule' && req.method === 'GET') {
      const d = url.searchParams.get('date'), ds = L.isDate(d) ? d : L.cairoNow().date;
      return j(200, L.engine(cfg.settings, bookings, L.cairoNow()).schedule(ds));
    }
    if (p === '/config' && req.method === 'PUT') {
      const b = await this.body(req, 30000);
      return this.lock(id, async () => {
        if ('name' in b) cfg.name = str(b.name, 80) || cfg.name;
        if ('type' in b) cfg.type = str(b.type, 60) || cfg.type;
        if ('role' in b) cfg.role = str(b.role, 60) || cfg.role;
        if ('greeting' in b) cfg.greeting = str(b.greeting, 300) || cfg.greeting;
        if ('chips' in b && Array.isArray(b.chips)) cfg.chips = b.chips.map((x) => str(x, 60)).filter(Boolean).slice(0, 6);
        ['info', 'extra', 'book'].forEach((k) => { if (k in b) cfg[k] = String(b[k] || '').replace(/\u0000/g, '').slice(0, k === 'info' ? 3000 : 800); });
        if ('color' in b && /^#[0-9a-fA-F]{6}$/.test(b.color)) cfg.color = b.color;
        if ('settings' in b) cfg.settings = L.normalizeSettings(b.settings, cfg.settings);
        if (b.notify && typeof b.notify === 'object') cfg.notify = { waTo: this.normWa(b.notify.waTo), tgChat: this.normTg(b.notify.tgChat) };
        await this.saveCfg(id); return j(200, { ok: true, config: this.cleanCfg(cfg) });
      });
    }
    if (p === '/notify-test' && req.method === 'POST') {
      const r = await this.sendAlert(id, 'رسالة تجربة من ' + cfg.name + ': الإشعارات شغالة.');
      return j(r.sent ? 200 : 502, r);
    }
    if (p === '/password' && req.method === 'POST') {
      if (isOwner) return j(403, { error: 'استخدم إعادة تعيين كلمة السر من لوحة المالك.' });
      const b = await this.body(req, 2000);
      if (!(await checkPw(b.old || '', c))) return j(401, { error: 'كلمة السر الحالية غلط.' });
      if (String(b.password || '').length < 8) return j(400, { error: 'كلمة السر الجديدة لازم ٨ حروف على الأقل.' });
      Object.assign(c, await hashPw(b.password)); await this.saveClient(id); await this.purgeTokens(id);
      return j(200, { ok: true, token: await this.newToken('client', id, 12) });
    }
    if (p === '/bookings' && req.method === 'POST') {
      const b = await this.body(req, 4000);
      return this.lock(id, async () => {
        const S = cfg.settings, eng = L.engine(S, bookings, L.cairoNow());
        if (!str(b.name, 80) || L.latin(b.phone).replace(/\D/g, '').length < 8) return j(400, { error: 'محتاج الاسم ورقم موبايل صحيح.' });
        const v = eng.validate(b);
        if (!v.ok) return j(409, { error: v.msg, code: v.code });
        const rec = this.mkRec(b, { kind: 'book', status: 'confirmed', manual: true });
        while (bookings.length >= MAX_BOOKINGS) bookings.shift();
        bookings.push(rec); await this.saveBk(id); return j(200, { ok: true, booking: rec });
      });
    }
    if (p === '/export.csv' && req.method === 'GET') return this.csvResponse(bookings, 'bookings-' + id);
    const m = p.match(/^\/bookings\/(\w+)\/(confirm|cancel|promote)$/);
    if (m && req.method === 'POST') {
      return this.lock(id, async () => {
        const rec = bookings.find((x) => x.id === m[1]);
        if (!rec) return j(404, { error: 'not_found' });
        const S = cfg.settings;
        if (m[2] === 'confirm') rec.status = 'confirmed';
        else if (m[2] === 'cancel') rec.status = 'cancelled';
        else {
          const eng = L.engine(S, bookings, L.cairoNow());
          if (rec.status !== 'waitlist' || eng.slotsFor(rec.date).indexOf(rec.time) < 0 || !eng.slotFree(rec.date, rec.time)) return j(409, { error: 'الميعاد لسه ممتلئ.' });
          rec.status = S.auto ? 'confirmed' : 'pending';
        }
        await this.saveBk(id); return j(200, { ok: true, booking: rec });
      });
    }
    return j(404, { error: 'not_found' });
  }

  /* ---------- owner ---------- */
  applyCaps(c, b, planChanged) {
    const pl = PLANS[c.plan] || PLANS.custom;
    if ('maxChatsPerDay' in b) c.maxChatsPerDay = intIn(b.maxChatsPerDay, 1, 100000, c.maxChatsPerDay || pl.day); else if (planChanged) c.maxChatsPerDay = pl.day;
    if ('maxChatsPerMonth' in b) c.maxChatsPerMonth = intIn(b.maxChatsPerMonth, 1, 1000000, c.maxChatsPerMonth || pl.month); else if (planChanged) c.maxChatsPerMonth = pl.month;
  }
  applyFields(c, b) {
    if ('name' in b) c.name = str(b.name, 80) || c.name;
    if ('active' in b) c.active = !!b.active;
    if ('expiresAt' in b) c.expiresAt = L.isDate(String(b.expiresAt)) ? String(b.expiresAt) : '';
    if ('origins' in b) c.origins = cleanOrigins(b.origins);
    if ('notes' in b) c.notes = str(b.notes, 500);
    if ('contact' in b) c.contact = str(b.contact, 120);
    if ('price' in b) c.price = intIn(b.price, 0, 10000000, 0);
  }
  async overviewRow(c, now) {
    if (!c.counts) { await this.bk(c.id); await this.saveBk(c.id); }
    const u = this.usageOf(c, now.date), mo = this.monthOf(c, now.date.slice(0, 7)), cf = await this.cfg(c.id);
    return Object.assign(this.pubClient(c), { planLabel: (PLANS[c.plan] || PLANS.custom).label, status: this.statusOf(c, now.date), businessName: cf.name, today: { conv: u.conv, msg: u.msg }, month: { conv: mo.conv, msg: mo.msg, in: mo.in, out: mo.out }, counts: c.counts });
  }

  async owner(req, url) {
    const j = (c, o) => this.json(c, o), env = this.env, p = url.pathname.replace(/^\/api\/owner/, '');
    if (p === '/login' && req.method === 'POST') {
      const OWNER = env.ADMIN_PASSWORD || '';
      if (OWNER.length < 8) return j(500, { error: 'ADMIN_PASSWORD is not set (8+ characters)' });
      if (!this.allow('olog:' + this.ip(req), 10, 900000)) return j(429, { error: 'too_many' });
      const b = await this.body(req, 2000);
      if (!(await safeEq(b.password || '', OWNER))) return j(401, { error: 'wrong_password' });
      return j(200, { token: await this.newToken('owner', '', 12) });
    }
    const t = this.authOf(req);
    if (!t || t.role !== 'owner') return j(401, { error: 'unauthorized' });
    const now = L.cairoNow();

    if (p === '/overview' && req.method === 'GET') {
      const rows = []; for (const c of Object.values(this.clients)) rows.push(await this.overviewRow(c, now));
      rows.sort((a, b) => b.createdAt - a.createdAt);
      const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
      return j(200, {
        paused: !!this.meta.paused, today: now.date, clients: rows,
        totals: { clients: rows.length, active: rows.filter((r) => r.status === 'active').length, convToday: sum((r) => r.today.conv), convMonth: sum((r) => r.month.conv), tokensIn: sum((r) => r.month.in), tokensOut: sum((r) => r.month.out), monthlyRevenue: sum((r) => (r.status === 'active' ? r.price || 0 : 0)), pending: sum((r) => r.counts.pending), handoff: sum((r) => r.counts.handoff) },
        presets: Object.entries(PRESETS).map(([k, v]) => ({ key: k, label: v.label })), plans: Object.entries(PLANS).map(([k, v]) => Object.assign({ key: k }, v))
      });
    }
    if (p === '/pause' && req.method === 'POST') { const b = await this.body(req, 500); this.meta.paused = !!b.paused; await this.state.storage.put('meta', this.meta); return j(200, { ok: true, paused: this.meta.paused }); }
    if (p === '/backup' && req.method === 'GET') {
      const ids = Object.keys(this.clients), enc = new TextEncoder(), self = this; let i = 0;
      const stream = new ReadableStream({
        async pull(ctl) {
          if (i === 0) ctl.enqueue(enc.encode('{"exportedAt":' + JSON.stringify(new Date().toISOString()) + ',"paused":' + !!self.meta.paused + ',"clients":{'));
          if (i < ids.length) {
            const id = ids[i], c = self.clients[id];
            ctl.enqueue(enc.encode((i ? ',' : '') + JSON.stringify(id) + ':' + JSON.stringify({ account: self.pubClient(c), usage: c.usage || {}, config: await self.cfg(id), bookings: await self.bk(id) })));
            i++;
          } else { ctl.enqueue(enc.encode('}}')); ctl.close(); }
        }
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="backup-' + now.date + '.json"' } });
    }
    if (p === '/clients' && req.method === 'POST') {
      const b = await this.body(req, 4000);
      let id = String(b.id || '').toLowerCase().trim();
      if (!id) id = 'c' + hex(4);
      if (!ID_RE.test(id)) return j(400, { error: 'المعرّف لازم حروف إنجليزي صغيرة وأرقام وشرطة، من ٣ لـ ٣٠ حرف.' });
      if (this.clients[id]) return j(409, { error: 'المعرّف ده مستخدم.' });
      if (Object.keys(this.clients).length >= MAX_CLIENTS) return j(409, { error: 'وصلت للحد الأقصى للعملاء (' + MAX_CLIENTS + ').' });
      const name = str(b.name, 80) || 'عميل جديد';
      let cfg;
      if (b.cloneFrom && this.clients[b.cloneFrom]) { cfg = JSON.parse(JSON.stringify(await this.cfg(b.cloneFrom))); cfg.name = name; } else cfg = Store.defaultConfig(PRESETS[b.preset] ? b.preset : 'clinic', name);
      const plan = PLANS[b.plan] ? b.plan : 'pro';
      let pw = String(b.password || ''); if (pw.length < 8) pw = genPassword();
      const c = Object.assign({ id, name, active: true, plan, expiresAt: '', origins: [], notes: '', contact: '', price: 0, createdAt: Date.now(), lastChatAt: 0, usage: {} }, await hashPw(pw));
      this.applyCaps(c, b, true); this.applyFields(c, Object.assign({}, b, { name }));
      c.counts = { total: 0, pending: 0, waitlist: 0, handoff: 0 };
      this._cfg[id] = Promise.resolve(cfg); this._bk[id] = Promise.resolve([]); this.clients[id] = c;
      await this.state.storage.put({ ['cfg:' + id]: cfg, ['bk:' + id]: [], ['cl:' + id]: c });
      return j(201, { ok: true, client: await this.overviewRow(c, now), password: pw });
    }
    const m = p.match(/^\/clients\/([a-z0-9-]+)(\/(password|export\.csv))?$/);
    if (m) {
      const id = m[1], c = this.clients[id], sub = m[3];
      if (!c) return j(404, { error: 'not_found' });
      if (!sub && req.method === 'GET') { const rows = []; for (let i = 29; i >= 0; i--) { const d = L.addDays(now.date, -i); rows.push(Object.assign({ date: d }, this.usageOf(c, d))); } return j(200, { client: await this.overviewRow(c, now), usage: rows }); }
      if (!sub && req.method === 'PUT') {
        const b = await this.body(req, 4000), before = c.plan;
        if ('plan' in b && PLANS[b.plan]) c.plan = b.plan;
        this.applyCaps(c, b, c.plan !== before); this.applyFields(c, b);
        await this.saveClient(id); if (!c.active) await this.purgeTokens(id);
        return j(200, { ok: true, client: await this.overviewRow(c, now) });
      }
      if (!sub && req.method === 'DELETE') {
        if (url.searchParams.get('confirm') !== id) return j(400, { error: 'اكتب معرّف العميل للتأكيد.' });
        delete this.clients[id]; delete this._cfg[id]; delete this._bk[id];
        await this.state.storage.delete(['cl:' + id, 'cfg:' + id, 'bk:' + id]); await this.purgeTokens(id);
        return j(200, { ok: true, archived: false });
      }
      if (sub === 'password' && req.method === 'POST') {
        const b = await this.body(req, 1000);
        let pw = String(b.password || ''); if (pw.length < 8) pw = genPassword();
        Object.assign(c, await hashPw(pw)); await this.saveClient(id); await this.purgeTokens(id);
        return j(200, { ok: true, password: pw });
      }
      if (sub === 'export.csv' && req.method === 'GET') return this.csvResponse(await this.bk(id), 'bookings-' + id);
    }
    return j(404, { error: 'not_found' });
  }
}
