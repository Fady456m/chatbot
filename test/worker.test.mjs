// يختبر worker.js (نسخة Cloudflare) في Node بتخزين Durable Object مزيف وClaude مزيف.  التشغيل: node test/worker.test.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, { Store } from '../worker.js';
import L from '../logic.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓ ' + n); };

const queue = []; const seen = []; let aiFail = false; const notes = [];
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c));
  req.on('end', () => {
    if (req.url.startsWith('/v1/messages')) {
      seen.push(JSON.parse(b || '{}'));
      if (aiFail) { res.writeHead(500); return res.end('{}'); }
      const next = queue.shift() || { reply: 'تمام', action: 'none' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(next) }], usage: { input_tokens: 100, output_tokens: 20 } }));
    }
    notes.push({ url: req.url, body: JSON.parse(b || '{}') }); res.writeHead(200); res.end('{}');
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockUrl = 'http://127.0.0.1:' + mock.address().port;

function fakeStorage(init) {
  const m = new Map(Object.entries(init || {}));
  return {
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(k, v) { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, structuredClone(b)); else m.set(k, structuredClone(v)); },
    async delete(k) { for (const x of [].concat(k)) m.delete(x); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])); },
    raw: m
  };
}
function makeEnv(extra, init) {
  const storage = fakeStorage(init); const pending = [];
  const state = { storage, blockConcurrencyWhile: (f) => { pending.push(f()); return pending[pending.length - 1]; }, waitUntil: () => {} };
  const env = Object.assign({ ADMIN_PASSWORD: 'ownerpass99', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: mockUrl, CHAT_LIMIT_PER_10MIN: '1000' }, extra || {});
  const obj = new Store(state, env);
  env.STORE = { idFromName: (n) => n, get: () => ({ fetch: (r) => obj.fetch(r) }) };
  env.ASSETS = { fetch: async (r) => { const f = path.join(root, 'public', new URL(r.url).pathname); return fs.existsSync(f) ? new Response(fs.readFileSync(f)) : new Response('', { status: 404 }); } };
  return { env, storage, ready: Promise.all(pending), obj };
}
const B = 'https://x.test';
const call = (env) => async (p, o) => { const r = await worker.fetch(new Request(B + p, o), env); return r; };
const JH = { 'Content-Type': 'application/json' };
const mk = async (extra, init) => {
  const e = makeEnv(extra, init); await e.ready; const f = call(e.env);
  const ot = (await (await f('/api/owner/login', { method: 'POST', headers: JH, body: JSON.stringify({ password: 'ownerpass99' }) })).json()).token;
  const O = (p, o) => { o = o || {}; o.headers = Object.assign({ Authorization: 'Bearer ' + ot }, JH, o.headers || {}); if (o.body && typeof o.body !== 'string') o.body = JSON.stringify(o.body); return f(p, o); };
  return Object.assign(e, { f, ot, O });
};
const nextDow = (n, minAhead) => { const t = L.cairoNow().date; for (let i = minAhead; i < minAhead + 14; i++) { const d = L.addDays(t, i); if (L.dow(d) === n) return d; } };
const sat = nextDow(6, 3);
const bk = (x) => Object.assign({ reply: 'تمام، سجلت الطلب.', action: 'book', name: 'منى', phone: '01011111111', service: 'كشف', date: sat, time: '14:00' }, x);

console.log('الصفحات والمسارات');
let W = await mk();
let r = await W.f('/health'); assert.equal(r.status, 200);
r = await W.f('/', { redirect: 'manual' }); assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/owner'); ok('الجذر بيودّي للمالك لو مفيش عميل main');
r = await W.f('/owner'); assert.equal(r.status, 200); assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/); assert.match(await r.text(), /لوحة المالك/); ok('صفحة المالك ومحمية من الـ iframe');
r = await W.f('/server.js'); assert.equal(r.status, 404); ok('ملفات السيرفر مش متاحة');
r = await W.f('/api/owner/overview'); assert.equal(r.status, 401); ok('لوحة المالك محتاجة تسجيل دخول');

