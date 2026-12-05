// Reception bot for Cloudflare Workers.
// The Worker serves the static pages from ./public and sends every /api request
// to ONE Durable Object ("Store"), which holds the data and serialises all writes.
import L from './logic.js';
import P from './presets.js';
import PR from './prompt.js';

const { PRESETS } = P;
const { buildPrompt } = PR;

const MAX_BOOKINGS = 3000; // oldest records are dropped beyond this (keeps storage small)

const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n))).map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))); }
async function safeEq(a, b) {
  const x = await sha(a), y = await sha(b); let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
const origins = (env) => String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

function secHeaders(h, admin, env) {
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'no-referrer');
  const fa = admin ? "'none'" : ["'self'"].concat(origins(env)).join(' ');
  h.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors " + fa);
}

/* ------------------------- Worker entry ------------------------- */
const FILES = { '/': 'index.html', '/admin': 'admin.html', '/widget.js': 'widget.js' };
const TYPES = { html: 'text/html; charset=utf-8', js: 'application/javascript; charset=utf-8' };

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    const cors = new Headers();
    const o = req.headers.get('Origin');
    if (o && origins(env).includes(o)) {
      cors.set('Access-Control-Allow-Origin', o); cors.set('Vary', 'Origin');
      cors.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      cors.set('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
    }
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    let res;
    if (p === '/health') res = Response.json({ ok: true });
    else if (p.startsWith('/api/')) res = await env.STORE.get(env.STORE.idFromName('main')).fetch(req);
    else if ((req.method === 'GET' || req.method === 'HEAD') && FILES[p]) {
      const f = FILES[p];
      const a = await env.ASSETS.fetch(new Request(new URL('/' + f, url.origin), { method: 'GET' }));
      const h = new Headers();
      h.set('Content-Type', TYPES[f.split('.').pop()]);
      h.set('Cache-Control', 'no-cache');
      secHeaders(h, f === 'admin.html', env);
      res = new Response(a.status === 200 ? a.body : 'not found', { status: a.status === 200 ? 200 : 404, headers: h });
    } else res = Response.json({ error: 'not_found' }, { status: 404 });

    res = new Response(res.body, res);
    cors.forEach((v, k) => res.headers.set(k, v));
    return res;
  }
};

/* ------------------------- Durable Object ------------------------- */
export class Store {
  constructor(state, env) {
    this.state = state; this.env = env; this.q = Promise.resolve(); this.hits = new Map();
    state.blockConcurrencyWhile(async () => {
      const g = (k) => state.storage.get(k);
      this.config = (await g('config')) || Store.defaultConfig();
      this.config.settings = L.normalizeSettings(this.config.settings, L.DEF);
      this.bookings = (await g('bookings')) || [];
      this.tokens = (await g('tokens')) || {};
      this.day = (await g('day')) || { date: '', n: 0 };
    });
  }
  static defaultConfig(key) {
    const p = PRESETS[key || 'clinic'];
    return {
      name: p.name, type: p.type, role: p.role, greeting: p.greeting, chips: p.chips, info: p.info,
      book: p.book, extra: p.extra, color: '#2b4acb', settings: L.normalizeSettings(p.defs, L.DEF)
    };
  }
  lock(fn) { const run = this.q.then(() => fn()); this.q = run.catch(() => {}); return run; }
  saveConfig() { return this.state.storage.put('config', this.config); }
  saveBookings() { return this.state.storage.put('bookings', this.bookings); }

