'use strict';
// تشغيل بسيط: بيسألك على كلمة سر المالك ومفتاح الذكاء الاصطناعي مرة واحدة، ثم بيشغّل البرنامج ويفتح لوحتك.
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const { spawn, exec } = require('child_process');

const envFile = path.join(__dirname, '.env');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const lines = rl[Symbol.asyncIterator]();
const ask = async (q) => { process.stdout.write(q); const n = await lines.next(); return n.done ? '' : String(n.value || '').trim(); };

(async () => {
  console.log('\n=== شات الحجز: التشغيل ===\n');
  if (!fs.existsSync(envFile)) {
    let pw = '';
    for (let tries = 0; pw.length < 8; tries++) {
      if (tries > 50) process.exit(1); pw = await ask('اكتب كلمة سر لوحتك (٨ حروف أو أكتر، مثلاً بالإنجليزي وأرقام): '); if (pw.length < 8) console.log('قصيرة. جرّب تاني.'); }
    let key = '';
    for (let tries = 0; !key; tries++) { if (tries > 50) process.exit(1); key = await ask('الصق مفتاح الذكاء الاصطناعي (Gemini من aistudio.google.com، أو Claude): '); }
    const keyLine = key.startsWith('sk-ant') ? 'ANTHROPIC_API_KEY=' + key : 'GEMINI_API_KEY=' + key;
    fs.writeFileSync(envFile, 'ADMIN_PASSWORD=' + pw + '\n' + keyLine + '\nPORT=3000\nDATA_DIR=./data\n');
    console.log('\nاتحفظت الإعدادات في ملف .env (متشاركوش مع حد).\n');
  } else console.log('لقيت إعدادات محفوظة (.env). لو عايز تغيرها امسح الملف ده وشغّل تاني.\n');
  rl.close();

  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { stdio: 'inherit', cwd: __dirname });
  child.on('exit', (c) => process.exit(c || 0));
  setTimeout(() => {
    const url = 'http://localhost:3000/owner';
    console.log('\nلوحتك: ' + url + '  (ادخل بكلمة السر اللي كتبتها). سيب النافذة دي مفتوحة طول ما بتستخدم البرنامج.\n');
    const cmd = process.platform === 'win32' ? 'start "" "' + url + '"' : (process.platform === 'darwin' ? 'open "' + url + '"' : 'xdg-open "' + url + '"');
    exec(cmd, () => {});
  }, 1500);
})();