console.log('عملاء وعزل');
const mkc = (id, extra) => W.O('/api/owner/clients', { method: 'POST', body: Object.assign({ id, name: 'عيادة ' + id, preset: 'clinic', plan: 'pro', password: 'clientpass1' }, extra || {}) });
r = await mkc('main'); assert.equal(r.status, 201);
r = await mkc('rest-one', { name: 'مطعم الشرفة', preset: 'restaurant', plan: 'basic', price: 700, origins: 'https://shop.example.com, javascript:x' }); const cr = await r.json(); assert.equal(r.status, 201); assert.equal(cr.client.maxChatsPerMonth, 500); assert.deepEqual(cr.client.origins, ['https://shop.example.com']); assert.equal(cr.client.passHash, undefined); ok('إنشاء عميل بباقة ودومين صالح بس');
assert.equal((await mkc('main')).status, 409); assert.equal((await mkc('Bad Id')).status, 400); ok('معرّف مكرر أو غلط مرفوض');
r = await W.f('/', { redirect: 'manual' }); assert.equal(r.headers.get('location'), '/c/main'); r = await W.f('/admin', { redirect: 'manual' }); assert.equal(r.headers.get('location'), '/c/main/admin'); ok('الروابط القديمة (/ و/admin) بتروح لعميل main');
r = await W.f('/c/rest-one'); assert.match(r.headers.get('content-security-policy'), /https:\/\/shop\.example\.com/); r = await W.f('/c/main/admin'); assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/); ok('CSP لكل عميل');
const say = (id, content, hist) => W.f('/api/c/' + id + '/chat', { method: 'POST', headers: JH, body: JSON.stringify({ messages: (hist || []).concat([{ role: 'user', content }]) }) });
queue.push({ reply: 'أهلاً', action: 'none' }); r = await say('rest-one', 'مرحبا'); assert.equal((await r.json()).reply, 'أهلاً'); assert.match(seen.at(-1).messages[0].content, /مطعم الشرفة/); ok('شات كل عميل ببياناته');
queue.push(bk({ name: 'كريم', phone: '01012121212', time: '13:00' })); r = await say('rest-one', 'احجز'); assert.equal((await r.json()).action, 'book');
const login = async (id, pw) => { const x = await W.f('/api/c/' + id + '/admin/login', { method: 'POST', headers: JH, body: JSON.stringify({ password: pw }) }); return { status: x.status, body: await x.json() }; };
const t1 = (await login('rest-one', cr.password)).body.token, tm = (await login('main', 'clientpass1')).body.token; assert.ok(t1 && tm);
const A = (id, tk) => (p, o) => W.f('/api/c/' + id + '/admin' + p, Object.assign({ headers: Object.assign({ Authorization: 'Bearer ' + tk }, JH) }, o || {}));
const d1 = await (await A('rest-one', t1)('/data')).json(), dm = await (await A('main', tm)('/data')).json();
assert.ok(d1.bookings.some((b) => b.phone === '01012121212')); assert.ok(!dm.bookings.some((b) => b.phone === '01012121212')); ok('الحجوزات معزولة بين العملاء');
assert.equal((await W.f('/api/c/main/admin/data', { headers: { Authorization: 'Bearer ' + t1 } })).status, 401); ok('توكن عميل مش بيفتح عميل تاني');
const asOwner = await (await W.O('/api/c/rest-one/admin/data')).json(); assert.equal(asOwner.asOwner, true); ok('المالك بيفتح لوحة أي عميل');
let ov = await (await W.O('/api/owner/overview')).json(); const row = ov.clients.find((c) => c.id === 'rest-one'); assert.equal(row.month.conv, 2); assert.equal(row.month.in, 200); assert.equal(row.counts.total, 1); assert.equal(ov.totals.monthlyRevenue, 700); ok('الاستهلاك والتوكنز والحجوزات والإيراد');

