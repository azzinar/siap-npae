/* Uji koneksi SMTP dari server: node test/mail-test.js alamat@lintasarta.co.id
   Membaca pengaturan dari .env (MAIL_ENABLED, SMTP_HOST, dst.). */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createMailer } = require('../mailer');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line); if (!m || line.trim().startsWith('#')) continue;
  let v = m[2]; if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
  if (process.env[m[1]] === undefined) process.env[m[1]] = v;
}
const to = process.argv[2];
if (!to) { console.error('Pemakaian: node test/mail-test.js alamat@lintasarta.co.id'); process.exit(1); }
(async () => {
  const mailer = createMailer({ db: new Database(':memory:'), getDoc: () => null, uploadDir: __dirname });
  if (!mailer.cfg.enabled) { console.error('Email nonaktif. Isi MAIL_ENABLED=true dan SMTP_HOST di .env.'); process.exit(1); }
  try {
    process.stdout.write(`Cek koneksi ke ${mailer.cfg.host}:${mailer.cfg.port} ... `); await mailer.verify(); console.log('OK');
    process.stdout.write(`Kirim email uji ke ${to} ... `); const r = await mailer.sendTest(to); console.log('OK', r.response || '');
    process.exit(0);
  } catch (e) { console.log('GAGAL'); console.error(e.response || e.message); process.exit(1); }
})();
