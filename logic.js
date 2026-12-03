'use strict';
// Booking capacity logic. Pure functions, no I/O. All dates are Cairo-local YYYY-MM-DD strings.

const AR_DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const pad = (n) => (n < 10 ? '0' : '') + n;
const toMin = (t) => { const a = String(t).split(':'); return (+a[0]) * 60 + (+a[1] || 0); };
const fromMin = (m) => pad(Math.floor(m / 60)) + ':' + pad(m % 60);
const latin = (s) => String(s == null ? '' : s).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const normT = (t) => { const a = latin(t).match(/(\d{1,2}):(\d{2})/); return a ? pad(+a[1]) + ':' + a[2] : ''; };
const isDate = (ds) => /^\d{4}-\d{2}-\d{2}$/.test(ds) && new Date(ds + 'T12:00:00Z').toISOString().slice(0, 10) === ds;
const addDays = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = (ds) => new Date(ds + 'T12:00:00Z').getUTCDay();
const dayName = (ds) => AR_DAYS[dow(ds)];
const fmtT = (t) => {
  const m = toMin(t), h = Math.floor(m / 60), mm = m % 60, h12 = h % 12 || 12;
  const suf = h < 12 ? 'صباحاً' : (h === 12 ? 'ظهراً' : (h < 17 ? 'العصر' : 'مساءً'));
  return h12 + (mm ? ':' + pad(mm) : '') + ' ' + suf;
};
function cairoNow(d) {
  d = d || new Date();
  const z = 'Africa/Cairo';
  return {
    date: d.toLocaleDateString('en-CA', { timeZone: z }),
    min: toMin(d.toLocaleTimeString('en-GB', { timeZone: z, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })),
    weekday: AR_DAYS[dow(d.toLocaleDateString('en-CA', { timeZone: z }))]
  };
}

const DEF = { cap: 2, slot: 30, dayMax: 0, open: '12:00', close: '21:00', closed: [5], ahead: 30, notice: 2, wait: true, auto: false, blocked: '', onePhone: true };

function normalizeSettings(input, base) {
  const s = Object.assign({}, DEF, base || {});
  const i = input || {};
  const int = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const time = (v, d) => (/^\d{2}:\d{2}$/.test(String(v)) && toMin(v) < 1440 ? String(v) : d);
  if ('cap' in i) s.cap = int(i.cap, 1, 50, s.cap);
  if ('slot' in i) s.slot = [15, 20, 30, 45, 60, 90].includes(+i.slot) ? +i.slot : s.slot;
  if ('dayMax' in i) s.dayMax = int(i.dayMax, 0, 500, s.dayMax);
  if ('open' in i) s.open = time(i.open, s.open);
  if ('close' in i) s.close = time(i.close, s.close);
  if (toMin(s.close) <= toMin(s.open)) { s.open = DEF.open; s.close = DEF.close; }
  if ('closed' in i) s.closed = Array.isArray(i.closed) ? [...new Set(i.closed.map(Number).filter((n) => n >= 0 && n <= 6))] : s.closed;
  if ('ahead' in i) s.ahead = int(i.ahead, 1, 180, s.ahead);
  if ('notice' in i) s.notice = int(i.notice, 0, 72, s.notice);
  ['wait', 'auto', 'onePhone'].forEach((k) => { if (k in i) s[k] = !!i[k]; });
  if ('blocked' in i) s.blocked = String(i.blocked || '').slice(0, 500);
  return s;
}