console.log('إيقاف وحدود');
await W.O('/api/owner/clients/rest-one', { method: 'PUT', body: { active: false } });
r = await say('rest-one', 'x'); assert.equal(r.status, 403); assert.equal((await A('rest-one', t1)('/data')).status, 401); assert.equal((await login('rest-one', cr.password)).status, 403); assert.equal((await say('main', 'x')).status, 200); ok('إيقاف عميل بيقفل الشات ولوحته وجلساته من غير ما يأثر على غيره');
await W.O('/api/owner/clients/rest-one', { method: 'PUT', body: { active: true, expiresAt: '2020-01-01' } }); assert.equal((await say('rest-one', 'x')).status, 403);
await W.O('/api/owner/clients/rest-one', { method: 'PUT', body: { expiresAt: '' } }); assert.equal((await say('rest-one', 'x')).status, 200); ok('انتهاء الاشتراك وتجديده');
await W.O('/api/owner/pause', { method: 'POST', body: { paused: true } }); assert.equal((await say('main', 'x')).status, 403); await W.O('/api/owner/pause', { method: 'POST', body: { paused: false } }); assert.equal((await say('main', 'x')).status, 200); ok('إيقاف الطوارئ');
await mkc('capped', { plan: 'custom', maxChatsPerDay: 2, maxChatsPerMonth: 100 });
assert.equal((await say('capped', 'a')).status, 200); assert.equal((await say('capped', 'b')).status, 200); assert.equal((await say('capped', 'c')).status, 429); assert.equal((await say('capped', 'd', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'r' }])).status, 200); ok('حد المحادثات اليومي، والمحادثة الجارية بتكمل');
const hist = []; for (let i = 0; i < 11; i++) { hist.push({ role: 'user', content: 'q' }); hist.push({ role: 'assistant', content: 'a' }); }
await mkc('abuse', { plan: 'custom', maxChatsPerDay: 1, maxChatsPerMonth: 100 }); let st = 0; for (let i = 0; i < 20; i++) { st = (await say('abuse', 'm', hist)).status; if (st === 429) break; } assert.equal(st, 429); ok('حد الرسايل الصلب');

console.log('الحجز والسعة');
queue.push(bk()); await say('main', 'a'); queue.push(bk({ name: 'سمر', phone: '01022222222' })); await say('main', 'a');
queue.push(bk({ name: 'هالة', phone: '01033333333' })); let c3 = await (await say('main', 'a')).json(); assert.equal(c3.action, 'none'); assert.match(c3.reply, /اتملا/); ok('الميعاد الممتلئ بيترفض مع بدائل (السعة ٢)');
queue.push(bk({ name: 'هالة', phone: '01033333333', action: 'waitlist', reply: 'سجلتك' })); assert.equal((await (await say('main', 'a')).json()).reply, 'سجلتك'); ok('قائمة الانتظار');
let dd = await (await A('main', tm)('/data')).json(); const at = dd.bookings.filter((b) => b.date === sat && b.time === '14:00' && b.status === 'pending'), wl = dd.bookings.find((b) => b.status === 'waitlist');
assert.equal((await A('main', tm)('/bookings/' + wl.id + '/promote', { method: 'POST' })).status, 409); await A('main', tm)('/bookings/' + at[0].id + '/cancel', { method: 'POST' }); assert.equal((await A('main', tm)('/bookings/' + wl.id + '/promote', { method: 'POST' })).status, 200); ok('ترقية من الانتظار بعد الإلغاء');
assert.equal((await A('main', tm)('/bookings', { method: 'POST', body: JSON.stringify({ name: 'يدوي', phone: '01077777777', service: 'كشف', date: sat, time: '14:00' }) })).status, 409); ok('الحجز اليدوي بيحترم السعة');
const csv = Buffer.from(await (await A('main', tm)('/export.csv')).arrayBuffer()); assert.deepEqual([csv[0], csv[1], csv[2]], [0xef, 0xbb, 0xbf]); ok('CSV بـ BOM');
aiFail = true; assert.equal((await say('main', 'x')).status, 502); aiFail = false; ok('لو الذكاء الاصطناعي وقع العميل بياخد رسالة لطيفة');

