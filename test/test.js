'use strict';
// اختبار شامل بدون إنترنت: بيشغل سيرفر Claude مزيف ويجرب كل السيناريوهات.  التشغيل: node test/test.js
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const CP = '/api/c/main';
const PW = 'clientpass1';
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
      res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(next) }], usage: { input_tokens: 100, output_tokens: 20 } }));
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
  const ownerLogin = async (u) => (await (await fetch(u + '/api/owner/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'testpass123' }) })).json()).token;
  const O = (u, tk) => (p, o) => { o = o || {}; o.headers = Object.assign({ Authorization: 'Bearer ' + tk }, o.headers || {}); if (o.body && typeof o.body !== 'string') { o.body = JSON.stringify(o.body); o.headers['Content-Type'] = 'application/json'; } return fetch(u + p, o); };
  const mkClient = async (u, tk, extra) => { const r = await O(u, tk)('/api/owner/clients', { method: 'POST', body: Object.assign({ id: 'main', name: 'عيادة', preset: 'clinic', plan: 'pro', password: PW }, extra || {}) }); return { status: r.status, body: await r.json() }; };
  const otoken = await ownerLogin(url); const OW = O(url, otoken);
  assert.equal((await mkClient(url, otoken)).status, 201);
  const chat = async (content, history) => {
    const messages = (history || []).concat([{ role: 'user', content }]);
    const r = await fetch(url + CP + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages }) });
    return { status: r.status, body: await r.json() };
  };
  const sat = nextDow(6, 3), fri = nextDow(5, 3);
  const bk = (extra) => Object.assign({ reply: 'تمام، سجلت الطلب.', action: 'book', name: 'منى', phone: '01011111111', service: 'كشف', date: sat, time: '14:00' }, extra);

  console.log('عام');
  assert.throws(() => createApp({ ADMIN_PASSWORD: 'testpass123' }), /ANTHROPIC_API_KEY/); ok('بيرفض يشتغل من غير مفتاح');
  assert.throws(() => createApp({ ANTHROPIC_API_KEY: 'k', ADMIN_PASSWORD: '123' }), /ADMIN_PASSWORD/); ok('بيرفض كلمة سر ضعيفة');
  let r = await fetch(url + '/c/main'); assert.equal(r.status, 200); assert.match(await r.text(), /<html/); ok('صفحة الشات');
  r = await fetch(url + '/c/main/admin'); assert.equal(r.status, 200); assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/); ok('لوحة الإدارة ومحمية من الـ iframe');
  r = await fetch(url + '/server.js'); assert.equal(r.status, 404); r = await fetch(url + '/data/config.json'); assert.equal(r.status, 404); ok('ملفات السيرفر والبيانات مش متاحة');
  r = await fetch(url + CP + '/public'); assert.ok((await r.json()).name); ok('الإعدادات العامة');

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
  r = await fetch(url + CP + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' }); assert.equal(r.status, 400); ok('JSON غلط → 400');
  r = await fetch(url + CP + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'assistant', content: 'x' }] }) }); assert.equal(r.status, 400); ok('محادثة من غير رسالة عميل → 400');
  r = await fetch(url + CP + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(30000) }] }) }); assert.equal(r.status, 413); ok('طلب كبير → 413');
  mock.queue.push({ reply: 'ok', action: 'none' }); await chat('y'.repeat(2000));
  assert.ok(mock.seen[mock.seen.length - 1].messages[0].content.indexOf('y'.repeat(501)) < 0); ok('الرسالة الطويلة بتتقص لـ ٥٠٠ حرف');
  mock.setFail(true); c = await chat('x'); assert.equal(c.status, 502); assert.ok(c.body.reply); mock.setFail(false); ok('لو Claude وقع، العميل بياخد رسالة لطيفة');
  r = await fetch(url + CP + '/admin/data'); assert.equal(r.status, 401); ok('الإدارة محتاجة تسجيل دخول');
  r = await fetch(url + CP + '/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'nope' }) }); assert.equal(r.status, 401); ok('كلمة سر غلط → 401');

  console.log('لوحة الإدارة');
  r = await fetch(url + CP + '/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) });
  const token = (await r.json()).token; assert.ok(token); ok('تسجيل الدخول');
  const A = (p, o) => { o = o || {}; o.headers = Object.assign({ Authorization: 'Bearer ' + token }, o.headers || {}); if (o.body && typeof o.body !== 'string') { o.body = JSON.stringify(o.body); o.headers['Content-Type'] = 'application/json'; } return fetch(url + p, o); };
  let d = await (await A(CP + '/admin/data')).json();
  const at14 = d.bookings.filter((b) => b.date === sat && b.time === '14:00' && b.kind === 'book' && b.status === 'pending');
  assert.equal(at14.length, 2); ok('الحجزين اللي اتسجلوا ظاهرين في اللوحة');
  const wl = d.bookings.find((b) => b.status === 'waitlist'); assert.ok(wl);
  r = await A(CP + '/admin/bookings/' + wl.id + '/promote', { method: 'POST' }); assert.equal(r.status, 409); ok('الترقية بتترفض والميعاد ممتلئ');
  r = await A(CP + '/admin/bookings/' + at14[0].id + '/cancel', { method: 'POST' }); assert.equal(r.status, 200);
  r = await A(CP + '/admin/bookings/' + wl.id + '/promote', { method: 'POST' }); assert.equal(r.status, 200); ok('بعد الإلغاء الترقية بتشتغل');
  r = await A(CP + '/admin/bookings/' + at14[1].id + '/confirm', { method: 'POST' }); assert.equal((await r.json()).booking.status, 'confirmed'); ok('تأكيد حجز');
  let s = await (await A(CP + '/admin/schedule?date=' + sat)).json();
  assert.equal(s.slots.find((x) => x.t === '14:00').count, 2); assert.equal(s.closed, false); ok('الجدول بيحسب العدد صح');
  s = await (await A(CP + '/admin/schedule?date=' + fri)).json(); assert.equal(s.closed, true); ok('الجمعة مقفولة في الجدول');
  r = await A(CP + '/admin/bookings', { method: 'POST', body: { name: 'يدوي', phone: '01077777777', service: 'كشف', date: sat, time: '14:00' } });
  assert.equal(r.status, 409); ok('الحجز اليدوي بيحترم السعة');
  r = await A(CP + '/admin/bookings', { method: 'POST', body: { name: 'يدوي', phone: '01077777777', service: 'كشف', date: sat, time: '18:00' } }); assert.equal(r.status, 200); ok('حجز يدوي في ميعاد فاضي');

  r = await A(CP + '/admin/config', { method: 'PUT', body: { settings: { cap: 999, slot: 7, open: 'xx', close: '25:99', dayMax: -4 } } });
  let cfg = (await r.json()).config.settings; assert.equal(cfg.cap, 50); assert.equal(cfg.slot, 30); assert.equal(cfg.dayMax, 0); assert.equal(cfg.open, '12:00'); ok('الإعدادات الغلط بتتصلّح تلقائي');
  r = await A(CP + '/admin/config', { method: 'PUT', body: { settings: { cap: 1, wait: false }, name: 'عيادة الاختبار', color: 'red', chips: ['a', 'b', ''] } });
  cfg = (await r.json()).config; assert.equal(cfg.settings.cap, 1); assert.equal(cfg.settings.wait, false); assert.equal(cfg.name, 'عيادة الاختبار'); assert.notEqual(cfg.color, 'red'); assert.deepEqual(cfg.chips, ['a', 'b']); ok('حفظ الإعدادات وبيانات البيزنس، واللون الغلط اتتجاهل');
  mock.queue.push(bk({ name: 'فاطمة', phone: '01088888888', time: '15:00' })); c = await chat('x');
  assert.match(c.body.reply, /اتملا/); assert.doesNotMatch(c.body.reply, /قائمة الانتظار/); ok('السعة الجديدة (١) اتطبقت، وقائمة الانتظار المقفولة مبتتعرضش');

  r = await A(CP + '/admin/config', { method: 'PUT', body: { settings: { cap: 2, auto: true } } });
  mock.queue.push(bk({ name: '=HYPERLINK("x")', phone: '01099999999', time: '17:00', date: sat })); c = await chat('x'); assert.equal(c.body.action, 'book');
  d = await (await A(CP + '/admin/data')).json(); assert.equal(d.bookings.find((b) => b.phone === '01099999999').status, 'confirmed'); ok('التأكيد التلقائي شغال');
  r = await A(CP + '/admin/export.csv'); const raw = Buffer.from(await r.arrayBuffer()); const csv = raw.toString('utf8');
  assert.deepEqual([raw[0], raw[1], raw[2]], [0xef, 0xbb, 0xbf]); assert.match(csv, /"'=HYPERLINK/); ok('تصدير CSV بـ BOM للعربي، ومحمي من حقن المعادلات');

  console.log('الحفظ');
  const before = (await (await A(CP + '/admin/data')).json()).bookings.length;
  const app2 = createApp(env); const url2 = await listen(app2.server);
  const lg = await (await fetch(url2 + CP + '/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) })).json();
  const d2 = await (await fetch(url2 + CP + '/admin/data', { headers: { Authorization: 'Bearer ' + lg.token } })).json();
  assert.equal(d2.bookings.length, before); assert.equal(d2.config.name, 'عيادة الاختبار'); ok('البيانات بتفضل بعد إعادة التشغيل');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'clients', 'main', 'bookings.json'), 'utf8')).length > 0, true);
  app2.server.close();

  console.log('حدود الاستخدام');
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-')); const a3 = createApp(Object.assign({}, env, { DATA_DIR: dir3, CHAT_LIMIT_PER_10MIN: '2' })); const u3 = await listen(a3.server); await mkClient(u3, await ownerLogin(u3));
  const post = () => fetch(u3 + CP + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal((await post()).status, 200); assert.equal((await post()).status, 200); assert.equal((await post()).status, 429); ok('حد الرسايل لكل جهاز شغال');
  a3.server.close();
  const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-')); const a4 = createApp(Object.assign({}, env, { DATA_DIR: dir4, MAX_CHATS_PER_DAY: '1' })); const u4 = await listen(a4.server); await mkClient(u4, await ownerLogin(u4));
  const post4 = () => fetch(u4 + CP + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal((await post4()).status, 200); assert.equal((await post4()).status, 429); ok('حد التكلفة اليومي شغال');
  a4.server.close();


  console.log('عدة عملاء (المالك)');
  const JH = { 'Content-Type': 'application/json' };
  const say = (id, content, history, u) => fetch((u || url) + '/api/c/' + id + '/chat', { method: 'POST', headers: JH, body: JSON.stringify({ messages: (history || []).concat([{ role: 'user', content }]) }) });
  const clientLogin = async (id, pw) => { const r = await fetch(url + '/api/c/' + id + '/admin/login', { method: 'POST', headers: JH, body: JSON.stringify({ password: pw }) }); return { status: r.status, body: await r.json() }; };
  let r2 = await fetch(url + '/api/owner/overview'); assert.equal(r2.status, 401); r2 = await fetch(url + '/api/owner/login', { method: 'POST', headers: JH, body: JSON.stringify({ password: 'wrongwrong' }) }); assert.equal(r2.status, 401); ok('لوحة المالك محتاجة كلمة سر المالك');
  r2 = await OW('/api/owner/overview', { headers: { Authorization: 'Bearer ' + token } }); assert.equal(r2.status, 401); ok('توكن العميل مش بيفتح لوحة المالك');

  let cr = await mkClient(url, otoken, { id: 'rest-one', name: 'مطعم الشرفة', preset: 'restaurant', plan: 'basic', price: 700, origins: 'https://shop.example.com, javascript:alert(1), https://*.example.org', expiresAt: '2099-01-01', contact: '0100' });
  assert.equal(cr.status, 201); assert.ok(cr.body.password.length >= 8); assert.equal(cr.body.client.maxChatsPerMonth, 500); assert.deepEqual(cr.body.client.origins, ['https://shop.example.com', 'https://*.example.org']); assert.equal(cr.body.client.passHash, undefined); ok('إنشاء عميل بباقة: حدود الباقة، الدومينات الغلط اتشالت، من غير هاش كلمة السر');
  const pw2 = cr.body.password;
  assert.equal((await mkClient(url, otoken, { id: 'rest-one' })).status, 409); assert.equal((await mkClient(url, otoken, { id: 'Bad Id!' })).status, 400); assert.equal((await mkClient(url, otoken, { id: 'ab' })).status, 400); ok('معرّف مكرر أو غلط مرفوض');
  const auto = await mkClient(url, otoken, { id: '', name: 'تلقائي' }); assert.equal(auto.status, 201); assert.match(auto.body.client.id, /^c[0-9a-f]{8}$/); ok('معرّف تلقائي لو مش مكتوب');

  mock.queue.push({ reply: 'أهلاً في الشرفة', action: 'none' }); await say('rest-one', 'مرحبا');
  assert.match(mock.seen[mock.seen.length - 1].messages[0].content, /مطعم الشرفة/); assert.doesNotMatch(mock.seen[mock.seen.length - 1].messages[0].content, /عيادة النور/); ok('كل عميل البوت بتاعه ببياناته');
  mock.queue.push(bk({ name: 'كريم', phone: '01012121212', time: '13:00' })); await say('rest-one', 'احجز');
  const t2 = (await clientLogin('rest-one', pw2)).body.token; assert.ok(t2);
  const A2 = (p, o) => { o = o || {}; o.headers = Object.assign({ Authorization: 'Bearer ' + t2 }, o.headers || {}); return fetch(url + '/api/c/rest-one/admin' + p, o); };
  let d2x = await (await A2('/data')).json(); const mainD = await (await A(CP + '/admin/data')).json();
  assert.ok(d2x.bookings.some((b) => b.phone === '01012121212')); assert.ok(!mainD.bookings.some((b) => b.phone === '01012121212')); assert.equal(d2x.config.name, 'مطعم الشرفة'); ok('الحجوزات والإعدادات معزولة بين العملاء');
  r2 = await fetch(url + '/api/c/main/admin/data', { headers: { Authorization: 'Bearer ' + t2 } }); assert.equal(r2.status, 401);
  r2 = await fetch(url + '/api/c/rest-one/admin/data', { headers: { Authorization: 'Bearer ' + token } }); assert.equal(r2.status, 401); ok('توكن عميل مش بيفتح عميل تاني');
  r2 = await fetch(url + '/api/c/rest-one/admin/data', { headers: { Authorization: 'Bearer ' + otoken } }); const asOw = await r2.json(); assert.equal(r2.status, 200); assert.equal(asOw.asOwner, true); ok('المالك بيفتح لوحة أي عميل');
  r2 = await fetch(url + '/api/c/rest-one/admin/password', { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + otoken }, JH), body: JSON.stringify({ old: 'x', password: 'abcdefgh1' }) }); assert.equal(r2.status, 403); ok('المالك مش بيغير كلمة سر العميل من لوحته');
  r2 = await fetch(url + '/c/rest-one'); const csp = r2.headers.get('content-security-policy'); assert.match(csp, /https:\/\/shop\.example\.com/); assert.match(csp, /https:\/\/\*\.example\.org/); ok('صفحة الشات بتسمح بدومينات العميل في الـ iframe');
  r2 = await fetch(url + '/widget.js'); assert.match(await r2.text(), /data-client/); ok('الودجت بيحتاج معرّف العميل');

  let ov = await (await OW('/api/owner/overview')).json();
  const row = ov.clients.find((c) => c.id === 'rest-one'); assert.equal(row.month.conv, 2); assert.equal(row.month.in, 200); assert.equal(row.month.out, 40); assert.equal(row.counts.total, 1); assert.equal(ov.totals.clients, 3); assert.equal(ov.totals.monthlyRevenue, 700); ok('المالك شايف الاستهلاك والتوكنز والحجوزات والإيراد لكل عميل');

  r2 = await OW('/api/owner/clients/rest-one', { method: 'PUT', body: { active: false } }); assert.equal(r2.status, 200);
  c = await say('rest-one', 'مرحبا'); assert.equal(c.status, 403); assert.equal((await c.json()).off, true); ok('إيقاف عميل بيقفل الشات فوراً');
  r2 = await A2('/data'); assert.equal(r2.status, 401); assert.equal((await clientLogin('rest-one', pw2)).status, 403); ok('وبيقفل لوحته وجلساته');
  assert.equal((await (await fetch(url + '/api/c/rest-one/public')).json()).active, false); ok('الصفحة العامة بتقول إنه متوقف');
  assert.equal((await say('main', 'مرحبا')).status, 200); ok('وباقي العملاء مش بيتأثروا');
  await OW('/api/owner/clients/rest-one', { method: 'PUT', body: { active: true, expiresAt: '2020-01-01' } }); assert.equal((await say('rest-one', 'x')).status, 403); ok('الاشتراك المنتهي بيقفل الشات تلقائي');
  await OW('/api/owner/clients/rest-one', { method: 'PUT', body: { expiresAt: '' } }); assert.equal((await say('rest-one', 'x')).status, 200); ok('تجديد الاشتراك بيرجّعه');

  await OW('/api/owner/pause', { method: 'POST', body: { paused: true } }); assert.equal((await say('main', 'x')).status, 403); assert.equal((await say('rest-one', 'x')).status, 403); ok('إيقاف الطوارئ بيقفل الكل');
  await OW('/api/owner/pause', { method: 'POST', body: { paused: false } }); assert.equal((await say('main', 'x')).status, 200); ok('وتشغيل الكل بيرجّعهم');

  console.log('الحدود والباقات');
  await mkClient(url, otoken, { id: 'capped', name: 'محدود', plan: 'custom', maxChatsPerDay: 2, maxChatsPerMonth: 100 });
  assert.equal((await say('capped', 'a')).status, 200); assert.equal((await say('capped', 'b')).status, 200); c = await say('capped', 'c'); assert.equal(c.status, 429); assert.equal((await c.json()).limit, true); ok('حد المحادثات اليومي للعميل شغال');
  assert.equal((await say('capped', 'تكملة', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'r' }])).status, 200); ok('محادثة شغالة بتكمل حتى لو الحد اتوصل');
  assert.equal((await say('main', 'x')).status, 200); ok('حد عميل مش بيأثر على غيره');
  await OW('/api/owner/clients/capped', { method: 'PUT', body: { maxChatsPerDay: 50 } }); assert.equal((await say('capped', 'd')).status, 200); ok('المالك يرفع الحد فوراً');
  await OW('/api/owner/clients/capped', { method: 'PUT', body: { plan: 'premium' } }); const pr = (await (await OW('/api/owner/clients/capped')).json()).client; assert.equal(pr.maxChatsPerMonth, 4000); assert.equal(pr.maxChatsPerDay, 300); ok('تغيير الباقة بيطبق حدودها');
  const hist = []; for (let i = 0; i < 11; i++) { hist.push({ role: 'user', content: 'q' }); hist.push({ role: 'assistant', content: 'a' }); }
  await mkClient(url, otoken, { id: 'abuse', name: 'x', plan: 'custom', maxChatsPerDay: 1, maxChatsPerMonth: 100 });
  let st = 0; for (let i = 0; i < 20; i++) { st = (await say('abuse', 'm', hist)).status; if (st === 429) break; } assert.equal(st, 429); ok('حد الرسايل الصلب بيمنع الالتفاف على عدّاد المحادثات');

  console.log('كلمات السر والحذف');
  r2 = await fetch(url + '/api/c/rest-one/admin/password', { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + (await clientLogin('rest-one', pw2)).body.token }, JH), body: JSON.stringify({ old: 'wrong', password: 'newpass123' }) }); assert.equal(r2.status, 401);
  const t3 = (await clientLogin('rest-one', pw2)).body.token;
  r2 = await fetch(url + '/api/c/rest-one/admin/password', { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + t3 }, JH), body: JSON.stringify({ old: pw2, password: 'short' }) }); assert.equal(r2.status, 400);
  r2 = await fetch(url + '/api/c/rest-one/admin/password', { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + t3 }, JH), body: JSON.stringify({ old: pw2, password: 'newpass123' }) }); assert.equal(r2.status, 200);
  assert.equal((await clientLogin('rest-one', pw2)).status, 401); assert.equal((await clientLogin('rest-one', 'newpass123')).status, 200); ok('العميل بيغير كلمة سره (القديمة بتتلغي)');
  r2 = await OW('/api/owner/clients/rest-one/password', { method: 'POST', body: {} }); const rp = await r2.json(); assert.ok(rp.password.length >= 8);
  assert.equal((await clientLogin('rest-one', 'newpass123')).status, 401); assert.equal((await clientLogin('rest-one', rp.password)).status, 200); ok('المالك بيعمل كلمة سر جديدة وبتتعرض مرة واحدة');
  for (let i = 0; i < 10; i++) await clientLogin('main', 'bad-pass-xx'); assert.equal((await clientLogin('main', 'bad-pass-xx')).status, 429); ok('محاولات تسجيل الدخول الغلط بتتحدد');

  const cl = await mkClient(url, otoken, { id: 'cloned', name: 'نسخة', cloneFrom: 'rest-one' }); assert.equal(cl.status, 201);
  const clAdm = await (await fetch(url + '/api/c/cloned/admin/data', { headers: { Authorization: 'Bearer ' + otoken } })).json(); assert.equal(clAdm.config.name, 'نسخة'); assert.match(clAdm.config.info, /الشرفة|نيل|مطعم|يومياً/); assert.equal(clAdm.bookings.length, 0); ok('نسخ عميل من عميل بيانقل الإعدادات من غير الحجوزات');

  r2 = await OW('/api/owner/backup'); const bj = await r2.json(); assert.ok(bj.clients['rest-one'] && bj.clients.main); assert.ok(!JSON.stringify(bj).includes('passHash')); ok('النسخة الاحتياطية فيها كل البيانات من غير هاشات كلمات السر');

  r2 = await OW('/api/owner/clients/capped?confirm=nope', { method: 'DELETE' }); assert.equal(r2.status, 400);
  r2 = await OW('/api/owner/clients/capped?confirm=capped', { method: 'DELETE' }); assert.equal(r2.status, 200);
  assert.equal((await say('capped', 'x')).status, 404); assert.ok(fs.readdirSync(path.join(dir, '_deleted')).some((n) => n.startsWith('capped-'))); assert.ok(!fs.existsSync(path.join(dir, 'clients', 'capped'))); ok('الحذف بيتأكد، وبيحفظ البيانات في _deleted');

  const app5 = createApp(env); const url5 = await listen(app5.server);
  assert.equal((await say('rest-one', 'x', [], url5)).status, 200);
  await OW('/api/owner/clients/rest-one', { method: 'PUT', body: { active: false, notes: 'متأخر في الدفع' } });
  const app6 = createApp(env); const url6 = await listen(app6.server); const ov6 = await (await O(url6, await ownerLogin(url6))('/api/owner/overview')).json();
  const r6 = ov6.clients.find((x) => x.id === 'rest-one'); assert.equal(r6.active, false); assert.equal(r6.notes, 'متأخر في الدفع'); assert.ok(r6.month.conv >= 3); assert.equal(ov6.clients.length, 5); ok('العملاء والاستهلاك والإيقاف بيفضلوا بعد إعادة التشغيل');
  app5.server.close(); app6.server.close();


  console.log('إشعارات الاستقبال');
  const got = []; let nfail = false;
  const nsrv = http.createServer((q, rs) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { got.push({ url: q.url, auth: q.headers.authorization, body: JSON.parse(b || '{}') }); rs.writeHead(nfail ? 400 : 200); rs.end('{}'); }); });
  const nurl = await listen(nsrv);
  const dir7 = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
  const env7 = Object.assign({}, env, { DATA_DIR: dir7, WA_TOKEN: 'watok', WA_PHONE_ID: '555', WA_BASE_URL: nurl + '/v1', TELEGRAM_BOT_TOKEN: 'tgtok', TELEGRAM_BASE_URL: nurl });
  const a7 = createApp(env7); const u7 = await listen(a7.server); const ot7 = await ownerLogin(u7); await mkClient(u7, ot7);
  const tk7 = (await (await fetch(u7 + CP + '/admin/login', { method: 'POST', headers: JH, body: JSON.stringify({ password: PW }) })).json()).token;
  const A7 = (p, o) => { o = o || {}; o.headers = Object.assign({ Authorization: 'Bearer ' + tk7 }, JH); if (o.body && typeof o.body !== 'string') o.body = JSON.stringify(o.body); return fetch(u7 + CP + '/admin' + p, o); };
  const wait = async (f) => { for (let i = 0; i < 40 && !f(); i++) await new Promise((r) => setTimeout(r, 25)); };
  mock.queue.push(bk({ name: 'قبل الإعداد', phone: '01000000001', time: '15:00' })); await say('main', 'x', [], u7); await new Promise((r) => setTimeout(r, 100)); assert.equal(got.length, 0); ok('من غير إعداد مفيش إشعارات');
  r2 = await A7('/config', { method: 'PUT', body: { notify: { waTo: '01012345678', tgChat: '-100123456' } } }); const nc = (await r2.json()).config.notify; assert.equal(nc.waTo, '201012345678'); assert.equal(nc.tgChat, '-100123456'); ok('رقم واتساب اتحوّل للصيغة الدولية');
  r2 = await A7('/config', { method: 'PUT', body: { notify: { waTo: 'abc', tgChat: 'x; drop' } } }); assert.deepEqual((await r2.json()).config.notify, { waTo: '', tgChat: '' }); ok('أرقام الإشعارات الغلط بتتفضى');
  await A7('/config', { method: 'PUT', body: { notify: { waTo: '01012345678', tgChat: '-100123456' } } });
  mock.queue.push(bk({ name: 'سلمى', phone: '01020202020', time: '16:00' })); await say('main', 'x', [], u7); await wait(() => got.length >= 2);
  const wa = got.find((g) => g.url.startsWith('/v1/555/messages')), tg = got.find((g) => g.url === '/bottgtok/sendMessage');
  assert.ok(wa && tg); assert.equal(wa.auth, 'Bearer watok'); assert.equal(wa.body.to, '201012345678'); assert.equal(wa.body.type, 'template'); assert.equal(wa.body.template.name, 'booking_alert');
  const wtxt = wa.body.template.components[0].parameters[0].text; assert.match(wtxt, /سلمى/); assert.match(wtxt, /01020202020/); assert.ok(!/\n/.test(wtxt)); assert.equal(tg.body.chat_id, '-100123456'); assert.match(tg.body.text, /سلمى/); ok('حجز جديد بيبعت واتساب (قالب) وتيليجرام');
  got.length = 0; mock.queue.push({ reply: 'هحولك', action: 'handoff' }); await say('main', 'عايز حد', [], u7); await wait(() => got.length >= 2); assert.match(got[0].body.text || got[0].body.template.components[0].parameters[0].text, /محتاجة متابعة/); ok('التحويل لإنسان بيبعت إشعار');
  got.length = 0; mock.queue.push({ reply: 'ازيك', action: 'none' }); await say('main', 'مرحبا', [], u7); await new Promise((r) => setTimeout(r, 100)); assert.equal(got.length, 0); ok('الرسائل العادية مبتبعتش إشعار');
  got.length = 0; r2 = await A7('/notify-test', { method: 'POST' }); assert.equal(r2.status, 200); assert.equal(got.length, 2); ok('زرار تجربة الإشعار');
  nfail = true; mock.queue.push(bk({ name: 'ليلى', phone: '01030303030', time: '17:00' })); c = await say('main', 'x', [], u7); assert.equal(c.status, 200); await wait(() => false || (nfail && got.length >= 4)); await new Promise((r) => setTimeout(r, 150));
  const dd = await (await A7('/data')).json(); assert.match(dd.notifyErr, /HTTP 400/); ok('فشل الإشعار مبيعطلش الحجز، والخطأ بيظهر في اللوحة');
  assert.equal(dd.bookings.filter((b) => b.phone === '01030303030').length, 1);
  r2 = await A7('/notify-test', { method: 'POST' }); assert.equal(r2.status, 502); nfail = false; ok('تجربة الإشعار بتبلغ بالفشل');
  a7.server.close(); nsrv.close();


  console.log('Gemini (الخيار المجاني)');
  const gp = []; const gsrv = http.createServer((q, rs) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { gp.push({ url: q.url, key: q.headers['x-goog-api-key'] }); rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: 'أهلاً من جيمني', action: 'none' }) }] } }], usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 9 } })); }); });
  const gurl = await listen(gsrv); const dirG = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
  const aG = createApp({ GEMINI_API_KEY: 'gk', ADMIN_PASSWORD: 'testpass123', GEMINI_BASE_URL: gurl, DATA_DIR: dirG }); const uG = await listen(aG.server); const otG = await ownerLogin(uG); await mkClient(uG, otG);
  const gr = await (await say('main', 'مرحبا', [], uG)).json(); assert.equal(gr.reply, 'أهلاً من جيمني'); assert.equal(gp[0].url, '/v1beta/models/gemini-2.5-flash:generateContent'); assert.equal(gp[0].key, 'gk');
  const ovG = await (await O(uG, otG)('/api/owner/overview')).json(); assert.equal(ovG.clients[0].month.in, 70); ok('شغال بمفتاح Gemini لوحده وبيحسب التوكنز');
  aG.server.close(); gsrv.close();

  app.server.close(); mock.server.close();
  console.log('\n' + passed + ' اختبار نجحوا.');
  process.exit(0);
})().catch((e) => { console.error('\n✗ فشل:', e && e.stack || e); process.exit(1); });
