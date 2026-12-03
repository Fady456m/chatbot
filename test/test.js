'use strict';
// اختبار شامل بدون إنترنت: بيشغل سيرفر Claude مزيف ويجرب كل السيناريوهات.  التشغيل: node test/test.js
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const L = require('../logic');

let passed = 0;
const ok = (name) => { passed++; console.log('  ✓ ' + name); };

function mockClaude() {
  const queue = []; const seen = []; let fail = false;
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = JSON.parse(b || '{}'); seen.push(body);
      if (fail) { res.writeHead(500); return res.end('{}'); }
      const next = queue.shift() || { reply: 'تمام', action: 'none' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(next) }] }));
    });
  });
  return { server, queue, seen, setFail: (v) => { fail = v; } };
}
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + s.address().port)));

function nextDow(n, minAhead) {
  const t = L.cairoNow().date;
  for (let i = minAhead; i < minAhead + 14; i++) { const d = L.addDays(t, i); if (L.dow(d) === n) return d; }
}

(async () => {
  const mock = mockClaude(); const mockUrl = await listen(mock.server);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
  const env = { ANTHROPIC_API_KEY: 'k', ADMIN_PASSWORD: 'testpass123', ANTHROPIC_BASE_URL: mockUrl, DATA_DIR: dir, CHAT_LIMIT_PER_10MIN: '1000' };
  let app = createApp(env); const url = await listen(app.server);
  const chat = async (content, history) => {
    const messages = (history || []).concat([{ role: 'user', content }]);
    const r = await fetch(url + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages }) });
    return { status: r.status, body: await r.json() };
  };
  const sat = nextDow(6, 3), fri = nextDow(5, 3);
  const bk = (extra) => Object.assign({ reply: 'تمام، سجلت الطلب.', action: 'book', name: 'منى', phone: '01011111111', service: 'كشف', date: sat, time: '14:00' }, extra);

  console.log('عام');
  assert.throws(() => createApp({}), /ANTHROPIC_API_KEY/); ok('بيرفض يشتغل من غير مفتاح');
  assert.throws(() => createApp({ ANTHROPIC_API_KEY: 'k', ADMIN_PASSWORD: '123' }), /ADMIN_PASSWORD/); ok('بيرفض كلمة سر ضعيفة');
  let r = await fetch(url + '/'); assert.equal(r.status, 200); assert.match(await r.text(), /<html/); ok('صفحة الشات');
  r = await fetch(url + '/admin'); assert.equal(r.status, 200); assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/); ok('لوحة الإدارة ومحمية من الـ iframe');
  r = await fetch(url + '/server.js'); assert.equal(r.status, 404); r = await fetch(url + '/data/config.json'); assert.equal(r.status, 404); ok('ملفات السيرفر والبيانات مش متاحة');
  r = await fetch(url + '/api/public'); assert.ok((await r.json()).name); ok('الإعدادات العامة');

  console.log('الشات والحجز');
  mock.queue.push({ reply: 'أهلاً بحضرتك', action: 'none' });
  let c = await chat('مرحبا'); assert.equal(c.body.reply, 'أهلاً بحضرتك'); ok('رد عادي');
  const sent = mock.seen[mock.seen.length - 1];
  assert.equal(sent.messages.length, 1); assert.match(sent.messages[0].content, /المواعيد الفاضية/); assert.match(sent.messages[0].content, /حاجة تقوله العميل|العميل: مرحبا/); ok('البرومبت فيه المواعيد الفاضية والمحادثة');

  mock.queue.push(bk()); c = await chat('احجزلي'); assert.equal(c.body.action, 'book'); ok('حجز ١ اتسجل');
  mock.queue.push(bk({ name: 'سمر', phone: '01022222222' })); c = await chat('احجزلي'); assert.equal(c.body.action, 'book'); ok('حجز ٢ في نفس الميعاد اتسجل (السعة ٢)');
  mock.queue.push(bk({ name: 'هالة', phone: '01033333333' })); c = await chat('احجزلي');
  assert.equal(c.body.action, 'none'); assert.match(c.body.reply, /اتملا/); assert.match(c.body.reply, /أقرب مواعيد/); assert.match(c.body.reply, /قائمة الانتظار/); ok('حجز ٣ اترفض والبدائل اتعرضت وقائمة الانتظار اتعرضت');

  mock.queue.push(bk({ name: 'هالة', phone: '01033333333', action: 'waitlist', reply: 'سجلتك في الانتظار' })); c = await chat('سجلني في الانتظار');
  assert.equal(c.body.reply, 'سجلتك في الانتظار'); ok('قائمة الانتظار اشتغلت');
  mock.queue.push(bk({ name: 'أحمد', phone: '01044444444', time: '14:30', action: 'waitlist' })); c = await chat('انتظار');
  assert.match(c.body.reply, /متاح فعلاً/); ok('طلب انتظار على ميعاد فاضي اتحوّل لحجز عادي');

  mock.queue.push(bk({ name: 'سمر', phone: '01022222222', time: '16:00' })); c = await chat('تاني');
  assert.equal(c.body.action, 'none'); assert.match(c.body.reply, /نفس الرقم/); ok('بيمنع حجزين لنفس الرقم في اليوم');
  mock.queue.push(bk({ phone: '', name: '' })); c = await chat('x'); assert.match(c.body.reply, /اسم حضرتك ورقم/); ok('بيطلب الاسم والموبايل لو ناقصين');
  mock.queue.push(bk({ name: 'نور', phone: '01055555555', date: fri })); c = await chat('x'); assert.match(c.body.reply, /مقفولين/); ok('يوم الإجازة مرفوض');
  mock.queue.push(bk({ name: 'نور', phone: '01055555555', time: '23:00' })); c = await chat('x'); assert.match(c.body.reply, /مش من مواعيد الحجز/); ok('خارج ساعات العمل مرفوض');
  mock.queue.push(bk({ name: 'نور', phone: '01055555555', date: '2020-01-01' })); c = await chat('x'); assert.match(c.body.reply, /عدّى/); ok('تاريخ فات مرفوض');
  mock.queue.push(bk({ name: 'نور', phone: '٠١٠٥٦٦٦٦٦٦٦', date: sat, time: '١٥:٠٠' })); c = await chat('x'); assert.equal(c.body.action, 'book'); ok('الأرقام العربي اتفهمت');
  mock.queue.push({ reply: 'هحولك للاستقبال', action: 'handoff' }); c = await chat('عايز أتكلم مع حد'); assert.equal(c.body.action, 'handoff'); ok('التحويل لإنسان');

  console.log('الأمان وحدود الاستخدام');
  r = await fetch(url + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' }); assert.equal(r.status, 400); ok('JSON غلط → 400');
  r = await fetch(url + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'assistant', content: 'x' }] }) }); assert.equal(r.status, 400); ok('محادثة من غير رسالة عميل → 400');
  r = await fetch(url + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(30000) }] }) }); assert.equal(r.status, 413); ok('طلب كبير → 413');
  mock.queue.push({ reply: 'ok', action: 'none' }); await chat('y'.repeat(2000));
  assert.ok(mock.seen[mock.seen.length - 1].messages[0].content.indexOf('y'.repeat(501)) < 0); ok('الرسالة الطويلة بتتقص لـ ٥٠٠ حرف');
  mock.setFail(true); c = await chat('x'); assert.equal(c.status, 502); assert.ok(c.body.reply); mock.setFail(false); ok('لو Claude وقع، العميل بياخد رسالة لطيفة');
  r = await fetch(url + '/api/admin/data'); assert.equal(r.status, 401); ok('الإدارة محتاجة تسجيل دخول');
  r = await fetch(url + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'nope' }) }); assert.equal(r.status, 401); ok('كلمة سر غلط → 401');

  console.log('لوحة الإدارة');
  r = await fetch(url + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'testpass123' }) });
  const token = (await r.json()).token; assert.ok(token); ok('تسجيل الدخول');
  const A = (p, o) => { o = o || {}; o.headers = Object.assign({ Authorization: 'Bearer ' + token }, o.headers || {}); if (o.body && typeof o.body !== 'string') { o.body = JSON.stringify(o.body); o.headers['Content-Type'] = 'application/json'; } return fetch(url + p, o); };
  let d = await (await A('/api/admin/data')).json();
  const at14 = d.bookings.filter((b) => b.date === sat && b.time === '14:00' && b.kind === 'book' && b.status === 'pending');
  assert.equal(at14.length, 2); ok('الحجزين اللي اتسجلوا ظاهرين في اللوحة');
  const wl = d.bookings.find((b) => b.status === 'waitlist'); assert.ok(wl);
  r = await A('/api/admin/bookings/' + wl.id + '/promote', { method: 'POST' }); assert.equal(r.status, 409); ok('الترقية بتترفض والميعاد ممتلئ');
  r = await A('/api/admin/bookings/' + at14[0].id + '/cancel', { method: 'POST' }); assert.equal(r.status, 200);
  r = await A('/api/admin/bookings/' + wl.id + '/promote', { method: 'POST' }); assert.equal(r.status, 200); ok('بعد الإلغاء الترقية بتشتغل');
  r = await A('/api/admin/bookings/' + at14[1].id + '/confirm', { method: 'POST' }); assert.equal((await r.json()).booking.status, 'confirmed'); ok('تأكيد حجز');
  let s = await (await A('/api/admin/schedule?date=' + sat)).json();
  assert.equal(s.slots.find((x) => x.t === '14:00').count, 2); assert.equal(s.closed, false); ok('الجدول بيحسب العدد صح');
  s = await (await A('/api/admin/schedule?date=' + fri)).json(); assert.equal(s.closed, true); ok('الجمعة مقفولة في الجدول');
  r = await A('/api/admin/bookings', { method: 'POST', body: { name: 'يدوي', phone: '01077777777', service: 'كشف', date: sat, time: '14:00' } });
  assert.equal(r.status, 409); ok('الحجز اليدوي بيحترم السعة');
  r = await A('/api/admin/bookings', { method: 'POST', body: { name: 'يدوي', phone: '01077777777', service: 'كشف', date: sat, time: '18:00' } }); assert.equal(r.status, 200); ok('حجز يدوي في ميعاد فاضي');

  r = await A('/api/admin/config', { method: 'PUT', body: { settings: { cap: 999, slot: 7, open: 'xx', close: '25:99', dayMax: -4 } } });
  let cfg = (await r.json()).config.settings; assert.equal(cfg.cap, 50); assert.equal(cfg.slot, 30); assert.equal(cfg.dayMax, 0); assert.equal(cfg.open, '12:00'); ok('الإعدادات الغلط بتتصلّح تلقائي');
  r = await A('/api/admin/config', { method: 'PUT', body: { settings: { cap: 1, wait: false }, name: 'عيادة الاختبار', color: 'red', chips: ['a', 'b', ''] } });
  cfg = (await r.json()).config; assert.equal(cfg.settings.cap, 1); assert.equal(cfg.settings.wait, false); assert.equal(cfg.name, 'عيادة الاختبار'); assert.notEqual(cfg.color, 'red'); assert.deepEqual(cfg.chips, ['a', 'b']); ok('حفظ الإعدادات وبيانات البيزنس، واللون الغلط اتتجاهل');
  mock.queue.push(bk({ name: 'فاطمة', phone: '01088888888', time: '15:00' })); c = await chat('x');
  assert.match(c.body.reply, /اتملا/); assert.doesNotMatch(c.body.reply, /قائمة الانتظار/); ok('السعة الجديدة (١) اتطبقت، وقائمة الانتظار المقفولة مبتتعرضش');

  r = await A('/api/admin/config', { method: 'PUT', body: { settings: { cap: 2, auto: true } } });
  mock.queue.push(bk({ name: '=HYPERLINK("x")', phone: '01099999999', time: '17:00', date: sat })); c = await chat('x'); assert.equal(c.body.action, 'book');
  d = await (await A('/api/admin/data')).json(); assert.equal(d.bookings.find((b) => b.phone === '01099999999').status, 'confirmed'); ok('التأكيد التلقائي شغال');
  r = await A('/api/admin/export.csv'); const raw = Buffer.from(await r.arrayBuffer()); const csv = raw.toString('utf8');
  assert.deepEqual([raw[0], raw[1], raw[2]], [0xef, 0xbb, 0xbf]); assert.match(csv, /"'=HYPERLINK/); ok('تصدير CSV بـ BOM للعربي، ومحمي من حقن المعادلات');

  console.log('الحفظ');
  const before = (await (await A('/api/admin/data')).json()).bookings.length;
  const app2 = createApp(env); const url2 = await listen(app2.server);
  const lg = await (await fetch(url2 + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'testpass123' }) })).json();
  const d2 = await (await fetch(url2 + '/api/admin/data', { headers: { Authorization: 'Bearer ' + lg.token } })).json();
  assert.equal(d2.bookings.length, before); assert.equal(d2.config.name, 'عيادة الاختبار'); ok('البيانات بتفضل بعد إعادة التشغيل');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'bookings.json'), 'utf8')).length > 0, true);
  app2.server.close();

  console.log('حدود الاستخدام');
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-')); const a3 = createApp(Object.assign({}, env, { DATA_DIR: dir3, CHAT_LIMIT_PER_10MIN: '2' })); const u3 = await listen(a3.server);
  const post = () => fetch(u3 + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal((await post()).status, 200); assert.equal((await post()).status, 200); assert.equal((await post()).status, 429); ok('حد الرسايل لكل جهاز شغال');
  a3.server.close();
  const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-')); const a4 = createApp(Object.assign({}, env, { DATA_DIR: dir4, MAX_CHATS_PER_DAY: '1' })); const u4 = await listen(a4.server);
  const post4 = () => fetch(u4 + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal((await post4()).status, 200); assert.equal((await post4()).status, 429); ok('حد التكلفة اليومي شغال');
  a4.server.close();

  app.server.close(); mock.server.close();
  console.log('\n' + passed + ' اختبار نجحوا.');
  process.exit(0);
})().catch((e) => { console.error('\n✗ فشل:', e && e.stack || e); process.exit(1); });