console.log('كلمات السر والإشعارات');
r = await W.f('/api/c/rest-one/admin/password', { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + (await login('rest-one', cr.password)).body.token }, JH), body: JSON.stringify({ old: cr.password, password: 'newpass123' }) }); assert.equal(r.status, 200);
assert.equal((await login('rest-one', cr.password)).status, 401); assert.equal((await login('rest-one', 'newpass123')).status, 200); ok('العميل بيغير كلمة سره');
const rp = await (await W.O('/api/owner/clients/rest-one/password', { method: 'POST', body: {} })).json(); assert.ok(rp.password.length >= 8); assert.equal((await login('rest-one', rp.password)).status, 200); ok('المالك بيعمل كلمة سر جديدة');
await W.O('/api/owner/clients/main', { method: 'PUT', body: { active: true } });
const W2 = await mk({ TELEGRAM_BOT_TOKEN: 'tg', TELEGRAM_BASE_URL: mockUrl, WA_TOKEN: 'wa', WA_PHONE_ID: '9', WA_BASE_URL: mockUrl + '/wa' });
W = W2; await mkc('main'); const tk2 = (await login('main', 'clientpass1')).body.token;
r = await A('main', tk2)('/config', { method: 'PUT', body: JSON.stringify({ notify: { waTo: '01012345678', tgChat: '-100123' } }) }); assert.equal((await r.json()).config.notify.waTo, '201012345678');
notes.length = 0; queue.push(bk({ name: 'سلمى', phone: '01020202020', time: '16:00' })); await say('main', 'x'); for (let i = 0; i < 40 && notes.length < 2; i++) await new Promise((x) => setTimeout(x, 25));
assert.ok(notes.find((n) => n.url === '/wa/9/messages' && /سلمى/.test(n.body.template.components[0].parameters[0].text))); assert.ok(notes.find((n) => n.url === '/bottg/sendMessage' && n.body.chat_id === '-100123')); ok('الحجز الجديد بيبعت واتساب وتيليجرام');
r = await A('main', tk2)('/notify-test', { method: 'POST' }); assert.equal(r.status, 200); ok('تجربة الإشعار');

console.log('الحذف والنسخة الاحتياطية والترحيل');
const bj = await (await W.O('/api/owner/backup')).json(); assert.ok(bj.clients.main); assert.ok(!JSON.stringify(bj).includes('passHash')); ok('نسخة احتياطية (stream) من غير هاشات');
assert.equal((await W.O('/api/owner/clients/main?confirm=no', { method: 'DELETE' })).status, 400); assert.equal((await W.O('/api/owner/clients/main?confirm=main', { method: 'DELETE' })).status, 200); assert.equal((await say('main', 'x')).status, 404); assert.ok(![...W.storage.raw.keys()].some((k) => k.endsWith(':main'))); ok('الحذف بيتأكد وبيمسح بيانات العميل');
// legacy data from the pre-multi-client Worker is migrated to client "main", keeping its admin password
const legacyCfg = { name: 'عيادة قديمة', type: 'عيادة', role: 'موظف', greeting: 'اهلا', chips: [], info: 'x', book: 'y', extra: '', color: '#2b4acb', settings: L.normalizeSettings({}, L.DEF) };
const W3 = await mk({}, { config: legacyCfg, bookings: [{ id: 'b1', ts: Date.now(), kind: 'book', status: 'pending', name: 'قديم', phone: '01000000000', service: 'كشف', date: sat, time: '14:00' }] }); W = W3;
const lt = (await login('main', 'ownerpass99')); assert.equal(lt.status, 200); const ld = await (await A('main', lt.body.token)('/data')).json(); assert.equal(ld.config.name, 'عيادة قديمة'); assert.equal(ld.bookings.length, 1); assert.ok(W3.storage.raw.has('config') && W3.storage.raw.get('migrated') === true); ok('بيانات النسخة القديمة اتنقلت لعميل main (والأصل لسه موجود للرجوع)، وكلمة سر الإدارة القديمة شغالة');
const oldApi = await (await W3.f('/api/public')).json(); assert.equal(oldApi.name, 'عيادة قديمة'); ok('مسارات الـ API القديمة لسه شغالة');

mock.close();
console.log('\n' + passed + ' اختبار نجحوا.');
process.exit(0);