  allow(key, limit, ms) {
    const now = Date.now(), arr = (this.hits.get(key) || []).filter((t) => now - t < ms);
    if (arr.length >= limit) { this.hits.set(key, arr); return false; }
    arr.push(now); this.hits.set(key, arr);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < 900000)) this.hits.delete(k);
    return true;
  }
  authed(req) {
    const m = String(req.headers.get('Authorization') || '').match(/^Bearer (\w+)$/);
    const e = m && this.tokens[m[1]];
    return !!(e && e > Date.now());
  }
  ip(req) { return req.headers.get('CF-Connecting-IP') || 'x'; }

  async callAI(prompt) {
    const env = this.env, ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 30000);
    const GKEY = env.GEMINI_API_KEY || '', KEY = env.ANTHROPIC_API_KEY || '';
    try {
      if (GKEY && !KEY) {
        const model = env.MODEL || 'gemini-3.5-flash-lite';
        const base = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
        const g = await fetch(base + '/v1beta/models/' + model + ':generateContent', {
          method: 'POST', signal: ctl.signal,
          headers: { 'x-goog-api-key': GKEY, 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 1000, temperature: 0.3 } })
        });
        if (!g.ok) throw new Error('gemini_' + g.status + ' ' + (await g.text()).slice(0, 200));
        const gj = await g.json();
        const parts = gj.candidates && gj.candidates[0] && gj.candidates[0].content && gj.candidates[0].content.parts;
        return (parts || []).map((x) => x.text || '').join('');
      }
      if (!KEY) throw new Error('no_ai_key: set GEMINI_API_KEY (or ANTHROPIC_API_KEY)');
      const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
      const r = await fetch(base + '/v1/messages', {
        method: 'POST', signal: ctl.signal,
        headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: env.MODEL || 'claude-sonnet-5-5', max_tokens: 700, messages: [{ role: 'user', content: prompt }] })
      });
      if (!r.ok) throw new Error('claude_' + r.status);
      const j = await r.json();
      return (j.content && j.content[0] && j.content[0].text) || '';
    } finally { clearTimeout(t); }
  }

  async body(req, max) {
    const t = await req.text();
    if (t.length > max) throw Object.assign(new Error('big'), { code: 413 });
    if (!t) return {};
    try { return JSON.parse(t); } catch (e) { throw Object.assign(new Error('bad json'), { code: 400 }); }
  }
  mkRec(o, extra) {
    return Object.assign({
      id: 'b' + Date.now().toString(36) + hex(3), ts: Date.now(), name: str(o.name, 80), phone: str(L.latin(o.phone), 30),
      service: str(o.service, 120), date: str(L.latin(o.date), 10), time: L.normT(o.time), notes: str(o.notes, 300)
    }, extra);
  }
  cleanCfg(c) { return { name: c.name, type: c.type, role: c.role, greeting: c.greeting, chips: c.chips, info: c.info, book: c.book, extra: c.extra, color: c.color, settings: c.settings }; }
  json(code, obj) { return new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }); }

  async fetch(req) {
    try {
      const url = new URL(req.url), p = url.pathname;
      if (p === '/api/public' && req.method === 'GET') {
        const c = this.config; return this.json(200, { name: c.name, greeting: c.greeting, chips: c.chips, color: c.color });
      }
      if (p === '/api/chat' && req.method === 'POST') return await this.chat(req);
      if (p.startsWith('/api/admin/')) return await this.admin(req, url);
      return this.json(404, { error: 'not_found' });
    } catch (e) {
      const code = e.code === 413 || e.code === 400 ? e.code : 500;
      return this.json(code, { error: e.code === 413 ? 'too_big' : (e.code === 400 ? 'bad_json' : 'server_error') });
    }
  }

  /* ---------- public chat ---------- */
  async chat(req) {
    const env = this.env, j = (c, o) => this.json(c, o);
    const CHAT_LIMIT = parseInt(env.CHAT_LIMIT_PER_10MIN || '30', 10), MAX_DAY = parseInt(env.MAX_CHATS_PER_DAY || '500', 10);
    if (!this.allow('chat:' + this.ip(req), CHAT_LIMIT, 600000)) return j(429, { reply: 'الرسايل كتير. استنى شوية وجرب تاني.' });
    const body = await this.body(req, 20000);
    let msgs = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    msgs = msgs.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').map((m) => ({ role: m.role, content: str(m.content, 500) }));
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user' || !msgs[msgs.length - 1].content) return j(400, { error: 'bad_messages' });
    const now0 = L.cairoNow();
    if (this.day.date !== now0.date) this.day = { date: now0.date, n: 0 };
    if (this.day.n >= MAX_DAY) return j(429, { reply: 'الخدمة مشغولة النهاردة. كلمنا على التليفون وهنساعدك.' });
    this.day.n++; await this.state.storage.put('day', this.day);
    const cfg = this.config;
    const transcript = msgs.map((m) => (m.role === 'user' ? 'العميل: ' : 'الموظف: ') + m.content).join('\n');
    const prompt = buildPrompt(cfg, L.engine(cfg.settings, this.bookings, now0), now0, transcript);
    let out;
    try {
      const txt = await this.callAI(prompt);
      try { const m = String(txt).match(/\{[\s\S]*\}/); out = JSON.parse(m ? m[0] : txt); } catch (e) { out = null; }
    } catch (e) { console.error('AI ERROR:', e.message); return j(502, { reply: 'معلش حصلت مشكلة. جرب تاني بعد شوية.' }); }
    if (!out || typeof out.reply !== 'string') out = { reply: 'لحظة من فضلك، الفريق هيرد عليك قريب.', action: 'handoff' };
    let act = String(out.action || 'none'), shown = str(out.reply, 800);
    await this.lock(async () => {
      const S = cfg.settings, eng = L.engine(S, this.bookings, L.cairoNow());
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
      if (rec) { while (this.bookings.length >= MAX_BOOKINGS) this.bookings.shift(); this.bookings.push(rec); await this.saveBookings(); }
    });
    return j(200, { reply: shown, action: act });
  }

  /* ---------- admin ---------- */
  async admin(req, url) {
    const p = url.pathname, j = (c, o) => this.json(c, o), env = this.env;
    const ADMIN = env.ADMIN_PASSWORD || '';
    if (p === '/api/admin/login' && req.method === 'POST') {
      if (ADMIN.length < 8) return j(500, { error: 'ADMIN_PASSWORD is not set (8+ characters)' });
      if (!this.allow('login:' + this.ip(req), 10, 900000)) return j(429, { error: 'too_many' });
      const b = await this.body(req, 2000);
      if (!(await safeEq(b.password || '', ADMIN))) return j(401, { error: 'wrong_password' });
      const now = Date.now();
      for (const k of Object.keys(this.tokens)) if (this.tokens[k] < now) delete this.tokens[k];
      const tk = hex(24); this.tokens[tk] = now + 12 * 3600 * 1000;
      await this.state.storage.put('tokens', this.tokens);
      return j(200, { token: tk });
    }
    if (!this.authed(req)) return j(401, { error: 'unauthorized' });
    if (p === '/api/admin/data' && req.method === 'GET') return j(200, { config: this.cleanCfg(this.config), bookings: this.bookings.filter((b) => b.status !== 'cancelled'), presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, Object.assign({ label: v.label }, v, { defs: v.defs })])) });
    if (p === '/api/admin/schedule' && req.method === 'GET') {
      const d = url.searchParams.get('date'), ds = L.isDate(d) ? d : L.cairoNow().date;
      return j(200, L.engine(this.config.settings, this.bookings, L.cairoNow()).schedule(ds));
    }
    if (p === '/api/admin/config' && req.method === 'PUT') {
      const b = await this.body(req, 30000);
      return this.lock(async () => {
        const c = this.config;
        if ('name' in b) c.name = str(b.name, 80) || c.name;
        if ('type' in b) c.type = str(b.type, 60) || c.type;
        if ('role' in b) c.role = str(b.role, 60) || c.role;
        if ('greeting' in b) c.greeting = str(b.greeting, 300) || c.greeting;
        if ('chips' in b && Array.isArray(b.chips)) c.chips = b.chips.map((x) => str(x, 60)).filter(Boolean).slice(0, 6);
        ['info', 'extra', 'book'].forEach((k) => { if (k in b) c[k] = String(b[k] || '').replace(/\u0000/g, '').slice(0, k === 'info' ? 3000 : 800); });
        if ('color' in b && /^#[0-9a-fA-F]{6}$/.test(b.color)) c.color = b.color;
        if ('settings' in b) c.settings = L.normalizeSettings(b.settings, c.settings);
        await this.saveConfig(); return j(200, { ok: true, config: this.cleanCfg(c) });
      });
    }
    if (p === '/api/admin/bookings' && req.method === 'POST') {
      const b = await this.body(req, 4000);
      return this.lock(async () => {
        const S = this.config.settings, eng = L.engine(S, this.bookings, L.cairoNow());
        if (!str(b.name, 80) || L.latin(b.phone).replace(/\D/g, '').length < 8) return j(400, { error: 'محتاج الاسم ورقم موبايل صحيح.' });
        const v = eng.validate(b);
        if (!v.ok) return j(409, { error: v.msg, code: v.code });
        const rec = this.mkRec(b, { kind: 'book', status: 'confirmed', manual: true });
        while (this.bookings.length >= MAX_BOOKINGS) this.bookings.shift();
        this.bookings.push(rec); await this.saveBookings(); return j(200, { ok: true, booking: rec });
      });
    }
    if (p === '/api/admin/export.csv' && req.method === 'GET') {
      const cell = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
      const rows = [['وقت التسجيل', 'الاسم', 'الموبايل', 'الطلب', 'التاريخ', 'الساعة', 'الحالة', 'النوع', 'ملاحظات']].concat(this.bookings.map((b) => [new Date(b.ts).toISOString(), b.name, b.phone, b.service, b.date, b.time, b.status, b.kind, b.notes || b.reply || '']));
      return new Response('﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n'), { status: 200, headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="bookings.csv"' } });
    }
    const m = p.match(/^\/api\/admin\/bookings\/(\w+)\/(confirm|cancel|promote)$/);
    if (m && req.method === 'POST') {
      return this.lock(async () => {
        const rec = this.bookings.find((x) => x.id === m[1]);
        if (!rec) return j(404, { error: 'not_found' });
        const S = this.config.settings;
        if (m[2] === 'confirm') rec.status = 'confirmed';
        else if (m[2] === 'cancel') rec.status = 'cancelled';
        else {
          const eng = L.engine(S, this.bookings, L.cairoNow());
          if (rec.status !== 'waitlist' || eng.slotsFor(rec.date).indexOf(rec.time) < 0 || !eng.slotFree(rec.date, rec.time)) return j(409, { error: 'الميعاد لسه ممتلئ.' });
          rec.status = S.auto ? 'confirmed' : 'pending';
        }
        await this.saveBookings(); return j(200, { ok: true, booking: rec });
      });
    }
    return j(404, { error: 'not_found' });
  }
}