function engine(S, bookings, now) {
  const blocked = () => String(S.blocked || '').split(',').map((x) => latin(x).trim()).filter(Boolean);
  const active = (b) => b.kind === 'book' && b.status !== 'waitlist' && b.status !== 'cancelled';
  const slotsFor = (ds) => {
    const out = [];
    if (S.closed.indexOf(dow(ds)) >= 0 || blocked().indexOf(ds) >= 0) return out;
    for (let t = toMin(S.open); t + S.slot <= toMin(S.close); t += S.slot) out.push(fromMin(t));
    return out;
  };
  const countAt = (ds, t) => bookings.filter((b) => active(b) && b.date === ds && normT(b.time) === t).length;
  const countDay = (ds) => bookings.filter((b) => active(b) && b.date === ds).length;
  const timeAllowed = (ds, t) => {
    if (ds < now.date) return false;
    if (ds === now.date && toMin(t) < now.min + S.notice * 60) return false;
    return true;
  };
  const slotFree = (ds, t) => countAt(ds, t) < S.cap && (S.dayMax === 0 || countDay(ds) < S.dayMax);
  const freeSlots = (ds) => slotsFor(ds).filter((t) => timeAllowed(ds, t) && slotFree(ds, t));
  const nearestFree = (ds, t, n) => {
    const res = [], last = addDays(now.date, S.ahead);
    for (let i = 0; i <= S.ahead && res.length < n; i++) {
      const d = addDays(ds, i);
      if (d > last) break;
      freeSlots(d).forEach((x) => {
        if (res.length >= n) return;
        if (i === 0 && toMin(x) <= toMin(t)) return;
        res.push({ d, t: x });
      });
    }
    return res;
  };
  const altText = (ds, t) => {
    const a = nearestFree(ds, t, 3);
    return a.length
      ? ' أقرب مواعيد متاحة: ' + a.map((x) => dayName(x.d) + ' ' + fmtT(x.t)).join('، ') + '. تحب أنهي واحد؟'
      : ' مفيش مواعيد فاضية قريب، الفريق هيتواصل مع حضرتك.';
  };
  function validate(r) {
    const ds = latin(r.date).trim(), t = normT(r.time);
    if (!isDate(ds) || !t) return { ok: false, code: 'format', msg: 'محتاج أتأكد من اليوم والساعة بالظبط. تحب أي يوم وأي ساعة؟' };
    if (ds < now.date) return { ok: false, code: 'past', msg: 'اليوم ده عدّى. تحب تختار يوم تاني؟' };
    if (ds > addDays(now.date, S.ahead)) return { ok: false, code: 'far', msg: 'الحجز متاح لحد ' + S.ahead + ' يوم قدام بس. تحب تختار ميعاد أقرب؟' };
    if (S.closed.indexOf(dow(ds)) >= 0) return { ok: false, code: 'closed', msg: 'إحنا مقفولين يوم ' + dayName(ds) + '.' + altText(ds, t) };
    if (blocked().indexOf(ds) >= 0) return { ok: false, code: 'blocked', msg: 'إحنا مقفولين في اليوم ده.' + altText(ds, t) };
    if (slotsFor(ds).indexOf(t) < 0) return { ok: false, code: 'hours', msg: 'الساعة دي مش من مواعيد الحجز. بنحجز من ' + fmtT(S.open) + ' لحد ' + fmtT(S.close) + ' كل ' + S.slot + ' دقيقة.' + altText(ds, t) };
    if (!timeAllowed(ds, t)) return { ok: false, code: 'notice', msg: 'الميعاد ده قريب أوي، لازم الحجز يكون قبلها بـ ' + S.notice + ' ساعة على الأقل.' + altText(ds, t) };
    if (S.onePhone && r.phone) {
      const ph = latin(r.phone).replace(/\D/g, '');
      if (bookings.some((b) => active(b) && b.date === ds && latin(b.phone).replace(/\D/g, '') === ph)) {
        return { ok: false, code: 'dup', msg: 'حضرتك عندك حجز بالفعل في اليوم ده على نفس الرقم. لو عايز تغيّره، الفريق هيساعدك.' };
      }
    }
    if (!slotFree(ds, t)) {
      const dayFull = S.dayMax > 0 && countDay(ds) >= S.dayMax;
      return { ok: false, code: 'full', msg: (dayFull ? 'اليوم ده اتملا خلاص.' : 'الميعاد ده (' + dayName(ds) + ' ' + fmtT(t) + ') اتملا.') + altText(ds, t) + (S.wait ? ' أو أسجلك في قائمة الانتظار لو حد لغى؟' : '') };
    }
    return { ok: true };
  }
  function availText() {
    const lines = [];
    for (let i = 0, shown = 0; i <= S.ahead && shown < 7; i++) {
      const ds = addDays(now.date, i);
      if (!slotsFor(ds).length) continue;
      const fr = freeSlots(ds);
      lines.push('- ' + dayName(ds) + ' ' + ds + ': ' + (fr.length ? fr.join(' ') : 'ممتلئ، مفيش مواعيد فاضية'));
      shown++;
    }
    return lines.join('\n') || 'مفيش مواعيد متاحة حالياً.';
  }
  function schedule(ds) {
    const sl = slotsFor(ds);
    const out = { date: ds, dayName: dayName(ds), closed: !sl.length, reason: '', slots: [], total: countDay(ds), dayMax: S.dayMax, waitlist: [] };
    if (!sl.length) out.reason = S.closed.indexOf(dow(ds)) >= 0 ? 'إجازة أسبوعية' : (blocked().indexOf(ds) >= 0 ? 'يوم مقفول' : 'مفيش مواعيد');
    out.slots = sl.map((t) => ({
      t, label: fmtT(t), count: countAt(ds, t), cap: S.cap,
      names: bookings.filter((b) => active(b) && b.date === ds && normT(b.time) === t).map((b) => b.name || '—')
    }));
    out.waitlist = bookings.filter((b) => b.status === 'waitlist' && b.date === ds).map((b) => ({ time: normT(b.time), label: fmtT(normT(b.time) || '00:00'), name: b.name || '—', id: b.id }));
    return out;
  }
  return { slotsFor, freeSlots, slotFree, countAt, countDay, validate, availText, schedule, nearestFree };
}

module.exports = { DEF, engine, normalizeSettings, cairoNow, addDays, dow, dayName, fmtT, normT, latin, isDate, AR_DAYS };
